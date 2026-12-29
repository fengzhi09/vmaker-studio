import { CylinderGeometry, Euler, Group, MathUtils, Matrix4, Mesh, MeshStandardMaterial, Quaternion, Vector3 } from 'three'
import { makeBike } from './character-bike.js'

const { sin, cos, PI } = Math
const { smoothstep, lerp } = MathUtils
const tau = 2 * PI
const v = (...coords) => new Vector3(...coords)
const turn = (x, y = 0, z = 0) => new Quaternion().setFromEuler(new Euler(x, y, z, 'XYZ'))
const difference = (b, a) => b.clone().sub(a)
const add = (origin, offset, rotation) => origin.clone().add(offset.applyQuaternion(rotation))
const down = v(0, -1, 0)

// 和 Blender 的 limb 一样，弯曲方向由肘或膝的极向量控制，保持两段骨长。
function joint(start, end, pole, upper, lower) {
  const axis = difference(end, start)
  const distance = MathUtils.clamp(axis.length(), .08, upper + lower - .00001)
  const a = (upper ** 2 - lower ** 2 + distance ** 2) / (2 * distance)
  axis.normalize()
  end.copy(start).addScaledVector(axis, distance)
  pole.addScaledVector(axis, -axis.dot(pole)).normalize()
  return start.clone().addScaledVector(axis, a).addScaledVector(pole, Math.sqrt(Math.max(0, upper ** 2 - a ** 2)))
}

function aimArm(direction, s, up) {
  const x = direction.normalize().multiplyScalar(s)
  const z = v().crossVectors(x, up).normalize()
  const y = v().crossVectors(z, x)
  return new Quaternion().setFromRotationMatrix(new Matrix4().makeBasis(x, y, z))
}

// 从逆绑定矩阵还原静止坐标。各个求解器只写米制空间里的目标点，最后统一转换成父骨骼下的局部变换。
function body(skeleton) {
  const joints = new Map()
  skeleton.bones.forEach((bone, i) => {
    const rest = skeleton.boneInverses[i].clone().invert()
    joints.set(bone.name, { bone, anchor: v().setFromMatrixPosition(rest),
      bind: new Quaternion().setFromRotationMatrix(rest), position: v(), rotation: new Quaternion() })
  })
  return (name, point, rotation, weight) => {
    const item = joints.get(name)
    if (!item) return
    const { bone, anchor, bind, position } = item
    const parent = joints.get(bone.parent.name)
    position.copy(point ?? anchor)
    item.rotation.copy(rotation).multiply(bind)
    const local = position.clone()
    const q = item.rotation.clone()
    if (parent) {
      const inverse = parent.rotation.clone().invert()
      local.sub(parent.position).applyQuaternion(inverse)
      q.premultiply(inverse)
    }
    bone.position.lerp(local, weight)
    bone.quaternion.slerp(q, weight)
  }
}

function rideArms(shoulder, s) {
  const wrist = v(.254 * s, 1.104, .477)
  const elbow = joint(shoulder, wrist, v(s * .44, -.87, -.72), .284, .24)
  const hand = aimArm(v(0, -.14, 1), s, v(0, 1, .14))
  return { elbow, wrist, hand }
}

// 跑步时上臂先摆，前臂稍滞后，手掌沿前臂方向轻扣。
function runArms(shoulder, s, phase) {
  const swing = -s * cos(phase + .77)
  const arc = -.445 + .815 * swing
  const tilt = -.185 - 1.095 * s * cos(phase + .65)
  const upper = v(.20 * s, -cos(arc), sin(arc)).normalize()
  const fore = v(-s * (.25 + .19 * swing), sin(tilt), cos(tilt)).normalize()
  const elbow = shoulder.clone().addScaledVector(upper, .284)
  const wrist = elbow.clone().addScaledVector(fore, .24)
  const hand = aimArm(fore.add(v(-.07 * s, .08 * swing, -.02)), s, v(s, .12, .06))
  return { elbow, wrist, hand }
}

