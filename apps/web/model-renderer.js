import {
  AnimationClip, AnimationMixer, Box3, BoxGeometry, Euler, Quaternion, ConeGeometry, CylinderGeometry, DirectionalLight, Group, HemisphereLight,
  LoadingManager, MathUtils, Mesh, MeshBasicMaterial, MeshStandardMaterial, OrthographicCamera, PMREMGenerator, Scene,
  SphereGeometry, TorusGeometry, Vector3, WebGLRenderer,
  CatmullRomCurve3, ExtrudeGeometry, LatheGeometry, Shape, SplineCurve, TubeGeometry, Vector2,
} from 'three'
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { actionSegments, boardPhases, boardYaw, rideAction, sampleAction } from './model-actions.ts'
import { clothImage, wardrobe } from './character-outfit.js'
import { movement } from './character-ride.js'
import { extrudeGeometryPlan, latheGeometryPlan } from '../../packages/shared/src/profile-geometry'

const models = new Map()
const views = new WeakMap()
const reviewHands = new WeakMap()
const catalog = new Map()
window.modelNodes = src => catalog.get(src)?.nodes
window.modelActions = src => catalog.get(src)?.actions
window.characterStyle = src => catalog.get(src)?.style
window.reviewHands = canvas => reviewHands.get(canvas)
const shapes = {
  box: () => new BoxGeometry(),
  sphere: () => new SphereGeometry(.5, 40, 24),
  cylinder: () => new CylinderGeometry(.5, .5, 1, 48),
  cone: () => new ConeGeometry(.5, 1, 48),
  torus: () => new TorusGeometry(.4, .1, 16, 64).scale(1, 1, 5),
}

const materialPresets = {
  glass: { roughness: .08, metalness: .05, transparent: true, opacity: .42 },
  optical_glass: { roughness: .04, metalness: 0, transparent: true, opacity: .32 },
  metal: { roughness: .26, metalness: .92 },
  anodized_metal: { roughness: .32, metalness: .88 },
  cnc_steel: { roughness: .2, metalness: .95 },
  champagne_gold: { roughness: .24, metalness: .9 },
  piano_lacquer: { roughness: .1, metalness: .15 },
  matte_elastomer: { roughness: .86, metalness: .04 },
  fabric: { roughness: .95, metalness: 0 },
  velvet: { roughness: 1, metalness: 0 },
  wood: { roughness: .74, metalness: .02 },
  brick: { roughness: .9, metalness: 0 },
  tile: { roughness: .48, metalness: .04 },
  cobble: { roughness: .92, metalness: 0 },
}

function finite(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? n : fallback
}

function partSize(part) {
  const raw = Array.isArray(part?.size) && part.size.length === 3 ? part.size : [1, 1, 1]
  return raw.map(v => Math.max(.008, finite(v, 1)))
}

// 把部件尺寸直接写入几何体，与 engines/threejs/scene-builder.ts 的建模结果保持一致。
function sizeGeometry(geometry, size) {
  const [sx, sy, sz] = size
  geometry.computeBoundingBox()
  if (!geometry.boundingBox) return geometry
  const box = geometry.boundingBox
  const extent = box.getSize(new Vector3())
  const center = box.getCenter(new Vector3())
  geometry.translate(-center.x, -center.y, -center.z)
  geometry.scale(sx / Math.max(1e-4, extent.x), sy / Math.max(1e-4, extent.y), sz / Math.max(1e-4, extent.z))
  return geometry
}

function profilePoints(part) {
  if (!Array.isArray(part.profile) || part.profile.length < 3) return undefined
  const points = part.profile
    .filter(p => Array.isArray(p) && p.length >= 2 && Number.isFinite(Number(p[0])) && Number.isFinite(Number(p[1])))
    .map(([x, y]) => [Number(x), Number(y)])
  return points.length >= 3 ? points : undefined
}

