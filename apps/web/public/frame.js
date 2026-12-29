(() => {
  const FPS = 30
  // 原纸盒动画三段时段，帧区间左闭右开：0..128 / 129..185 / 186..263
  const SEGMENTS = { paper0: [0, 129], paper1: [129, 186], paper2: [186, 264] }
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n))

  window.textDefaults = function textDefaults(shot, field) {
    const scene = shot.placed
    const renderer = scene.animation || scene.image ? window.drawMediaImage
      : Object.hasOwn(SEGMENTS, shot.art) ? window.drawPaper : window.drawType
    return { color: renderer.textColor(scene.style, field) }
  }

  window.sourceFrame = (start, end, local, total) =>
    start + (total === 1 ? 0 : Math.round(local * (end - start - 1) / (total - 1)))

  window.drawFrame = function drawFrame(canvas, shot, localFrame, scene, videoFile, playing = false, previous, next, frozen, videos) {
    const placed = shot && shot.placed ? shot.placed : null
    const active = scene ?? placed ?? {}
    const total = Math.max(1, Math.trunc(Number(shot && shot.frames) || 0))
    const local = clamp(Number.isFinite(localFrame) ? localFrame : 0, 0, total - 1)
    const compose = render => {
      if (shot?.models3d?.length || shot?.motion || previous?.motion?.transition) {
        return window.composeMotion(canvas, shot, local, active, previous, next, frozen, videos, render)
      }
      window.clearMotion?.(canvas)
      return render()
    }
    if (!active.animation?.live) window.clearLiveShot?.(canvas)
    if (active.animation) {
      // 拉伸或缩短镜头时，保留源视频的首尾帧。
      const trim = shot?.motion?.trim?.src === active.animation.id ? shot?.motion?.trim : undefined
      const { start, end } = trim ?? { start: 0, end: active.animation.frames }
      const source = window.sourceFrame(start, end, local, total)
      if (active.animation.live) {
        // 先取得源帧，再按同一时间点定位叠加层，避免等待期间视频、转场和文字错帧。
        return window.drawLiveShot(canvas, active, source, playing, image =>
          compose(() => window.drawMediaImage(canvas, source / FPS, active, image, 0, shot?.text, local, total)))
      }
      const rate = playing && !trim ? active.animation.frames / total : 0
      return compose(() => window.drawVideoShot(canvas, active, source, videoFile, rate, shot?.text, local, total))
    }
    return compose(() => drawScene(canvas, shot, local, total, active))
  }

  function drawScene(canvas, shot, local, total, active) {
    const image = active && active.image ? active.image : null
    if (image && typeof window.drawMediaShot === 'function') {
      window.drawMediaShot(canvas, active, image, local, total, shot)
      return
    }
    // 无图镜头必须清掉画布最新帧登记，防止旧图异步回调覆盖
    if (typeof window.clearMediaShot === 'function') window.clearMediaShot(canvas)
    const art = shot && shot.art
    const seg = Object.hasOwn(SEGMENTS, art) ? SEGMENTS[art] : null
    if (seg) {
      const [start, end] = seg
      const span = end - start
      // 按 shot.frames 线性锚定到原时段；总帧数等于原长度时逐帧一致
      const mapped = Math.floor(start + local * span / total)
      const frame = clamp(mapped, start, end - 1)
      window.drawPaper(canvas, frame / FPS, active, shot?.text, local, total)
      return
    }
    window.drawType(canvas, local / FPS, active, shot?.text, local, total)
  }
})()
