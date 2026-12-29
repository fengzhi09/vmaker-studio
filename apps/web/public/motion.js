(() => {
  const W = 1280, H = 720
  const pools = new WeakMap(), frames = new WeakMap(), outgoing = new WeakMap(), scratch = new WeakMap()
  const curves = {
    linear: t => t, in: t => t * t, out: t => t * (2 - t),
    smooth: t => t * t * (3 - 2 * t), hold: () => 0,
  }

  window.motionPose = function motionPose(layer, local) {
    const keys = layer.keys
    if (!keys?.length) return layer
    const i = keys.findIndex(k => k.frame > local)
    if (i < 0) return keys[keys.length - 1]
    if (!i) return keys[0]
    const a = keys[i - 1], b = keys[i]
    const t = curves[a.ease]((local - a.frame) / (b.frame - a.frame))
    const mix = name => a[name] + (b[name] - a[name]) * t
    return { x: mix('x'), y: mix('y'), scale: mix('scale') }
  }

  function surface(canvas) {
    const copy = document.createElement('canvas')
    copy.width = canvas.width
    copy.height = canvas.height
    return copy
  }

  function paint(g, image, layer, local, cover) {
    const { x, y, scale } = window.motionPose(layer, local)
    const { left, top, right, bottom } = layer.crop ?? { left: 0, top: 0, right: 0, bottom: 0 }
    const iw = image.videoWidth || image.displayWidth || image.naturalWidth || image.width
    const ih = image.videoHeight || image.displayHeight || image.naturalHeight || image.height
    const sw = iw * (100 - left - right) / 100, sh = ih * (100 - top - bottom) / 100
    const factor = (cover ? Math.max : Math.min)(W / sw, H / sh) * scale / 100
    const w = sw * factor, h = sh * factor
    g.drawImage(image, iw * left / 100, ih * top / 100, sw, sh, W * x / 100 - w / 2, H * y / 100 - h / 2, w, h)
  }

  function paintLayers(g, request) {
    for (const layer of request.layers) paint(g, request.media.get(layer.id), layer, request.local, false)
  }

  // 拾取图沿用叠加层的裁切和关键帧，排除被前景图片或视频盖住的部件。
  window.maskMotionLayers = (canvas, g) => {
    const request = frames.get(canvas)
    if (!request?.painted || !request.layers.length) return
    g.save()
    g.setTransform(g.canvas.width / W, 0, 0, g.canvas.height / H, 0, 0)
    g.globalCompositeOperation = 'destination-out'
    paintLayers(g, request)
    g.restore()
  }

  // 三套模板都在画完背景、写入文字前调用。文字坐标始终属于最终画幅。
  window.paintMotion = function paintMotion(g, image, background) {
    const request = frames.get(g.canvas)
    if (!request) return false
    const { main, local } = request
    g.save()
    try {
      g.imageSmoothingQuality = 'high'
      if (main) {
        if (!image) {
          let copy = scratch.get(g.canvas)
          if (!copy || copy.width !== g.canvas.width || copy.height !== g.canvas.height) {
            copy = surface(g.canvas)
            scratch.set(g.canvas, copy)
          }
          copy.getContext('2d').drawImage(g.canvas, 0, 0)
          image = copy
        }
        g.fillStyle = '#090a0d'
        g.fillRect(0, 0, W, H)
        paint(g, image, main, local, true)
      } else background?.()
      paintLayers(g, request)
      if (request.models) window.paintModels(g, request.models)
      request.painted = true
    } finally { g.restore() }
    return { character: request.character }
  }

  function transition(shot, local, previous, next) {
    const enter = previous?.motion?.transition
    const exit = next && shot.motion?.transition
    const half = Math.floor(shot.frames / 2)
    if (enter) {
      const mix = enter.kind === 'wipe' || enter.kind === 'dissolve'
      const span = Math.min(half, mix ? enter.frames : Math.ceil(enter.frames / 2))
      if (local < span) return { kind: enter.kind, mix, amount: 1 - local / span }
    }
    if (exit?.kind === 'black' || exit?.kind === 'white') {
      const span = Math.min(half, Math.floor(exit.frames / 2))
      if (local >= shot.frames - span) return { kind: exit.kind, amount: 1 - (shot.frames - 1 - local) / span }
    }
  }

  function blend(canvas, effect, still) {
    if (!effect) return
    const { width, height } = canvas
    const { kind, amount } = effect
    const g = canvas.getContext('2d')
    g.save()
    try {
      if (kind === 'wipe') {
        const x = Math.round(width * (1 - amount))
        g.drawImage(still, x, 0, width - x, height, x, 0, width - x, height)
      } else {
        g.globalAlpha = amount
        if (kind === 'dissolve') g.drawImage(still, 0, 0)
        else {
          g.fillStyle = kind === 'white' ? '#fff' : '#000'
          g.fillRect(0, 0, width, height)
        }
      }
    } finally { g.restore() }
  }

  // 划像和叠化在新镜头的开头揭示画面，前一镜定格在末帧，不改变旁白时间。
  async function lastFrame(canvas, previous) {
    const cached = outgoing.get(canvas)
    if (cached?.shot === previous) return cached.promise
    const still = surface(canvas)
    const promise = (async () => {
      try {
        await window.drawFrame(still, previous, previous.frames - 1)
        return still
      } finally { window.clearMotion(still); window.clearMediaShot(still) }
    })()
    outgoing.set(canvas, { shot: previous, promise })
    try { return await promise }
    catch (err) {
      if (outgoing.get(canvas)?.promise === promise) outgoing.delete(canvas)
      throw err
    }
  }

  // 每个活动视频层独立定位。同一文件在两层使用不同入点时也不能共用解码器。
  function videoPool(canvas, layers) {
    const pool = pools.get(canvas) ?? new Map()
    for (const [id, target] of pool) {
      if (layers.some(l => l.video && l.id === id)) continue
      window.clearMediaShot(target)
      pool.delete(id)
    }
    if (layers.some(l => l.video)) pools.set(canvas, pool)
    else pools.delete(canvas)
    return pool
  }

  function readVideo(canvas, pool, request, layer, videos) {
    const { src, video, id } = layer
    let target = pool.get(id)
    if (!target) {
      target = surface(canvas)
      pool.set(id, target)
    }
    request.media.set(id, target)
    const source = window.sourceFrame(video.start, video.end, request.local - layer.start, layer.end - layer.start)
    const scene = { animation: { id: src, frames: video.frames } }
    return window.drawVideoShot(target, scene, source, videos?.get(src), 0, undefined, request.local, video.frames, true)
  }

  window.clearMotion = canvas => {
    if (pools.has(canvas)) videoPool(canvas, [])
    window.clearModels?.(canvas)
    frames.delete(canvas)
    outgoing.delete(canvas)
  }

  window.composeMotion = async function composeMotion(canvas, shot, local, scene, previous, next, frozen, videos, render) {
    const effect = transition(shot, local, previous, next)
    const layers = (shot.motion?.layers ?? []).filter(l => !l.hidden && local >= l.start && local < l.end)
    const pool = videoPool(canvas, layers)
    const request = { main: shot.motion?.main, layers, local, media: new Map() }
    window.clearModels?.(canvas)
    frames.set(canvas, request)
    const current = () => frames.get(canvas) === request
    if (!effect?.mix) outgoing.delete(canvas)
    const sources = new Set(layers.filter(l => !l.video).map(l => l.src))
    if (scene.image) sources.add(scene.image.id)
    const missing = [...sources].filter(id => !window.readyMediaImage(id))
    try {
      if (missing.length) {
        if (!scene.animation?.live) window.clearMediaShot(canvas)
        window.drawMediaStatus(canvas, 'waiting', scene)
        await Promise.all(missing.map(id => window.prepareImage(id)))
        if (!current()) return
      }
      const pendingLayers = []
      const models = shot.models3d?.filter(m => !m.hidden && local >= m.start && local < m.end)
      if (models?.length) {
        request.character = models.some(m => m.outfit || m.action?.plan || m.action?.key === 'ride')
        pendingLayers.push(window.prepareModels(canvas, models, local).then(list => { request.models = list }))
      }
      for (const layer of layers) {
        if (layer.video) pendingLayers.push(readVideo(canvas, pool, request, layer, videos))
        else request.media.set(layer.id, window.readyMediaImage(layer.src))
      }
      if (pendingLayers.length) await Promise.all(pendingLayers)
      if (!current()) return
      const still = effect?.mix && !frozen ? await lastFrame(canvas, previous) : frozen
      if (!current()) return
      const pending = render()
      if (pending) await pending
      if (current()) blend(canvas, effect, still)
    } catch (err) {
      if (!current()) return
      window.drawMediaStatus(canvas, 'error', scene, err.message)
      throw err
    }
  }
})()