export function partGeometry(part) {
  const shape = part?.shape ?? 'box'
  const size = partSize(part)
  const [sx, sy, sz] = size
  try {
    switch (shape) {
      case 'box':
        return shapes.box().scale(sx, sy, sz)
      case 'sphere':
        return shapes.sphere().scale(sx, sy, sz)
      case 'cylinder':
        return shapes.cylinder().scale(sx, sy, sz)
      case 'cone':
        return shapes.cone().scale(sx, sy, sz)
      case 'torus':
        return shapes.torus().scale(sx, sy, sz)
      case 'rounded_box': {
        const minDim = Math.min(sx, sy, sz)
        const radius = Math.min(minDim * .45, Math.max(.003, finite(part.bevel, minDim * .14)))
        return new RoundedBoxGeometry(sx, sy, sz, 4, radius)
      }
      case 'lathe': {
        const plan = latheGeometryPlan(part.profile, size)
        const points = plan.points.map(([r, y]) => new Vector2(Math.max(0, r), y))
        const curve = new SplineCurve(points)
        const geometry = new LatheGeometry(curve.getPoints(Math.min(72, points.length * 6)), 64)
        // 与 engines/threejs/scene-builder.ts 共用同一份规划：米制轮廓保留半径与 Y 原点。
        return plan.metric ? geometry : sizeGeometry(geometry, size)
      }
      case 'extrude': {
        const plan = extrudeGeometryPlan(part.profile, size, finite(part.bevel, .04))
        const outline = new Shape()
        outline.moveTo(plan.points[0][0], plan.points[0][1])
        for (let i = 1; i < plan.points.length; i++) outline.lineTo(plan.points[i][0], plan.points[i][1])
        outline.closePath()
        const geometry = new ExtrudeGeometry(outline, {
          depth: plan.depth,
          bevelEnabled: plan.bevelEnabled,
          bevelThickness: plan.bevelThickness,
          bevelSize: plan.bevelSize,
          bevelSegments: 5,
          curveSegments: 24,
        })
        if (plan.normalize) return sizeGeometry(geometry, size)
        if (plan.translateZ) geometry.translate(0, 0, plan.translateZ)
        return geometry
      }
      case 'tube': {
        const rawPath = Array.isArray(part.path) && part.path.length >= 2
          ? part.path
            .filter(p => Array.isArray(p) && p.length >= 3 && p.every(v => Number.isFinite(Number(v))))
            .map(([x, y, z]) => new Vector3(Number(x), Number(y), Number(z)))
          : []
        const points = rawPath.length >= 2 ? rawPath : [new Vector3(0, -.5, 0), new Vector3(0, 0, .2), new Vector3(0, .5, 0)]
        const radius = Math.max(.004, finite(part.tubeRadius, Math.min(sx, sz) * .15))
        return new TubeGeometry(new CatmullRomCurve3(points), 48, radius, 16, false)
      }
      default:
        return shapes.box().scale(sx, sy, sz)
    }
  } catch {
    // 轮廓或路径退化时退回同尺寸方盒，旧预览与编辑不受影响。
    return shapes.box().scale(sx, sy, sz)
  }
}

function partMaterial(part) {
  const preset = materialPresets[part?.material] ?? {}
  const material = new MeshStandardMaterial({
    color: part?.color,
    metalness: part?.metalness ?? preset.metalness ?? .16,
    roughness: part?.roughness ?? preset.roughness ?? .38,
  })
  if (preset.transparent) {
    material.transparent = true
    material.opacity = preset.opacity
    material.depthWrite = false
  }
  if (part?.emissive) {
    material.emissive.set(part.emissive)
    material.emissiveIntensity = finite(part.emissiveIntensity, 1)
  }
  return material
}

