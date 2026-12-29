(() => {
  const W = 1280, H = 720, margin = 8
  const families = {
    sans: '"Noto Sans CJK SC","Noto Sans SC","PingFang SC","Microsoft YaHei",sans-serif',
    serif: '"Noto Serif CJK SC","Noto Serif SC","Songti SC",serif',
    kai: '"AR PL UKai CN","Kaiti SC","KaiTi",cursive',
    hei: '"WenQuanYi Micro Hei","Microsoft YaHei","PingFang SC",sans-serif',
  }
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
  const glyphs = text => Array.from(segmenter.segment(text), part => part.segment)
  const cache = new Map()
  let measure

  function resolveFont(name, font = families.sans, weight = 700) {
    // 这两种字体只有常规字重。预览禁用了合成粗体，离屏 PNG 和视频也要避免合成。
    return { font: families[name] ?? font, weight: name === 'kai' || name === 'hei' ? 400 : weight }
  }

  function wrap(text, maxWidth) {
    const lines = []
    for (const paragraph of text.split(/\r\n?|\n/)) {
      let line = ''
      for (const { segment } of segmenter.segment(paragraph)) {
        if (line && measure.measureText(line + segment).width > maxWidth) {
          lines.push(line)
          line = ''
        }
        line += segment
      }
      lines.push(line)
    }
    return lines
  }

  function measureLayer(text, face, size, style) {
    measure ??= document.createElement('canvas').getContext('2d')
    const font = face.weight + ' ' + size + 'px ' + face.font
    measure.font = font
    measure.textAlign = 'center'
    measure.textBaseline = 'alphabetic'
    const stroke = style.strokeWidth ?? Math.max(2, size * 0.085)
    const pad = Math.ceil(stroke / 2) + 3 + (style.background ? Math.ceil(size * .24) : 0)
    const lines = wrap(text, W - 2 * (margin + pad))
    const spacing = size * 1.28
    // 沿用 OpenCut 的固定行高和基线度量回退。即使只输入标点也能点中整行。
    let halfWidth = 0
    let top = -size * 0.8 - (spacing - size) / 2
    let bottom = top + lines.length * spacing
    lines.forEach((line, i) => {
      const m = measure.measureText(line)
      halfWidth = Math.max(halfWidth, m.width / 2, m.actualBoundingBoxLeft ?? 0, m.actualBoundingBoxRight ?? 0)
      top = Math.min(top, i * spacing - (m.actualBoundingBoxAscent ?? size * 0.8))
      bottom = Math.max(bottom, i * spacing + (m.actualBoundingBoxDescent ?? size * 0.2))
    })
    return {
      font, size, lines, spacing, stroke, dy: pad - top,
      width: (halfWidth + pad) * 2, height: bottom - top + 2 * pad,
    }
  }

  function layout({ text, style = {} }) {
    const face = resolveFont(style.font), size = style.size ?? 48
    // 移动、改色和逐帧播放都复用同一份断行与字形边界。
    const key = [face.font, size, style.strokeWidth, !!style.background, text].join('|')
    if (cache.has(key)) return cache.get(key)
    let low = 1, high = size, attempt = size, best
    while (low <= high) {
      const box = measureLayer(text, face, attempt, style)
      if (box.height <= H - 2 * margin && box.width <= W - 2 * margin) {
        best = box
        low = attempt + 1
      } else high = attempt - 1
      attempt = Math.floor((low + high) / 2)
    }
    if (cache.size >= 64) cache.delete(cache.keys().next().value)
    cache.set(key, best)
    return best
  }

  function place(layer) {
    const box = layout(layer)
    const left = Math.max(margin, Math.min(layer.x * W / 100 - box.width / 2, W - margin - box.width))
    const top = Math.max(margin, Math.min(layer.y * H / 100 - box.height / 2, H - margin - box.height))
    return { ...box, left, top }
  }

  window.textLayerBounds = function textLayerBounds(layer) {
    const { left, top, width, height } = place(layer)
    return { left: left * 100 / W, top: top * 100 / H, width: width * 100 / W, height: height * 100 / H }
  }

  function visible(style, frame = 0) {
    return !style?.hidden && frame >= (style?.start ?? 0) && frame < (style?.end ?? Infinity)
  }

  function custom(style) {
    return style && (style.strokeWidth != null || style.stroke || style.background || style.shadow || style.enter || style.exit)
  }

  // 进出场共用镜头局部帧。时间不足时按比例压缩，至少留一帧完整文字。
  function phase(style, frame, total) {
    const start = style.start ?? 0, end = Math.min(style.end ?? total, total)
    const enter = style.enter && style.enter !== 'none' ? style.enterFrames ?? 15 : 0
    const exit = style.exit && style.exit !== 'none' ? style.exitFrames ?? 15 : 0
    const fit = Math.min(1, (end - start) / (enter + exit))
    const before = Math.floor(enter * fit), after = Math.floor(exit * fit)
    if (frame - start < before) return { kind: style.enter, progress: (frame - start + 1) / before, direction: 1 }
    if (end - frame <= after) return { kind: style.exit, progress: (end - frame) / after, direction: -1 }
    return { progress: 1 }
  }

  // 先按完整内容排版，再揭示字形。居中字幕逐字出现时保持左缘与断行不变。
  function drawBlock(g, style = {}, frame = 0, total = 1800, { lines, size, x, y, spacing = 0, maxWidth = W, stroke = 0 }) {
    if (!lines.length || !visible(style, frame)) return
    const { kind, progress, direction } = phase(style, frame, total)
    const widths = lines.map(line => Math.min(maxWidth, g.measureText(line).width))
    const width = Math.max(...widths), height = size + (lines.length - 1) * spacing
    const centered = g.textAlign === 'center'
    const cx = centered ? x : x + width / 2
    const cy = y + (height - size) / 2 - (g.textBaseline === 'alphabetic' ? size * .3 : 0)
    const pad = size * .24, edge = style.strokeWidth ?? (style.stroke ? 4 : stroke)
    const typing = kind === 'typewriter' && progress < 1
    const parts = typing ? lines.map(glyphs) : null
    let remaining = typing ? Math.ceil(parts.reduce((n, row) => n + row.length, 0) * progress) : 0
    g.save()
    if (progress < 1) {
      const delta = (1 - progress) ** 3
      if (kind === 'wipe') {
        const inset = pad + edge + 6
        g.beginPath()
        g.rect(cx - width / 2 - inset, 0, (width + inset * 2) * progress, H)
        g.clip()
      } else if (!typing) {
        g.globalAlpha *= progress
        if (kind === 'rise') g.translate(0, direction * delta * size)
        if (kind === 'slide') g.translate(-direction * delta * size * 2, 0)
        if (kind === 'pop' || kind === 'zoom') {
          const scale = kind === 'pop' ? 1 - .65 * delta + .18 * Math.sin(Math.PI * progress) : 1 + .32 * delta
          g.translate(cx, cy)
          g.scale(scale, scale)
          g.translate(-cx, -cy)
        }
      }
    }
    if (style.background) {
      g.save()
      g.shadowColor = 'transparent'
      g.fillStyle = style.background
      g.beginPath()
      g.roundRect(cx - width / 2 - pad, cy - height / 2 - pad / 2, width + 2 * pad, height + pad, pad / 2)
      g.fill()
      g.restore()
    }
    if (style.strokeWidth != null || style.shadow) {
      g.shadowColor = style.shadow ?? 'transparent'
      g.shadowBlur = size * .09
      g.shadowOffsetX = size * .045
      g.shadowOffsetY = size * .07
    }
    if (edge) {
      g.lineWidth = edge
      if (style.stroke || !stroke) g.strokeStyle = style.stroke ?? '#10131a'
    }
    if (typing) g.textAlign = 'left'
    lines.forEach((line, i) => {
      if (typing) {
        if (remaining <= 0) return
        line = parts[i].slice(0, remaining).join('')
        remaining -= parts[i].length
      }
      const left = typing && centered ? x - widths[i] / 2 : x
      const baseline = y + spacing * i
      if (edge) g.strokeText(line, left, baseline, maxWidth)
      g.fillText(line, left, baseline, maxWidth)
    })
    g.restore()
  }

  function drawLayers(g, layers, frame, total) {
    if (!layers?.length) return
    g.save()
    g.textAlign = 'center'
    g.textBaseline = 'alphabetic'
    g.lineJoin = 'round'
    g.strokeStyle = 'rgba(0,0,0,0.72)'
    for (const layer of layers) {
      const box = place(layer)
      g.font = box.font
      g.fillStyle = layer.style?.color ?? '#ffffff'
      drawBlock(g, layer.style, frame, total, { ...box, x: box.left + box.width / 2, y: box.top + box.dy })
    }
    g.restore()
  }

  window.textPaint = { resolveFont, drawLayers, visible, custom, drawBlock, glyphs }
})()