const sections = [.117, .142, .169, .195, .246, .315, .373, .419, .454, .496, .543, .589, .626, .657]
function arms(set, s, chest, torso, phase, ride) {
  const shoulder = add(chest, v(.17 * s, .15, 0), torso)
  const { elbow, wrist, hand } = ride ? rideArms(shoulder, s) : runArms(shoulder, s, phase)
  const upper = aimArm(difference(elbow, shoulder), s, ride ? v(0, .87, .56) : v(s, .38, 0))
  const fore = aimArm(difference(wrist, elbow), s, ride ? v(0, 1, .2) : v(s, .28, 0))
  set('Upper' + s, shoulder, upper)
  set('Fore' + s, elbow, fore)
  set('Wrist' + s, wrist, fore.clone().slerp(hand, .5))
  set('Hand' + s, wrist, hand)
  for (let digit = 0; digit < 4; digit++) {
    const base = add(wrist, v(.087 * s, 0, s * (digit - 1.57) * .016), hand)
    const curl = ride ? 1.58 : 1.37 - .09 * digit - .07 * s * cos(phase + .38)
    const middle = hand.clone().multiply(turn(0, 0, -s * curl))
    const tip = add(base, v(.034 * s, -.005, 0), middle)
    set('Digit' + s + '_' + digit, base, middle)
    set('Tip' + s + '_' + digit, tip, middle.multiply(turn(0, 0, -1.18 * s)))
  }
  for (let i = 0; i < sections.length; i++) {
    const x = sections[i]
    const q = smoothstep(x, .335, .551), k = smoothstep(x, .13, .212)
    const start = add(shoulder, v(s * (x - .17), 0, 0), upper)
    const end = add(elbow, v(s * (x - .454), 0, 0), fore)
    const center = add(chest, v(s * x, .15, 0), torso).lerp(start.lerp(end, q), k)
    center.y -= .025 * smoothstep(x, .112, .171) * (1 - smoothstep(x, .18, .291))
    const rotation = torso.clone().slerp(upper.clone().slerp(fore, q), k)
    const suffix = s + '_' + i
    set('Sleeve' + suffix, center, rotation)
    center.y -= smoothstep(x, .23, .63) * (.01 + .006 * sin(phase - 2 * x))
    set('Fall' + suffix, center, rotation)
  }
}

function stride(angle, s) {
  const t = (angle / tau + (s < 0 ? .5 : 0)) % 1
  const support = .33, distance = 1.75
  const swing = Math.max(0, (t - support) / (1 - support))
  const heel = -.085, toe = .66
  const pitch = t < support
    ? heel * (1 - smoothstep(t, 0, .055)) + toe * smoothstep(t, .18, support)
    : toe + .71 * smoothstep(swing, 0, .31) - 1.52 * smoothstep(swing, .31, .87)
      + (.15 + heel) * smoothstep(swing, .87, 1)
  // 以鞋底接触点为轴滚动。离地后才把支点送到下一步，收腿比伸腿早。
  const pivot = p => p > 0 ? .163 : -.052
  const roll = p => .077 * sin(p) + pivot(p) * (1 - cos(p))
  const lift = .204 * sin(PI * swing) ** 1.24 * (1 + .67 * cos(PI * swing))
  const height = .077 * cos(pitch) + pivot(pitch) * sin(pitch) + lift
  const advance = smoothstep(swing, 0, 1) ** 1.15
  const z = .175 - distance * t + (t < support ? roll(pitch) : lerp(roll(toe), distance + roll(heel), advance))
  return { ankle: v(s * .071, height, z), pitch }
}

function leg(set, s, hip, angle, ride) {
  const { ankle, pitch } = ride
    ? { ankle: v(s * .145, .398 - s * .16 * sin(angle), -.069 + s * .16 * cos(angle)), pitch: 0 }
    : stride(angle, s)
  const knee = joint(hip, ankle, v(.055 * s, 0, 1), .411, .411)
  const aim = (a, b) => new Quaternion().setFromUnitVectors(down, difference(b, a).normalize())
  set('Thigh' + s, hip, aim(hip, knee))
  set('Shin' + s, knee, aim(knee, ankle))
  set('Foot' + s, ankle, turn(pitch, s * .06))
  return { hip, knee, ankle }
}