export function partObject(part) {
  const material = partMaterial(part)
  const geometry = partGeometry(part)
  let object
  const polarCount = Math.round(finite(part?.polarCount, 0))
  if (polarCount >= 2) {
    object = new Group()
    const count = Math.min(48, polarCount)
    const radius = Math.max(0, finite(part.polarRadius, .2))
    const tilt = MathUtils.degToRad(finite(part.polarTilt, 0))
    for (let k = 0; k < count; k++) {
      const angle = (k / count) * Math.PI * 2
      const item = new Mesh(geometry, material)
      item.position.set(Math.sin(angle) * radius, 0, Math.cos(angle) * radius)
      item.rotation.y = angle + tilt
      object.add(item)
    }
  } else {
    object = new Mesh(geometry, material)
  }
  if (part?.position) object.position.fromArray(part.position)
  if (part?.rotation) rotate(object, part.rotation)
  return object
}

function lighting() {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('webgl2', { alpha: true, antialias: true })
  if (!context) throw new Error('3D 预览需要 WebGL 2，请启用浏览器硬件加速或更换浏览器。')
  const renderer = new WebGLRenderer({ canvas, context, alpha: true, antialias: true })
  const stage = new Scene()
  const room = new RoomEnvironment()
  const pmrem = new PMREMGenerator(renderer)
  stage.environment = pmrem.fromScene(room, .04).texture
  stage.environmentIntensity = .72
  pmrem.dispose()
  room.dispose()
  const sun = new DirectionalLight(0xfff1d7, 1.7)
  sun.position.set(3, 6, 5)
  const rim = new DirectionalLight(0xbfe6ff, 2.1)
  rim.position.set(-3, 2, -4)
  stage.add(sun, rim, new HemisphereLight(0xf6faff, 0x6a7498, .7))
  const camera = new OrthographicCamera(-1, 1, 1, -1, .1, 10)
  camera.position.z = 5
  return { renderer, stage, camera }
}

function rotate(object, [x, y, z]) {
  object.rotation.set(MathUtils.degToRad(x), MathUtils.degToRad(y), MathUtils.degToRad(z), 'YXZ')
}

function place(object, spec) {
  if (spec.size) object.scale.fromArray(spec.size)
  if (spec.position) object.position.fromArray(spec.position)
  if (spec.rotation) rotate(object, spec.rotation)
  return object
}

function normalize(mesh, size) {
  const bounds = new Box3().setFromObject(mesh, true)
  const extent = Math.max(...bounds.getSize(new Vector3()).toArray())
  if (!Number.isFinite(extent) || extent <= 0) throw new Error('模型没有有效的可见几何体')
  const origin = new Group()
  origin.add(mesh)
  origin.position.copy(bounds.getCenter(new Vector3())).negate()
  const normalized = new Group()
  normalized.add(origin)
  normalized.scale.setScalar(size / extent)
  return normalized
}

function editNode(node, edit) {
  if (edit.position) node.position.add(new Vector3(...edit.position))
  if (edit.size) node.scale.multiply(new Vector3(...edit.size))
  if (edit.rotation) {
    const [x, y, z] = edit.rotation.map(MathUtils.degToRad)
    node.quaternion.multiply(new Quaternion().setFromEuler(new Euler(x, y, z, 'YXZ')))
  }
}

function editParts({ scene, parser }, base, groups) {
  const nodes = []
  const transforms = []
  const edits = new Map(base.nodes?.map(edit => [edit.node, edit]))
  const materials = new Set()
  function visit(obj, inheritedTint, parent) {
    if (obj.isLight) obj.visible = false
    const node = parser.associations.get(obj)?.nodes
    if (node !== undefined) {
      const name = parser.json.nodes[node].name?.trim() || '部件 ' + node
      parent = { node, name, mesh: false, parent: parent?.node }
      nodes.push(parent)
      groups.set('node:' + node, obj)
    }
    if (obj.isMesh && parent) parent.mesh = true
    const edit = edits.get(node)
    if (edit?.hidden) obj.visible = false
    if (edit?.position || edit?.size || edit?.rotation) {
      // 动画也可能改写同一节点。保存基准，每次采样后再叠加用户调整。
      transforms.push({
        obj, edit, position: obj.position.clone(), scale: obj.scale.clone(), quaternion: obj.quaternion.clone(),
      })
    }
    const tint = edit?.tint ?? inheritedTint
    if (obj.isMesh && tint) {
      const colorize = mat => {
        const material = mat.clone()
        material.color?.set(tint)
        materials.add(mat)
        return material
      }
      obj.material = Array.isArray(obj.material) ? obj.material.map(colorize) : colorize(obj.material)
    }
    for (const child of obj.children) visit(child, tint, parent)
  }
  visit(scene, base.tint)
  for (const mat of materials) mat.dispose()
  return { nodes, transforms }
}

