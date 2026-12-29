import { MathUtils, RepeatWrapping, SRGBColorSpace, Texture } from 'three'

export async function clothImage(id) {
  if (!window.readyMediaImage(id)) await window.prepareImage(id)
  const image = window.readyMediaImage(id)
  if (!image) throw new Error('衣料贴图无法读取，请重新导入。')
  return image
}

// 生成器把手和衣袖、脖子和衣领分别放在同一个节点中。只有这些材质的顶点属于衣料。
const cloth = new Set(['Fabric', 'Panel', 'PipedEdge', 'Binding', 'Lining', 'Twill', 'Undershirt'])
const trim = new Set(['PipedEdge', 'Binding'])

function fit(part, outfit) {
  const { base, positions, group } = part
  if (!base) return
  const { hem, sleeve, fold } = outfit
  for (let i = 0; i < positions.count; ++i) {
    const x = base.getX(i), y = base.getY(i), z = base.getZ(i)
    if (group === 'Character_Sleeves') {
      const width = 1 + (sleeve - 1) * MathUtils.smoothstep(Math.abs(x), .19, .55)
      positions.setXYZ(i, x, 1.33 + (y - 1.33) * width, z * width)
    } else {
      const skirt = group === 'Character_Skirt'
      const u = skirt ? 1 - MathUtils.smoothstep(y, .04, .94) : 1 - MathUtils.smoothstep(y, .9, 1.13)
      const ripple = Math.sin(19 * Math.atan2(x, z) + y * 4)
      const width = 1 + u * ((hem - 1) + (fold - 1) * .15 * ripple)
      positions.setXYZ(i, x * width, y, z * width)
    }
  }
  positions.needsUpdate = true
}

// 每个已加载骨模只持有一套可更新的衣料副本。尺寸取自蒙皮前的原始坐标，连续拖动滑块不累计变形。
export function wardrobe(scene) {
  const parts = []
  const map = new Texture()
  // 长袍的裙片 UV 从腰部向下展开。布样按图像原方向织入，避免花蕾上下颠倒。
  map.flipY = true
  map.colorSpace = SRGBColorSpace
  map.wrapS = map.wrapT = RepeatWrapping
  for (const group of ['Character_Skirt', 'Character_Sleeves', 'Character_Robe', 'Character_Jacket', 'Character_Trousers']) {
    scene.getObjectByName(group)?.traverse(mesh => {
      if (!mesh.isMesh || !cloth.has(mesh.material.name)) return
      const original = mesh.material
      const material = original.clone()
      if (original.name === 'Fabric') material.map = map
      const shape = ['Character_Skirt', 'Character_Sleeves', 'Character_Jacket'].includes(group)
      const positions = shape ? mesh.geometry.attributes.position : undefined
      parts.push({ group, mesh, original, material, positions, base: positions?.clone() })
    })
  }
  let shapeKey
  return {
    apply(outfit, image) {
      if (outfit && image !== map.image) {
        map.image = image
        map.needsUpdate = true
      }
      if (outfit) map.repeat.setScalar(outfit.repeat)
      const shape = outfit && [outfit.hem, outfit.sleeve, outfit.fold].join()
      for (const part of parts) {
        const { mesh, material, original } = part
        mesh.material = outfit ? material : original
        if (outfit && original.name !== 'Fabric') {
          material.color.set(trim.has(original.name) ? outfit.trim : outfit.color)
          if (original.name === 'Lining' || original.name === 'Twill') material.color.multiplyScalar(.58)
        }
        if (shape !== shapeKey) fit(part, outfit ?? { hem: 1, sleeve: 1, fold: 1 })
        const gather = mesh.morphTargetDictionary?.KneeDrape
        if (outfit && gather !== undefined) mesh.morphTargetInfluences[gather] *= outfit.fold
      }
      shapeKey = shape
    },
    dispose() {
      map.dispose()
      for (const { mesh, original, material } of parts) {
        mesh.material = original
        material.dispose()
      }
    },
  }
}