function skirt(set, root, angle, [left, right], ride) {
  const lead = Math.max(left.knee.z, right.knee.z)
  const rear = Math.min(left.ankle.z, right.ankle.z)
  const toe = Math.max(left.ankle.z, right.ankle.z)
  const recovery = smoothstep(-rear, .15, .38)
  const kneeLift = .13 + .08 * smoothstep(lead, .165, .323)
  for (let i = 1; i <= 6; i++) {
    const u = i / 6
    const drape = smoothstep(u, .49, .98)
    const tuck = smoothstep(u, .34, .64) * (1 - smoothstep(u, .69, 1))
    const frontShift = lerp(.64 * lead + .016, .5 * (lead + toe) - .09, drape)
    for (let j = 0; j < 8; ++j) {
      const front = cos(j * PI / 4), side = sin(j * PI / 4)
      const knee = left.knee.clone().lerp(right.knee, .5 + side * .45)
      const back = Math.max(0, -front)
      const center = v(.18 * side, .94 - .148 * i, .18 * front)
      if (ride) {
        const over = smoothstep(front, -.25, .62)
        const rise = smoothstep(u, 0, .31) * (1 - smoothstep(u, .37, .94))
        center.y += .066 + (.27 + .14 * back) * u + (knee.y - .70) * over * sin(u * PI)
        const apron = -.115 + .146 * smoothstep(u, 0, .9) + (.138 + .6 * knee.z) * rise
        const gathered = -.12 + .15 * smoothstep(u, .12, .77) + .39 * back * u ** 2
        center.z += lerp(gathered, apron, over)
        center.x += side * (.084 * sin(u * PI) + .018 * u)
      } else {
        // 前襟包住领先的膝盖。左右裙片分别跟随腿，后摆在脚跟回收时局部提起。
        const foot = left.ankle.clone().lerp(right.ankle, .5 + side * .45)
        const over = smoothstep(front, -.56, .64)
        const drag = lerp(knee.z, foot.z, .86 * drape) * smoothstep(u, .06, .51)
        const sway = sin(2 * angle + j * PI / 4 - 3 * u)
        const fold = sin(angle - 4.1 * u) * side
        const flutter = sin(2 * angle - 8 * u + front * 2)
        const heel = smoothstep(foot.y, .19, .36) * smoothstep(-foot.z, .07, .29)
        const raise = kneeLift + (.13 + .145 * recovery + .11 * heel) * back
        center.y += (root.y - .90) * (1 - u) + (raise + .058 * fold + .021 * sway + .024 * flutter) * u ** 1.5
        center.z += lerp(.16 * rear + .014 * drape, frontShift, over) * smoothstep(u, 0, .39)
        center.z += (.5 * drag - .026 * drape) * side ** 2 + (.049 * fold - .036 * flutter) * u ** 2 * (1 - .8 * over)
        center.z += tuck * (.023 * over - .062 * back + .013 * sway)
        center.x += (root.x + (.008 + .041 * over) * side + .019 * sway) * u + .026 * side * tuck
      }
      set('Cloth' + i + '_' + j, center, new Quaternion())
    }
  }
}

// 长袍的原网格止于鞋口。提起衣摆时，用深色打底裤补齐小腿与鞋子的连接。
function leggings(parent) {
  const group = new Group()
  const cloth = new MeshStandardMaterial({ color: 0x353443, roughness: .85 })
  const geometry = new CylinderGeometry(.04, .047, 1, 20)
  for (let i = 0; i < 2; i++) group.add(new Mesh(geometry, cloth))
  parent.add(group)
  return (legs, ride) => {
    group.visible = !!legs
    legs?.forEach(({ knee, ankle }, i) => {
      const mesh = group.children[i]
      const span = ride ? .66 : .98
      mesh.position.copy(knee).lerp(ankle, 1.02 - span / 2)
      mesh.scale.y = knee.distanceTo(ankle) * span
      mesh.quaternion.setFromUnitVectors(down, difference(ankle, knee).normalize())
    })
  }
}

export function movement(scene) {
  let skeleton
  scene.traverse(node => { skeleton ??= node.skeleton })
  const pose = body(skeleton)
  const pants = scene.getObjectByName('Character_Skirt') && leggings(scene)
  let bike
  return (ride, angle, weight) => {
    if (ride && !bike) {
      bike = makeBike()
      scene.add(bike.mesh)
    }
    if (bike) bike.mesh.visible = ride
    if (!weight) { pants?.(); return }
    if (ride) bike.turn(angle)
    const set = (name, position, rotation) => pose(name, position, rotation, weight)
    const root = ride ? v(.006 * cos(angle), .965, -.116)
      : v(.017 * sin(angle), .837 - .036 * cos(2 * angle - 1.97), 0)
    const lean = ride ? .45 + .012 * sin(2 * angle) : .39 + .028 * sin(2 * angle)
    const torso = turn(lean, (ride ? .036 : .19) * cos(angle + .62))
    const spine = add(root, v(0, .1, 0), turn(lean * .5))
    const chest = add(spine, v(0, .18, 0), torso)
    const pelvis = ride ? new Quaternion() : turn(0, -.14 * cos(angle + .77))
    set('Root', root, pelvis)
    set('Spine', spine, turn(lean * .5))
    set('Chest', chest, torso)
    set('Head', add(chest, v(0, .22, 0), torso), turn((ride ? .078 : .145) + .015 * sin(angle), .03 * cos(angle)))
    const legs = [-1, 1].map(s => {
      arms(set, s, chest, torso, angle, ride)
      return leg(set, s, add(root, v(.082 * s, 0, 0), pelvis), angle, ride)
    })
    if (pants) {
      pants(legs, ride)
      skirt(set, root, angle, legs, ride)
    }
  }
}