async function importBase(src, signal) {
  let bytes
  if (window.readExportModel) {
    const encoded = await window.readExportModel(src)
    const binary = atob(encoded)
    const data = new Uint8Array(binary.length)
    for (let i = 0; i < data.length; ++i) data[i] = binary.charCodeAt(i)
    bytes = data.buffer
  } else {
    const response = await fetch('/models/' + src + '.glb', { mode: 'same-origin', signal })
    if (!response.ok) throw new Error('模型文件缺失或已损坏，请重新导入')
    bytes = await response.arrayBuffer()
  }
  const manager = new LoadingManager()
  manager.setURLModifier(url => {
    if (!url.startsWith('blob:')) throw new Error('模型不可引用外部文件')
    return url
  })
  let invalid = false
  manager.onError = () => { invalid = true }
  const gltf = await new GLTFLoader(manager).parseAsync(bytes, '')
  if (invalid) {
    dispose({ mesh: gltf.scene })
    throw new Error('无法解码模型中的纹理')
  }
  return gltf
}

async function build(spec, signal) {
  const model = new Group()
  const groups = new Map()
  const gltf = spec.base && await importBase(spec.base.src, signal)
  if (gltf) {
    groups.set('base', gltf.scene)
    model.add(place(new Group().add(normalize(gltf.scene, 2)), spec.base))
  }
  for (const [i, part] of spec.parts.entries()) {
    const piece = partObject(part)
    groups.set('part:' + i, piece)
    model.add(piece)
  }
  // 用编辑前的几何体建立基准，隐藏、挪动子部件时其余物体不会随之缩放。
  const mesh = normalize(model, 1)
  if (!gltf) return { mesh, groups, segments: [], transforms: [] }
  const { animations } = gltf
  const segments = actionSegments(animations, !!gltf.scene.getObjectByName('Character_Rig'))
  const { nodes, transforms } = editParts(gltf, spec.base, groups)
  const jacket = gltf.scene.getObjectByName('Character_Sleeves')
  let fabric = false
  jacket?.traverse(obj => { if (obj.skeleton && obj.material?.name === 'Fabric') fabric = true })
  const style = fabric && segments.some(s => s.option.key === 'crouch')
    ? gltf.scene.getObjectByName('Character_Skirt') ? 'robe' : 'casual' : undefined
  const metadata = { nodes, actions: segments.map(segment => segment.option), style }
  if (style) metadata.actions.push(rideAction)
  const mixer = segments.length ? new AnimationMixer(gltf.scene) : undefined
  return { mesh, groups, transforms, animations, segments, mixer, metadata, scene: gltf.scene }
}

function dispose({ mesh, mixer, clothes }) {
  clothes?.dispose()
  if (mixer) {
    mixer.stopAllAction()
    mixer.uncacheRoot(mixer.getRoot())
  }
  const resources = new Set()
  mesh.traverse(obj => {
    if (obj.geometry) resources.add(obj.geometry)
    if (obj.skeleton) resources.add(obj.skeleton)
    for (const mat of [obj.material].flat().filter(Boolean)) {
      resources.add(mat)
      for (const v of Object.values(mat)) if (v?.isTexture) resources.add(v)
    }
  })
  for (const resource of resources) {
    if (resource.isTexture) resource.image?.close?.()
    resource.dispose()
  }
}

