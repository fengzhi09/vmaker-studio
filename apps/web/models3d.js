// 与画面渲染共用的薄入口。没有 3D 物体的项目不初始化 WebGL。
const previews = new WeakMap()
const rendered = new WeakMap()

window.characterBoard = async (...args) => {
  const { characterBoard } = await import('./model-renderer.js')
  return characterBoard(...args)
}

window.drawCharacterPart = async (canvas, src, action, outfit, frame, yaw) => {
  const token = {}
  previews.set(canvas, token)
  const { snapshot } = await import('./model-renderer.js')
  const { width, height } = canvas
  const ride = action?.key === 'ride'
  const extent = Math.min((ride ? .86 : .91) * height, (ride ? .89 : 1.23) * width)
  const image = await snapshot({ base: { src }, parts: [] }, [0, yaw, 0], extent, action, frame, outfit)
  if (previews.get(canvas) !== token) return
  const ctx = canvas.getContext('2d')
  ctx.fillStyle = '#f1f2f3'
  ctx.fillRect(0, 0, width, height)
  const offset = ride ? .117 * extent * Math.sin(yaw * Math.PI / 180) : 0
  ctx.drawImage(image, (width - image.width) / 2 - offset, (height - image.height) / 2)
}

window.openCharacter = async (canvas, src, signal) => {
  const { openCharacter } = await import('./model-renderer.js')
  return openCharacter(canvas, src, signal)
}

window.previewModel = async (canvas, spec, rotation) => {
  const token = {}
  previews.set(canvas, token)
  const { snapshot } = await import('./model-renderer.js')
  const { width, height } = canvas
  const image = await snapshot(spec, rotation, .7 * Math.min(width, height))
  if (previews.get(canvas) !== token) return
  const ctx = canvas.getContext('2d')
  ctx.clearRect(0, 0, width, height)
  ctx.drawImage(image, (width - image.width) / 2, (height - image.height) / 2)
}

window.prepareModels = async (canvas, clips, local) => {
  const { snapshot } = await import('./model-renderer.js')
  return Promise.all(clips.map(async clip => {
    const [rx, ry, rz] = clip.rotation
    const frame = local - clip.start
    const angle = ry + clip.spin * frame / 30
    const extent = canvas.height * .45 * clip.scale / 100
    const image = await snapshot(clip.asset.spec, [rx, angle, rz], extent, clip.action, frame, clip.outfit)
    return {
      id: clip.id, image,
      x: Math.round(canvas.width * clip.x / 100 - image.width / 2),
      y: Math.round(canvas.height * clip.y / 100 - image.height / 2),
    }
  }))
}

window.paintModels = (ctx, layers) => {
  const { canvas } = ctx
  ctx.save()
  ctx.resetTransform()
  for (const layer of layers) ctx.drawImage(layer.image, layer.x, layer.y)
  ctx.restore()
  rendered.set(canvas, { layers })
}

window.clearModels = canvas => rendered.delete(canvas)

// 仅在交互时读取透明通道。以视觉顺序覆盖较低层，点中镂空处可穿透到后面的物体。
function visiblePixels(canvas) {
  const frame = rendered.get(canvas)
  if (!frame) return
  if (frame.ids) return frame
  const { width, height } = canvas
  const ids = new Uint8Array(width * height)
  frame.layers.forEach(({ image, x, y }, index) => {
    const left = Math.max(x, 0), right = Math.min(x + image.width, width)
    const top = Math.max(y, 0), bottom = Math.min(y + image.height, height)
    if (left >= right || top >= bottom) return
    const pixels = image.getContext('2d').getImageData(left - x, top - y, right - left, bottom - top).data
    let alpha = 3
    for (let row = top; row < bottom; ++row) {
      for (let col = left; col < right; ++col, alpha += 4) {
        if (pixels[alpha]) ids[row * width + col] = index + 1
      }
    }
  })
  frame.ids = ids
  return frame
}

function pixelSpan(start, span, size) {
  const a = Math.min(start, start + span) * size / 100
  const b = Math.max(start, start + span) * size / 100
  const from = Math.max(0, Math.min(size - 1, Math.floor(a)))
  return [from, Math.min(size, Math.max(from + 1, Math.ceil(b)))]
}

// 同一画布像素只归最上面的可见物体。按像素中心采样原片部件图，避免缩略图分辨率影响排名。
window.rankModels = (canvas, box, map) => {
  const frame = visiblePixels(canvas)
  if (!frame && !map) return []
  const { width, height } = canvas
  const [x, endX] = pixelSpan(box.x, box.w, width)
  const [y, endY] = pixelSpan(box.y, box.h, height)
  const models = new Uint32Array((frame?.layers.length ?? 0) + 1)
  const parts = new Uint32Array(256)
  const ids = frame?.ids
  for (let j = y; j < endY; ++j) {
    const row = map ? Math.floor((j + .5) * map.height / height) * map.width : 0
    for (let i = x; i < endX; ++i) {
      const model = ids?.[j * width + i]
      if (model) ++models[model]
      else if (map) {
        const col = Math.floor((i + .5) * map.width / width)
        ++parts[map.data[(row + col) * 4]]
      }
    }
  }
  const hits = []
  // 先收集上层，同面积时稳定排序会保留叠放顺序。
  for (let i = models.length - 1; i > 0; --i) {
    if (models[i]) hits.push({ id: frame.layers[i - 1].id, count: models[i] })
  }
  for (let id = 1; id < parts.length; ++id) {
    if (parts[id]) hits.push({ id, count: parts[id] })
  }
  return hits.sort((a, b) => b.count - a.count)
}

window.pickModels = (canvas, box) => window.rankModels(canvas, box).map(hit => hit.id)

window.maskSourceHighlights = (canvas, overlay) => {
  const frame = rendered.get(canvas)
  if (!frame) return
  const ctx = overlay.getContext('2d')
  ctx.save()
  ctx.setTransform(overlay.width / canvas.width, 0, 0, overlay.height / canvas.height, 0, 0)
  ctx.globalCompositeOperation = 'destination-out'
  for (const layer of frame.layers) ctx.drawImage(layer.image, layer.x, layer.y)
  ctx.restore()
}

window.outlineModels = (canvas, overlay, selection, part) => {
  const { width, height } = canvas
  const ctx = overlay.getContext('2d')
  ctx.clearRect(0, 0, overlay.width, overlay.height)
  if (!selection.length) return
  const frame = visiblePixels(canvas)
  if (!frame) return
  const selected = [false, ...frame.layers.map(l => selection.includes(l.id))]
  const ids = part ? frame.ids.slice() : frame.ids
  if (part) {
    const index = selected.indexOf(true)
    if (index < 0) return
    const { image, x, y } = frame.layers[index - 1]
    const pixels = window.modelPartMask(image, part)
    if (!pixels) return
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] !== index) continue
      const pos = (Math.floor(i / width) - y) * image.width + i % width - x
      if (pixels[pos * 4] < 128) ids[i] = 0
    }
  }
  const mask = ctx.createImageData(width, height)
  for (let i = 0; i < ids.length; ++i) {
    const id = ids[i]
    if (!selected[id]) continue
    const edge = ids[i - 2] !== id || ids[i + 2] !== id || ids[i - 2 * width] !== id || ids[i + 2 * width] !== id
    const px = i * 4
    mask.data[px] = 86
    mask.data[px + 1] = 255
    mask.data[px + 2] = 203
    mask.data[px + 3] = edge ? 255 : 61
  }
  ctx.putImageData(mask, 0, 0)
}
