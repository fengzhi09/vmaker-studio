(() => {
  const W = 1280, H = 720
  const TITLE_BASELINE = 88, CAPTION_TOP = 0.65 * H, CAPTION_INK = '#ffffff'
  const CAPTION_BAND_BOTTOM = 656, CAPTION_LINE_GAP = 1.38, CAPTION_CAPS = [58, 54, 48, 40]
  const MAX_CACHE = 32
  const sans = '"Noto Sans SC","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif'
  const serif = '"Noto Serif SC","Songti SC","Noto Serif CJK SC",serif'
  const palettes = {
    paper: { accent: '#e0813f', ink: '#fffaf2', scrim: '18,10,5', top: '24,14,7', base: '#1b120c', font: serif, weight: 800 },
    night: { accent: '#85dcff', ink: '#f4fbff', scrim: '2,6,16', top: '3,8,22', base: '#0a1020', font: sans, weight: 760 },
    mint: { accent: '#2fc4a8', ink: '#f3fffb', scrim: '1,13,11', top: '2,20,17', base: '#082420', font: sans, weight: 760 },
  }
  const ACCENT_RE = /^#[0-9a-fA-F]{6}$/, CJK_RE = /[\u4e00-\u9fff]/
  const FORBIDDEN_START = /^[，、。！？；：,.!?;:”’»」】）》…—]/u
  const OPENING_END = /[「《（“‘【]$/u, PAUSE_END = /[，、。！？；：,.!?;:“”]$/u, ALNUM = /[a-zA-Z0-9]/
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n))
  const cache = new Map(), canvasStates = new WeakMap(), layoutCache = new Map()
  const shortId = (id) => String(id).slice(0, 8)
  const defaultSrc = (id) => '/media/' + encodeURIComponent(id) + '.jpg'
  const failMsg = (id) => '画面加载失败（' + shortId(id) + '）：图片不存在或无法解码，请点击画面重试'

  function hexA(hex, alpha) {
    const n = parseInt(hex.slice(1), 16)
    return 'rgba(' + ((n >> 16) & 255) + ',' + ((n >> 8) & 255) + ',' + (n & 255) + ',' + alpha + ')'
  }
  function getPalette(scene, captionFont) {
    const s = scene || {}
    const look = Object.hasOwn(palettes, s.style) ? s.style : 'paper'
    const pal = palettes[look]
    const accent = typeof s.accent === 'string' && ACCENT_RE.test(s.accent) ? s.accent : pal.accent
    return { ...pal, look, accent, ...window.textPaint.resolveFont(captionFont, pal.font, pal.weight) }
  }
  function touch(id, entry) {
    if (cache.get(id) === entry) { cache.delete(id); cache.set(id, entry) }
  }
  function evictIfNeeded(keepId) {
    if (cache.size <= MAX_CACHE) return
    for (const [key, entry] of cache) {
      if (cache.size <= MAX_CACHE) break
      if (key === keepId || entry.status !== 'ready') continue
      cache.delete(key)
      const img = entry.img
      if (img && typeof img.close === 'function') {
        try { img.close() } catch (err) { console.error('释放画面缓存失败：', err) }
      }
    }
  }
  function getReady(id) {
    const entry = cache.get(id)
    if (!entry || entry.status !== 'ready') return null
    touch(id, entry)
    return entry
  }
  function decodeSource(src, id) {
    return new Promise((resolve, reject) => {
      if (typeof Image === 'undefined') { reject(new Error('当前环境不支持图片解码，无法加载画面')); return }
      let img
      try { img = new Image() } catch (err) { reject(new Error('浏览器无法创建图片对象，无法加载画面')); return }
      let settled = false
      const fail = () => {
        if (settled) return
        settled = true
        reject(new Error(failMsg(id)))
      }
      const finish = () => {
        if (settled) return
        if (!(img.naturalWidth || img.width) || !(img.naturalHeight || img.height)) { fail(); return }
        settled = true
        resolve(img)
      }
      img.decoding = 'async'
      img.onload = () => {
        if (settled) return
        if (typeof img.decode === 'function') {
          img.decode().then(finish, () => {
            if (img.complete && (img.naturalWidth || img.width)) finish()
            else fail()
          })
        } else finish()
      }
      img.onerror = fail
      try { img.src = src } catch (err) { fail() }
    })
  }
  function ensure(id, src, force) {
    const existing = cache.get(id)
    if (existing && existing.status === 'ready' && !force) { touch(id, existing); return Promise.resolve() }
    if (existing && existing.status === 'loading' && existing.src === src && !force) return existing.promise
    const entry = { status: 'loading', img: null, src, error: '', promise: null, attempt: (existing ? existing.attempt : 0) + 1 }
    cache.delete(id)
    cache.set(id, entry)
    const promise = decodeSource(src, id).then(
      (img) => {
        if (cache.get(id) !== entry) return
        entry.status = 'ready'; entry.img = img; entry.error = ''; entry.promise = null
        touch(id, entry)
        evictIfNeeded(id)
      },
      (err) => {
        if (cache.get(id) === entry) {
          entry.status = 'error'; entry.img = null; entry.promise = null
          entry.error = err && typeof err.message === 'string' && CJK_RE.test(err.message) ? err.message : failMsg(id)
        }
        throw err
      },
    )
    entry.promise = promise
    promise.catch(() => {}) // 防止内部异步加载产生未处理 rejection；调用方仍能收到失败
    return promise
  }
  window.readyMediaImage = id => getReady(id)?.img
  window.prepareImage = function prepareImage(id, src) {
    if (typeof id !== 'string' || !id.trim()) return Promise.reject(new Error('缺少有效的图片标识，无法加载画面'))
    const actual = typeof src === 'string' && src.trim() ? src : defaultSrc(id)
    const existing = cache.get(id)
    const retry = !existing || existing.status === 'error' || (existing.status === 'loading' && existing.src !== actual)
    let task
    try { task = ensure(id, actual, retry) } catch (err) {
      return Promise.reject(new Error('画面加载失败（' + shortId(id) + '）：请检查媒体文件后重试'))
    }
    return task.then(() => undefined, (err) => {
      const message = err && typeof err.message === 'string' && CJK_RE.test(err.message) ? err.message : failMsg(id)
      const out = new Error(message)
      out.cause = err
      throw out
    })
  }

  function canvasState(canvas) {
    let st = canvasStates.get(canvas)
    if (!st) { st = { latest: null, watching: null, retryBound: false }; canvasStates.set(canvas, st) }
    return st
  }
  function prepareCanvas(canvas) {
    const g = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null
    if (!g) return null
    g.save()
    g.setTransform((canvas.width || W) / W, 0, 0, (canvas.height || H) / H, 0, 0)
    g.globalAlpha = 1; g.globalCompositeOperation = 'source-over'
    g.lineJoin = 'round'; g.lineCap = 'round'; g.textAlign = 'left'; g.textBaseline = 'middle'
    return g
  }

  function drawAtmosphere(g, pal) {
    const bottom = g.createLinearGradient(0, H * 0.36, 0, H)
    bottom.addColorStop(0, 'rgba(' + pal.scrim + ',0)'); bottom.addColorStop(0.34, 'rgba(' + pal.scrim + ',0.10)')
    bottom.addColorStop(0.56, 'rgba(' + pal.scrim + ',0.46)'); bottom.addColorStop(0.78, 'rgba(' + pal.scrim + ',0.82)')
    bottom.addColorStop(1, 'rgba(' + pal.scrim + ',0.96)')
    g.fillStyle = bottom; g.fillRect(0, 0, W, H)
    const top = g.createLinearGradient(0, 0, 0, H * 0.30)
    top.addColorStop(0, 'rgba(' + pal.top + ',0.72)'); top.addColorStop(0.55, 'rgba(' + pal.top + ',0.28)')
    top.addColorStop(1, 'rgba(' + pal.top + ',0)')
    g.fillStyle = top; g.fillRect(0, 0, W, H * 0.30)
    const side = g.createLinearGradient(0, 0, W, 0)
    side.addColorStop(0, 'rgba(' + pal.scrim + ',0.30)'); side.addColorStop(0.18, 'rgba(' + pal.scrim + ',0)')
    side.addColorStop(0.82, 'rgba(' + pal.scrim + ',0)'); side.addColorStop(1, 'rgba(' + pal.scrim + ',0.30)')
    g.fillStyle = side; g.fillRect(0, 0, W, H)
    const glow = g.createLinearGradient(0, H * 0.72, 0, H)
    glow.addColorStop(0, hexA(pal.accent, 0)); glow.addColorStop(1, hexA(pal.accent, 0.12))
    g.fillStyle = glow; g.fillRect(0, H * 0.72, W, H * 0.28)
  }

  function layoutCaption(g, text, pal, requested) {
    const key = pal.look + '|' + pal.weight + '|' + pal.font + '|' + requested + '|' + text
    if (layoutCache.has(key)) return layoutCache.get(key)
    const glyphs = window.textPaint.glyphs(text), m = glyphs.length
    if (!m) return null
    const maxW = W - 192, maxH = CAPTION_BAND_BOTTOM - CAPTION_TOP - 4
    g.font = pal.weight + ' 100px ' + pal.font
    const widths = [0]
    for (const c of glyphs) widths.push(widths.at(-1) + g.measureText(c).width)
    let best = null
    const maxLines = Math.min(4, m)
    for (let count = 1; count <= maxLines; count++) {
      let dp = new Array(m + 1).fill(Infinity)
      dp[0] = 0
      const backs = []
      for (let k = 1; k <= count; k++) {
        const ndp = new Array(m + 1).fill(Infinity), back = new Array(m + 1).fill(-1), remain = count - k
        for (let j = 1; j <= m; j++) {
          if (m - j < remain || (remain === 0 && j !== m)) continue
          for (let i = k - 1; i < j; i++) {
            if (!Number.isFinite(dp[i]) || !glyphs.slice(i, j).join('').trim()) continue
            const w = widths[j] - widths[i]
            let penalty = w * w
            if (j < m) {
              if (FORBIDDEN_START.test(glyphs[j])) penalty += 90000
              if (OPENING_END.test(glyphs[j - 1])) penalty += 90000
              if (ALNUM.test(glyphs[j - 1]) && ALNUM.test(glyphs[j])) penalty += 60000
              if (PAUSE_END.test(glyphs[j - 1])) penalty -= 30000
            }
            const val = dp[i] + penalty
            if (val < ndp[j]) { ndp[j] = val; back[j] = i }
          }
        }
        backs.push(back); dp = ndp
      }
      if (!Number.isFinite(dp[m])) continue
      const breaks = []
      let cur = m
      for (let k = count - 1; k >= 0; k--) { breaks.unshift(cur); cur = backs[k][cur] }
      const lines = breaks.map((b, idx) => glyphs.slice(idx ? breaks[idx - 1] : 0, b).join('').trim())
      let peak = 1
      for (const line of lines) peak = Math.max(peak, g.measureText(line).width)
      const heightUnits = 100 + (count - 1) * CAPTION_LINE_GAP * 100
      const size = Math.min((maxW * 100) / peak, (maxH * 100) / heightUnits, requested ?? CAPTION_CAPS[count - 1])
      const finalSize = Math.floor(size * 10) / 10
      if (finalSize > 0 && (!best || finalSize > best.size + 0.05)) best = { lines, size: finalSize, spacing: finalSize * CAPTION_LINE_GAP }
    }
    if (layoutCache.size >= 64) layoutCache.delete(layoutCache.keys().next().value)
    layoutCache.set(key, best)
    return best
  }

  function drawTitle(g, scene, pal, style = {}, frame, total) {
    const title = String(scene.title == null ? '' : scene.title).replace(/[\r\n]+/g, ' ').trim()
    if (!title || !window.textPaint.visible(style, frame)) return
    const x = 110, maxW = W - x - 64
    const { font, weight } = window.textPaint.resolveFont(style.font, sans)
    let size = style.size ?? 34
    g.font = weight + ' ' + size + 'px ' + font
    const w = g.measureText(title).width
    if (w > maxW) size = Math.max(style.size ? 1 : 18, Math.floor(size * maxW / w * 10) / 10)
    g.save()
    g.fillStyle = pal.accent
    if (!window.textPaint.custom(style)) g.fillRect(88, TITLE_BASELINE - 19, 6, 38)
    g.font = weight + ' ' + size + 'px ' + font
    g.textBaseline = 'middle'
    g.shadowColor = 'rgba(' + pal.scrim + ',0.85)'; g.shadowBlur = 14; g.shadowOffsetY = 2
    g.lineWidth = Math.max(2, size * 0.075); g.strokeStyle = 'rgba(' + pal.scrim + ',0.5)'
    const ascent = g.measureText(title).actualBoundingBoxAscent ?? size / 2
    const y = style.size ? Math.max(TITLE_BASELINE, ascent + g.lineWidth) : TITLE_BASELINE
    g.fillStyle = style.color ?? pal.ink
    window.textPaint.drawBlock(g, style, frame, total, { lines: [title], size, x, y, maxWidth: maxW, stroke: g.lineWidth })
    g.restore()
  }

  function drawCaption(g, scene, pal, style = {}, frame, total) {
    const text = String(scene.caption == null ? '' : scene.caption).replace(/[\r\n]+/g, ' ').trim()
    if (!text || !window.textPaint.visible(style, frame)) return
    const layout = layoutCaption(g, text, pal, style.size)
    if (!layout || !layout.lines.length) return
    const { lines, size, spacing } = layout
    const extent = size + (lines.length - 1) * spacing
    const top = (CAPTION_TOP + CAPTION_BAND_BOTTOM) / 2 - extent / 2
    const maxW = W - 192
    g.save()
    g.font = pal.weight + ' ' + size + 'px ' + pal.font
    g.textAlign = 'center'; g.textBaseline = 'middle'
    g.shadowColor = 'rgba(' + pal.scrim + ',0.9)'
    g.shadowBlur = Math.max(10, size * 0.3); g.shadowOffsetY = Math.max(2, size * 0.05)
    g.lineWidth = Math.max(3, size * 0.08); g.strokeStyle = 'rgba(' + pal.scrim + ',0.55)'; g.fillStyle = style.color ?? CAPTION_INK
    if (window.textPaint.custom(style)) {
      window.textPaint.drawBlock(g, style, frame, total, {
        lines, size, spacing, x: W / 2, y: top + size / 2, maxWidth: maxW, stroke: g.lineWidth,
      })
      g.restore()
      return
    }
    lines.forEach((line, i) => g.strokeText(line, W / 2, top + size / 2 + i * spacing, maxW))
    lines.forEach((line, i) => g.fillText(line, W / 2, top + size / 2 + i * spacing, maxW))
    const barW = 72, barY = 659
    g.shadowColor = 'rgba(' + pal.scrim + ',0.7)'; g.shadowBlur = 8; g.shadowOffsetY = 1
    g.fillStyle = pal.accent
    g.beginPath()
    if (typeof g.roundRect === 'function') g.roundRect(W / 2 - barW / 2, barY, barW, 4, 2)
    else g.rect(W / 2 - barW / 2, barY, barW, 4)
    g.fill()
    g.restore()
  }

  function drawImageCover(g, img, zoom) {
    const iw = img.videoWidth || img.displayWidth || img.naturalWidth || img.width || W
    const ih = img.videoHeight || img.displayHeight || img.naturalHeight || img.height || H
    const scale = Math.max(W / iw, H / ih) * zoom
    const dw = iw * scale, dh = ih * scale
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high'
    g.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh)
  }

  window.drawMediaImage = function drawMediaImage(canvas, t, scene, image, progress, styles = {}, frame, total) {
    const g = prepareCanvas(canvas)
    if (!g) return
    try {
      const s = scene || {}, pal = getPalette(s, styles.caption?.font)
      const p = clamp(Number.isFinite(progress) ? progress : 0, 0, 1)
      const background = () => drawImageCover(g, image, s.animation ? 1 : 1.01 + 0.05 * p)
      const motion = window.paintMotion?.(g, image, background)
      if (!motion) background()
      // 独立换装和动作镜头需要看清脚底与踏板，标题和字幕都隐藏时沿用实时场景的无底色画面。
      const clean = (s.animation?.live || motion?.character) && styles.title?.hidden && styles.caption?.hidden
      if (!clean) drawAtmosphere(g, pal)
      drawTitle(g, s, pal, styles.title, frame, total)
      drawCaption(g, s, pal, styles.caption, frame, total)
      window.textPaint.drawLayers(g, styles.layers, frame, total)
    } finally { g.restore() }
  }
  window.drawMediaImage.textColor = (style, field) => field === 'caption' ? CAPTION_INK : palettes[style].ink

  window.drawMediaStatus = function drawMediaStatus(canvas, kind, scene, detail) {
    const g = prepareCanvas(canvas)
    if (!g) return
    try {
      const pal = getPalette(scene || {}), isError = kind === 'error'
      const bg = g.createLinearGradient(0, 0, W, H)
      bg.addColorStop(0, pal.base); bg.addColorStop(1, '#07090e')
      g.fillStyle = bg; g.fillRect(0, 0, W, H)
      const glow = g.createRadialGradient(W / 2, H * 0.44, 0, W / 2, H * 0.44, 540)
      glow.addColorStop(0, hexA(pal.accent, 0.16)); glow.addColorStop(1, hexA(pal.accent, 0))
      g.fillStyle = glow; g.fillRect(0, 0, W, H)
      const stroke = isError ? '#ffb4a8' : pal.accent
      g.save()
      g.lineWidth = 4; g.strokeStyle = stroke
      g.beginPath(); g.arc(W / 2, 288, 26, 0, Math.PI * 2); g.stroke()
      if (isError) {
        g.beginPath(); g.moveTo(W / 2, 276); g.lineTo(W / 2, 291); g.stroke()
        g.beginPath(); g.arc(W / 2, 300, 2.4, 0, Math.PI * 2); g.fillStyle = stroke; g.fill()
      } else {
        g.strokeStyle = '#ffffff'; g.lineWidth = 5
        g.beginPath(); g.arc(W / 2, 288, 26, -Math.PI / 2, -Math.PI / 6); g.stroke()
      }
      g.textAlign = 'center'; g.textBaseline = 'middle'
      g.fillStyle = '#ffffff'; g.font = '700 40px ' + sans
      g.fillText(isError ? '画面加载失败' : '画面加载中…', W / 2, 358)
      g.fillStyle = isError ? 'rgba(255,224,218,.88)' : 'rgba(255,255,255,.76)'
      g.font = '500 20px ' + sans
      g.fillText(isError ? (detail || '请点击画面重试，或检查媒体文件是否存在') : '正在读取素材，请稍候', W / 2, 406, W - 180)
      g.restore()
    } finally { g.restore() }
  }

  function redrawLatestFor(canvas, id) {
    const st = canvasStates.get(canvas)
    if (!st || !st.latest || st.latest.imageId !== id || !st.latest.snapshot) return
    const snap = st.latest.snapshot
    try { window.drawMediaShot(canvas, snap.active, snap.image, snap.local, snap.total, snap.shot) }
    catch (err) { console.error('补画画面失败：', err) }
  }
  function watchEntry(canvas, id, entry) {
    const st = canvasState(canvas)
    if (!entry || !entry.promise || st.watching === entry) return
    st.watching = entry
    entry.promise.then(
      () => redrawLatestFor(canvas, id),
      (err) => { console.error('画面加载失败：', err); redrawLatestFor(canvas, id) },
    )
  }
  function bindRetry(canvas) {
    if (typeof canvas.addEventListener !== 'function') return
    const st = canvasState(canvas)
    if (st.retryBound) return
    st.retryBound = true
    canvas.addEventListener('click', () => {
      const cur = canvasStates.get(canvas)
      if (!cur || !cur.latest || !cur.latest.imageId) return
      const id = cur.latest.imageId, entry = cache.get(id)
      if (!entry || entry.status !== 'error') return
      let task
      try { task = ensure(id, defaultSrc(id), true) } catch (err) { console.error('重试加载画面失败：', err); return }
      watchEntry(canvas, id, cache.get(id))
      task.catch(() => {})
      redrawLatestFor(canvas, id)
    })
  }

  window.readLiveFrame = async function readLiveFrame(source, live, frame, pass, signal) {
    if (window.readExportLive) return decodeSource(await window.readExportLive(source, live, frame), source)
    const result = await fetch('/models/live', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, live, frame, pass }), signal,
    })
    if (!result.ok) throw new Error('Godot 场景无法绘制，请检查本机渲染服务或切回原片')
    const url = URL.createObjectURL(await result.blob())
    try { return await decodeSource(url, source) }
    finally { URL.revokeObjectURL(url) }
  }

  const livePlayers = new Map()
  window.clearLiveShot = canvas => {
    const st = canvasStates.get(canvas)
    if (!st?.live) return
    livePlayers.delete(canvas)
    st.live.controller.abort()
    st.live = null
    window.clearMotion?.(canvas)
  }

  // 每个画布只保留一张解码图和最近的待绘请求。播放时跳过积压帧，暂停时只显示准确帧。
  window.drawLiveShot = function drawLiveShot(canvas, scene, frame, playing, compose) {
    const st = canvasState(canvas)
    const { id, live } = scene.animation
    const thumbnail = !playing && canvas.width <= 480
    const pass = playing || thumbnail ? 'preview' : 'color'
    const seeking = !playing && st.live?.pending && st.live.frame !== frame
    if (st.live?.id !== id || st.live.live !== live || st.live.playing !== playing || seeking) {
      const waiting = st.live?.id !== id
      if (!st.live) window.clearMotion?.(canvas)
      window.clearMediaShot(canvas)
      const controller = new AbortController()
      st.live = { id, live, playing, frame, controller }
      if (playing) livePlayers.set(canvas, new Promise(done => controller.signal.addEventListener('abort', done, { once: true })))
      if (waiting && !playing) window.drawMediaStatus(canvas, 'waiting', scene)
    }
    const clip = st.live
    clip.queued = { frame, compose }
    if (clip.pending) return clip.pending
    const paint = async () => {
      try {
        // 缩略图跨镜会让 Godot 反复切换场景。播放期间优先服务主画布。
        while (thumbnail && livePlayers.size && st.live === clip) await Promise.all(livePlayers.values())
        while (clip.queued && st.live === clip) {
          const request = clip.queued
          clip.queued = null
          if (!clip.image || clip.frame !== request.frame) {
            clip.frame = request.frame
            clip.image = await window.readLiveFrame(id, live, request.frame, pass, clip.controller.signal)
            if (st.live !== clip) return
          }
          await request.compose(clip.image)
        }
      } catch (err) {
        if (st.live !== clip) return
        window.clearLiveShot(canvas)
        window.drawMediaStatus(canvas, 'error', scene, err.message)
        throw err
      } finally { clip.pending = null }
    }
    clip.pending = paint()
    return clip.pending
  }

  function releaseVideo(st) {
    const clip = st.clip
    if (!clip) return
    st.clip = null
    clip.controller.abort()
    clip.video.pause()
    clip.video.removeAttribute('src')
    clip.video.load()
    if (clip.url) URL.revokeObjectURL(clip.url)
  }

  // 避开相邻两帧时间戳的舍入边界。
  const sampleTime = source => (source + 0.25) / 30

  function waitForVideo(clip, event, source) {
    const { video, controller } = clip
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => fail('视频解码超时，请检查素材后重试'), 15000)
      let poll
      let primed = false
      function finish(err, frame) {
        clearTimeout(timeout)
        if (poll !== undefined) cancelAnimationFrame(poll)
        if (event) video.removeEventListener(event, ready)
        video.removeEventListener('error', error)
        controller.signal.removeEventListener('abort', abort)
        if (err) reject(err)
        else resolve(frame)
      }
      const fail = message => finish(new Error(message))
      const retry = () => { poll = requestAnimationFrame(ready) }
      // loadeddata 和 seeked 可能先于解码画面。所有重试共用本次等待的截止时间。
      function ready() {
        if (video.error) return error()
        if (video.readyState < 2 || video.seeking || !video.videoWidth || !video.videoHeight) return retry()
        if (event) return finish()
        if (typeof VideoFrame !== 'function') return fail('导出视频需要支持 VideoFrame 的浏览器')
        let frame
        try { frame = new VideoFrame(video) }
        catch (err) {
          if (err?.name !== 'InvalidStateError') return fail('无法读取视频解码帧')
          // Chrome 有时只载入首帧元数据。离线首帧重新定位一次，触发实际解码。
          if (!primed && source === 0 && video.currentTime === 0) {
            primed = true
            video.currentTime = sampleTime(0)
          }
          return retry()
        }
        if (Math.round(frame.timestamp * 30 / 1e6) === source) return finish(null, frame)
        frame.close()
        retry()
      }
      const error = () => fail('视频缺失或无法解码，请检查 MP4 素材和浏览器的 H.264 支持')
      const abort = () => fail('视频读取已取消')
      if (video.error) return error()
      if (controller.signal.aborted) return abort()
      video.addEventListener('error', error)
      controller.signal.addEventListener('abort', abort)
      if (event) video.addEventListener(event, ready, { once: true })
      else ready()
    })
  }

  async function drawRequestedVideo(canvas, st, clip) {
    const { video } = clip
    if (video.readyState < 2) await waitForVideo(clip, 'loadeddata')
    // 每个画布只允许一次定位。快速拖动时合并等待中的请求。
    while (st.clip === clip && clip.request) {
      const request = clip.request
      const { scene, source, rate } = request
      clip.request = null
      if (Math.round(video.duration * 30) !== scene.animation.frames) {
        throw new Error('源视频时长与工程记录不符，请重新添加素材')
      }
      const continuous = rate >= 0.0625 && rate <= 16
      if (!continuous && !video.paused) video.pause()
      const target = sampleTime(source)
      const drift = Math.abs(video.currentTime - target)
      if (continuous ? drift > Math.max(0.15, 0.15 * rate) : clip.frame !== source) {
        video.currentTime = target
        await waitForVideo(clip, 'seeked')
        if (st.clip !== clip) return
        clip.frame = source
      }
      if (continuous) {
        clip.frame = -1
        if (video.playbackRate !== rate) video.playbackRate = rate
        if (video.paused && !video.ended) await video.play()
        if (st.clip !== clip) return
      }
      if (!clip.request || clip.request.scene === scene) {
        const latest = clip.request ?? request
        const frame = clip.url && !continuous ? await waitForVideo(clip, null, source) : null
        try {
          if (st.clip !== clip) return
          if (latest.raw) canvas.getContext('2d').drawImage(frame ?? video, 0, 0, canvas.width, canvas.height)
          else window.drawMediaImage(canvas, source / 30, scene, frame ?? video, 0, latest.styles, latest.frame, latest.total)
        } finally { frame?.close() }
      }
    }
  }

  window.drawVideoShot = function drawVideoShot(canvas, scene, source, videoFile, rate, styles, frame, total, raw = false) {
    const st = canvasState(canvas)
    const id = scene.animation.id
    if (!st.clip || st.clip.id !== id) {
      window.clearMediaShot(canvas)
      const video = document.createElement('video')
      video.muted = true
      video.playsInline = true
      video.preload = 'auto'
      const url = videoFile && URL.createObjectURL(videoFile)
      video.src = url || '/media/' + encodeURIComponent(id) + '.mp4'
      st.clip = { id, video, url, frame: 0, controller: new AbortController() }
      window.drawMediaStatus(canvas, 'waiting', scene)
    }
    const clip = st.clip
    clip.request = { scene, source, rate, styles, frame, total, raw }
    if (clip.pending) return clip.pending
    const pending = Promise.resolve().then(() => drawRequestedVideo(canvas, st, clip))
    clip.pending = pending
    pending.then(
      () => { clip.pending = null },
      err => {
        if (st.clip !== clip) return
        window.drawMediaStatus(canvas, 'error', scene, err.message)
        releaseVideo(st)
      },
    )
    return pending
  }

  window.drawMediaShot = function drawMediaShot(canvas, active, image, local, total, shot) {
    const id = image && typeof image.id === 'string' ? image.id : ''
    const st = canvasState(canvas)
    releaseVideo(st)
    const span = Math.max(1, Math.trunc(Number(total) || 1))
    const localSafe = clamp(Number.isFinite(local) ? local : 0, 0, span - 1)
    const progress = span > 1 ? localSafe / (span - 1) : 0
    st.latest = { imageId: id, snapshot: { active, image, local: localSafe, total: span, shot } }
    if (!id) { window.drawMediaStatus(canvas, 'error', active, '图片标识无效，请重新生成 AI 画面后重试'); return }
    const ready = getReady(id)
    if (ready) { window.drawMediaImage(canvas, localSafe / 30, active, ready.img, progress, shot?.text, localSafe, span); return }
    let entry = cache.get(id)
    if (!entry) {
      try { ensure(id, defaultSrc(id), false) } catch (err) { console.error('触发画面加载失败：', err) }
      entry = cache.get(id) || null
    }
    if (!entry || entry.status === 'loading') {
      if (entry) watchEntry(canvas, id, entry)
      window.drawMediaStatus(canvas, 'waiting', active)
      return
    }
    if (entry.status === 'error') {
      bindRetry(canvas)
      window.drawMediaStatus(canvas, 'error', active, entry.error)
      return
    }
    window.drawMediaStatus(canvas, 'waiting', active)
  }

  window.clearMediaShot = function clearMediaShot(canvas) {
    const st = canvasState(canvas)
    window.clearLiveShot(canvas)
    releaseVideo(st)
    st.latest = { imageId: null, snapshot: null }
    st.watching = null
  }
})()