async function cached(spec) {
  const key = JSON.stringify(spec)
  const pending = models.get(key) ?? build(spec)
  models.delete(key)
  models.set(key, pending)
  if (models.size > 24) {
    const expired = models.keys().next().value
    const dropped = models.get(expired)
    // 等已发起的材质解析和当前帧绘制都结束再释放 GPU 资源。
    dropped.then(model => setTimeout(() => dispose(model)), () => undefined)
    models.delete(expired)
  }
  try { return await pending }
  catch (err) {
    if (models.get(key) === pending) models.delete(key)
    throw new Error('3D 模型加载失败：' + err.message)
  }
}

// 同一个模型同时出现静态和动态实例时，动作更新不冲掉静态快照。
let studio
export async function snapshot(spec, rotation, extent, action, frame, outfit) {
  const model = await cached(spec)
  if (spec.base) {
    catalog.delete(spec.base.src)
    catalog.set(spec.base.src, model.metadata)
    if (catalog.size > 64) catalog.delete(catalog.keys().next().value)
  }
  if (outfit && outfit.style !== model.metadata?.style) throw new Error('服装版型与当前人物不匹配')
  const pose = sampleAction(model.segments, action, frame)
  const slot = pose ? 'animated' : 'still'
  const key = JSON.stringify([extent, rotation, pose, outfit])
  if (model[slot]?.key === key) return model[slot].image
  const fabric = outfit && await clothImage(outfit.texture)
  if (outfit && !model.clothes) model.clothes = wardrobe(model.mesh)
  const view = { model, rotation, extent, pose, outfit, fabric }
  const image = paint(view)
  views.set(image, view)
  model[slot] = { key, image }
  return image
}

// 取原跑步段的完整第二圈作为表情和挂饰的基准，四肢与衣摆由同一相位求解。
function sourceTime(pose) {
  return pose.cycle === undefined ? pose.seconds : 9 + (1 + pose.cycle) * 16 / 24
}

const jointNames = {
  rig: {
    hip: 'Root', leftAnkle: 'Foot1', rightAnkle: 'Foot-1', leftWrist: 'Hand1', rightWrist: 'Hand-1',
    leftKnee: 'Shin1', rightKnee: 'Shin-1',
  },
  humanoid: {
    hip: 'Hips', leftAnkle: 'Foot.L', rightAnkle: 'Foot.R', leftWrist: 'Hand.L', rightWrist: 'Hand.R',
    leftKnee: 'Shin.L', rightKnee: 'Shin.R',
  },
}

// 只在明确需要骨骼实测时解析一次，且只接受完整且为真实骨骼的两套命名，避免误映射其他模型。
function rigJoints(model) {
  if (model.joints !== undefined) return model.joints
  model.joints = null
  const scene = model.scene
  if (!scene) return null
  const scheme = scene.getObjectByName('Character_Rig') ? jointNames.rig
    : scene.getObjectByName('Hips') ? jointNames.humanoid : undefined
  if (!scheme) return null
  // GLTFLoader 会清洗节点名（如 Foot.L 变为 FootL），原始名字保留在 userData.name。
  const byName = new Map()
  const byOriginal = new Map()
  scene.traverse(obj => {
    if (!obj.isBone) return
    if (obj.name && !byName.has(obj.name)) byName.set(obj.name, obj)
    const original = obj.userData?.name
    if (typeof original === 'string' && original && !byOriginal.has(original)) byOriginal.set(original, obj)
  })
  const found = {}
  for (const [key, name] of Object.entries(scheme)) {
    const obj = byName.get(name) ?? byOriginal.get(name)
    if (!obj) return null
    found[key] = obj
  }
  model.joints = found
  return found
}

// 动画混合与移动已写入骨骼，在 stop 前按归一化后的世界矩阵取 9 项百分比姿态。
function measureJoints(model) {
  const joints = rigJoints(model)
  if (!joints) return
  model.mesh.updateMatrixWorld(true)
  const point = bone => new Vector3().setFromMatrixPosition(bone.matrixWorld)
  const hip = point(joints.hip)
  const leftAnkle = point(joints.leftAnkle)
  const rightAnkle = point(joints.rightAnkle)
  const leftWrist = point(joints.leftWrist)
  const rightWrist = point(joints.rightWrist)
  const leftKnee = point(joints.leftKnee)
  const rightKnee = point(joints.rightKnee)
  const gap = Math.min(
    leftWrist.distanceTo(leftKnee), leftWrist.distanceTo(rightKnee),
    rightWrist.distanceTo(leftKnee), rightWrist.distanceTo(rightKnee),
  )
  const values = [
    hip.y, hip.z,
    leftAnkle.y, leftAnkle.z,
    rightAnkle.y, rightAnkle.z,
    leftWrist.z, rightWrist.z,
    gap,
  ].map(value => value * 100)
  return values.every(Number.isFinite) ? values : undefined
}

// 只记录 openCharacter 预览画布上两只手腕的像素位置，供审查图放大手部近景；其他渲染不写入。
function recordHands(canvas, model, extent) {
  const joints = rigJoints(model)
  if (!joints) {
    reviewHands.delete(canvas)
    return
  }
  model.mesh.updateMatrixWorld(true)
  const width = canvas.width, height = canvas.height
  const project = bone => {
    const point = new Vector3().setFromMatrixPosition(bone.matrixWorld)
    const x = point.x * extent + width / 2
    const y = height / 2 - point.y * extent
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null
    if (x < 0 || x > width || y < 0 || y > height) return null
    return { x, y, z: point.z }
  }
  const left = project(joints.leftWrist)
  const right = project(joints.rightWrist)
  if (!left && !right) {
    reviewHands.delete(canvas)
    return
  }
  reviewHands.set(canvas, {
    width, height,
    left: left && { x: left.x, y: left.y },
    right: right && { x: right.x, y: right.y },
    near: (left?.z ?? -Infinity) >= (right?.z ?? -Infinity) ? 'left' : 'right',
  })
}

function paint({ model, rotation, extent, pose, outfit, fabric }, mask, canvas, measure) {
  const image = canvas ?? document.createElement('canvas')
  if (!canvas) image.width = image.height = Math.ceil(extent * Math.sqrt(3)) + 2
  const { mixer, animations, transforms } = model
  const action = pose && mixer.clipAction(animations[pose.index])
  let prior
  // 从采样到恢复保持同步，多个实例和稍后重绘的部件蒙版可安全共用模型。
  try {
    if (action) {
      if (pose.prior) {
        const clip = animations[pose.prior.index]
        model.transition ??= new AnimationClip('transition', clip.duration, clip.tracks)
        prior = mixer.clipAction(model.transition)
        prior.weight = pose.prior.weight
        prior.time = sourceTime(pose.prior)
        prior.play()
      }
      action.weight = 1 - (pose.prior?.weight ?? 0)
      action.play()
      action.time = sourceTime(pose)
      mixer.update(0)
    }
    const stride = pose?.cycle !== undefined ? pose : pose?.prior?.cycle !== undefined ? pose.prior : undefined
    if (stride && model.metadata.style && !model.move) model.move = movement(model.scene)
    const weight = stride && (pose === stride ? 1 - (pose.prior?.weight ?? 0) : stride.weight)
    model.move?.(!!stride?.riding, (stride?.cycle ?? 0) * Math.PI * 2, weight)
    model.clothes?.apply(outfit, fabric)
    for (const { obj, edit } of transforms) editNode(obj, edit)
    mask?.()
    drawMesh(image, model.mesh, rotation, extent)
    if (canvas) recordHands(canvas, model, extent)
    if (measure) return measureJoints(model)
    return image
  } finally {
    action?.stop()
    prior?.stop()
    for (const { obj, position, scale, quaternion } of transforms) {
      obj.position.copy(position)
      obj.scale.copy(scale)
      obj.quaternion.copy(quaternion)
    }
  }
}

function drawMesh(image, mesh, rotation, extent) {
  const { renderer, camera, stage } = studio ??= lighting()
  if (renderer.getContext().isContextLost()) {
    studio = undefined
    throw new Error('3D 绘图设备暂时不可用，请重试')
  }
  const { width, height } = image
  camera.right = width / (2 * extent)
  camera.left = -camera.right
  camera.top = height / (2 * extent)
  camera.bottom = -camera.top
  camera.updateProjectionMatrix()
  rotate(mesh, rotation)
  stage.add(mesh)
  try {
    if (renderer.domElement.width !== width || renderer.domElement.height !== height) renderer.setSize(width, height, false)
    renderer.render(stage, camera)
    const context = image.getContext('2d')
    context.clearRect(0, 0, width, height)
    context.drawImage(renderer.domElement, 0, 0)
  } finally { stage.remove(mesh) }
}

function silhouette(image) {
  const { width, height } = image
  const pixels = image.getContext('2d').getImageData(0, 0, width, height).data
  let left = width, right = 0, top = height, bottom = 0
  for (let i = 3; i < pixels.length; i += 4) {
    if (!pixels[i]) continue
    const x = (i >> 2) % width, y = Math.floor((i >> 2) / width)
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  if (left > right) throw new Error('无法读取人物轮廓')
  return { left, top, width: right - left + 1, height: bottom - top + 1 }
}

// 先量取所有姿态的最大轮廓，再按统一比例排版。保持相同的落脚线，供换装前后测量衣摆。
export async function characterBoard(src, action, rows, signal, outfit) {
  if (![3, 4, 5].includes(rows)) throw new Error('动作总图支持 3 到 5 行')
  const spec = { base: { src }, parts: [] }
  const play = { key: 'crouch', ...action, speed: 1, loop: false }
  const duration = play.plan?.steps.reduce((sum, step) => sum + step.seconds, 0) ?? 3
  const draw = (yaw, progress, extent) => {
    signal.throwIfAborted()
    return snapshot(spec, [0, yaw, 0], extent, play, progress * duration * 30, outfit)
  }
  const canvas = document.createElement('canvas')
  canvas.width = 5120
  canvas.height = 3328
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#f1f2f3'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  const columns = boardYaw.length
  const w = canvas.width / columns, h = 2560 / rows
  const phases = boardPhases(play.key, rows)
  const cells = []
  for (const phase of phases) {
    for (const [col, yaw] of boardYaw.entries()) {
      const image = await draw(yaw, phase, 430)
      const bounds = silhouette(image)
      const crop = document.createElement('canvas')
      crop.width = bounds.width
      crop.height = bounds.height
      crop.getContext('2d').drawImage(image, -bounds.left, -bounds.top)
      cells.push({ crop, top: bounds.top })
      if (col % 4 === 3) await new Promise(resolve => setTimeout(resolve, 0))
    }
  }
  const top = Math.min(...cells.map(c => c.top))
  const height = Math.max(...cells.map(c => c.top + c.crop.height)) - top
  const scale = Math.min(.91 * w / Math.max(...cells.map(c => c.crop.width)), .94 * h / height)
  ctx.imageSmoothingQuality = 'high'
  cells.forEach(({ crop, top: y }, i) => {
    const x = i % columns * w, row = Math.floor(i / columns) * h
    ctx.drawImage(crop, x + (w - crop.width * scale) / 2, row + (h - height * scale) / 2 + (y - top) * scale,
      crop.width * scale, crop.height * scale)
    crop.width = 0
  })
  ctx.strokeStyle = '#d8dadd'
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) ctx.strokeRect(col * w, row * h, w, h)
  }
  if (outfit) {
    const swatch = await clothImage(outfit.texture)
    const zoom = 768 / swatch.height
    ctx.save()
    ctx.translate(0, 2560)
    ctx.scale(zoom, zoom)
    ctx.fillStyle = ctx.createPattern(swatch, 'repeat')
    ctx.fillRect(0, 0, 1536 / zoom, swatch.height)
    ctx.restore()
  } else {
    ctx.fillStyle = '#606870'
    ctx.font = '54px sans-serif'
    ctx.textAlign = 'center'
    ctx.fillText('连续平铺面料纹样', 768, 2960)
  }
  for (const [i, angle] of [0, 90, 180, 50].entries()) {
    const image = await draw(angle, i === 3 ? phases[Math.floor(rows / 2)] : 0, 920)
    const b = silhouette(image)
    const x = 1536 + i * 896
    const ratio = Math.min(845 / b.width, 732 / b.height)
    ctx.drawImage(image, b.left, b.top, b.width, b.height, x + (896 - b.width * ratio) / 2,
      2560 + (768 - b.height * ratio) / 2, b.width * ratio, b.height * ratio)
    ctx.strokeRect(x, 2560, 896, 768)
  }
  signal.throwIfAborted()
  for (const quality of [.94, .87, .79, .68]) {
    const data = canvas.toDataURL('image/jpeg', quality).split(',')[1]
    if (data && data.length * .75 <= 4 * 1024 * 1024) return data
  }
  throw new Error('换装参考图超过 4 MiB')
}

// 素材预览的播放与释放由面板自己管理。
export async function openCharacter(canvas, src, signal) {
  const model = await build({ base: { src }, parts: [] }, signal)
  const release = () => dispose(model)
  try {
    signal.throwIfAborted()
    const actions = model.metadata.actions
    if (!actions.length) throw new Error('模型中没有可预览的动作，请重新建模。')
    signal.addEventListener('abort', release, { once: true })
    const draw = (seconds, angle, measure) => {
      if (signal.aborted) return
      let time = Math.max(0, seconds)
      let action = actions[0]
      for (const item of actions) {
        action = item
        if (time < item.duration) break
        time -= item.duration
      }
      const key = action.key
      const pose = sampleAction(model.segments, { key, loop: false, speed: 1 }, Math.min(time, action.duration) * 30)
      const extent = (pose?.riding ? .86 : .91) * canvas.height
      const collect = measure === true && angle === 0
      const joints = paint({ model, rotation: [0, angle, 0], extent, pose }, null, canvas, collect)
      if (collect) return joints
    }
    draw.actions = actions
    return draw
  } catch (error) {
    release()
    throw error
  }
}

// 裙摆等双面布料在动作中会翻转，蒙版也须保留原材质的正反面设置。
const maskMaterials = new Map()
function maskMaterial(material, color) {
  if (Array.isArray(material)) return material.map(item => maskMaterial(item, color))
  const key = material.side + ':' + color
  if (!maskMaterials.has(key)) maskMaterials.set(key, new MeshBasicMaterial({ color, side: material.side }))
  return maskMaterials.get(key)
}

// 用同一投影和深度缓冲重绘一次选中部件，保留其他部件的遮挡。蒙版只在用户切换部件时生成。
window.modelPartMask = (image, part) => {
  const view = views.get(image)
  const group = view?.model.groups.get(part)
  if (!group) return
  if (view.part === part) return view.mask
  const { model } = view
  const original = new Map()
  const mask = () => {
    model.mesh.traverse(obj => {
      if (!obj.isMesh) return
      original.set(obj, obj.material)
      obj.material = maskMaterial(obj.material, 0x000000)
    })
    group.traverse(obj => { if (obj.isMesh) obj.material = maskMaterial(obj.material, 0xffffff) })
  }
  try {
    const pixels = paint(view, mask)
    view.mask = pixels.getContext('2d').getImageData(0, 0, pixels.width, pixels.height).data
    view.part = part
    return view.mask
  } finally {
    for (const [obj, material] of original) obj.material = material
  }
}
