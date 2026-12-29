(() => {
  const sans='"Noto Sans SC","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif'
  const serif='"Noto Serif SC","Songti SC","Noto Serif CJK SC",serif'
  const palettes = {
    paper: {ink:'#312721',accent:'#d7512d',font:serif,weight:850},
    night: {ink:'#edf8ff',accent:'#85dcff',font:sans,weight:780},
    mint: {ink:'#073f3a',accent:'#118675',font:sans,weight:780}
  }
  function rng(seed) {
    return () => ((seed = Math.imul(1664525,seed)+1013904223|0)>>>0)/4294967296
  }
  let grain
  function getGrain() {
    if (grain) return grain
    grain=document.createElement('canvas')
    grain.width=grain.height=256
    const g=grain.getContext('2d'), tex=g.createImageData(256,256), rand=rng(33)
    for(let i=0;i<tex.data.length;i+=4) {
      tex.data[i]=tex.data[i+1]=tex.data[i+2]=rand()*255
      tex.data[i+3]=255
    }
    g.putImageData(tex,0,0)
    return grain
  }
  const forbidden=/^[，、。！？；：,.!?;:”’»」】）》…—]/u
  const pause=/[，、。！？；：,.!?;:“”]$/u
  const opening=/[「《（“‘【]$/u
  function typeset(g,copy,family,weight,width,requested) {
    const glyphs=window.textPaint.glyphs(copy)
    if (!glyphs.length) return {lines:[],size:105}
    g.font=weight+' 100px '+family
    const widths=[0]
    for (const c of glyphs) widths.push(widths.at(-1)+g.measureText(c).width)
    const total=widths.at(-1)
    const count=requested
      ? Math.min(3,glyphs.length,Math.max(1,Math.ceil(total*requested/(100*width))))
      : total<920?1:total<2200?2:3
    let best=Infinity, bestBreaks=[]
    function fit(breaks) {
      let start=0, peak=0, penalty=0
      for(const end of breaks){
        const line=widths[end]-widths[start]
        peak=Math.max(peak,line)
        penalty+=Math.abs(line-total/count)*.36
        if(end!==glyphs.length) {
          if(forbidden.test(glyphs[end])||opening.test(glyphs[end-1])) penalty+=560
          if(/[a-zA-Z0-9]/.test(glyphs[end-1])&&/[a-zA-Z0-9]/.test(glyphs[end])) penalty+=340
          if(pause.test(glyphs[end-1])) penalty-=180
        }
        start=end
      }
      if(peak+penalty<best) {
        best=peak+penalty
        bestBreaks=breaks
      }
    }
    if(count===1) fit([glyphs.length])
    else for(let i=1;i<glyphs.length;i++) {
      if(count===2) fit([i,glyphs.length])
      else for(let j=i+1;j<glyphs.length;j++) fit([i,j,glyphs.length])
    }
    const lines=bestBreaks.map((b,i)=>glyphs.slice(bestBreaks[i-1]||0,b).join('').trim())
    const longest=Math.max(1,...lines.map(l=>g.measureText(l).width))
    const cap=requested ? Math.min(requested,340/(1+1.34*(count-1))) : [0,135,107,83][count]
    return {lines,size:Math.min(cap,width*100/longest)}
  }

  window.drawType = function drawType(canvas,t,scene={},styles={},frame,total) {
    const g=canvas.getContext('2d')
    const look=Object.hasOwn(palettes,scene.style)?scene.style:'paper'
    const {ink}=palettes[look]
    const {resolveFont,drawLayers,drawBlock,visible,custom}=window.textPaint
    const {font,weight}=resolveFont(styles.caption?.font,palettes[look].font,palettes[look].weight)
    const accent=scene.accent || palettes[look].accent
    const local=Math.max(0,t)
    const title=String(scene.title??'').replace(/[\r\n]+/g,' ')
    const text=String(scene.caption??'').replace(/[\r\n]+/g,' ')
    function fade(alpha,fn) {
      g.save(); g.globalAlpha*=alpha; fn(); g.restore()
    }
    const ease=x=>1-Math.pow(1-Math.min(1,Math.max(x,0)),3)
    const solid=(x,y,w,h,fill)=>{g.fillStyle=fill;g.fillRect(x,y,w,h)}
    const gradient=(brush,stops)=>{
      for(const [offset,color] of stops)brush.addColorStop(offset,color)
      return brush
    }
    const wash=(x1,y1,x2,y2,...stops)=>gradient(g.createLinearGradient(x1,y1,x2,y2),stops)
    const light=(x,y,r,...stops)=>gradient(g.createRadialGradient(x,y,0,x,y,r),stops)
    function circle(x,y,r,fill) {
      g.beginPath();g.arc(x,y,r,0,Math.PI*2);g.fillStyle=fill;g.fill()
    }
    function shape(d,fill,col=null,thick=1) {
      const p=new Path2D(d)
      if(fill){g.fillStyle=fill;g.fill(p)}
      if(col){g.lineWidth=thick;g.strokeStyle=col;g.stroke(p)}
    }
    function ring(x,y,rx,ry,angle,col,thick=1) {
      g.beginPath();g.ellipse(x,y,rx,ry,angle,0,2*Math.PI)
      g.lineWidth=thick;g.strokeStyle=col;g.stroke()
    }
    function foldedBird(x,y,size,rot,base,edge,wing) {
      g.save();g.translate(x,y);g.rotate(rot);g.scale(size,size)
      shape('M-86 -53L-22 -26L-34 -10L29 -7L117 -105L71 -9L142 0L38 17L11 45L-39 3Z',base)
      shape('M-30 -9L-67 -117L22 -2L-2 29Z',wing)
      shape('M18 -1L117 -105L56 4L15 34Z',edge)
      shape('M-48 -5L17 11L38 17L11 45L-9 26Z',wing)
      shape('M-86 -53L-42 -51L-23 -27L-36 -26Z',edge)
      shape('M-67 -117L-14 -7L14 15L-3 25Z',edge)
      shape('M14 13L117 -105L33 9Z',base)
      shape('M19 11L141 0L39 18L11 45Z',edge)
      g.restore()
    }
    function editorial(){
      solid(0,0,1280,720,wash(0,0,1190,670,[0,'#f5ecd5'],[.52,'#fff7e3'],[1,'#ffdfa7']))
      const dx=13*Math.sin(.5*t)
      const dy=-5*t
      const sx=1160+dx,sy=359+dy
      circle(sx,sy,285,wash(sx,sy-284,sx-8,sy+246,[0,'#ffb665'],[.52,'#f28047'],[1,'#e84828']))
      fade(.37,()=>{
        ring(sx,sy,307,307,0,accent,1.6)
        ring(sx,sy,316,316,0,accent,1)
      })
      g.save();g.beginPath();g.arc(sx,sy,285,0,Math.PI*2);g.clip()
      for(let j=0;j<20;j++) {
        const y=sy+55+j*12
        solid(800,y,560,.5+j*.33,'#ffefcd')
      }
      g.restore()
      g.save();g.translate(dx*1.5,0)
      shape('M-80 637Q330 659 684 615T1310 508V740H-80Z','#fcc270')
      shape('M-80 642Q394 670 722 632T1350 535V740H-80Z','#ed8750')
      shape('M-80 710Q514 655 758 683Q1064 689 1380 571V740H-80Z','#9f3d2e')
      shape('M-80 720Q415 671 668 714Q983 764 1410 638V740H-80Z','#3b3030')
      g.restore()
      fade(.8,()=>{
        for(let j=0;j<4;j++)shape('M-20 '+(620+j*5)+' Q340 '+(670+j*6)+' 684 '+(601+j*7)+' T1340 '+(493+j*8),null,'#aa4927',.9)
      })
      foldedBird(1123-6*t,307+12*Math.sin(1.45*t),1.04,-.21+.05*Math.sin(t),'#fff9ed','#efb97c','#fff0bf')
      foldedBird(1031-7*t,416+9*Math.sin(1.45*t+.6),.45,-.02+.06*Math.sin(t+1),'#63312b','#341e21','#934235')
      foldedBird(1218-6*t,126+8*Math.sin(1.45*t+.9),.39,-.4,'#fff6d1','#c57646','#fffdfa')
    }
    function cosmos(){
      solid(0,0,1280,720,wash(0,0,1220,720,[0,'#04091b'],[.6,'#0d2144'],[1,'#153760']))
      fade(.7,()=>solid(0,0,1280,720,light(960,257,765,[0,'#315580'],[.45,'#162754'],[1,'#03051700'])))
      const rand=rng(903)
      for(let j=0;j<405;j++){
        const x=rand()*1340-4*t, y=rand()*720
        const size=rand()**5*1.45+.46
        fade(.3+.58*Math.pow(Math.cos(rand()*26+t*.8),2),()=>circle(x,y,size,'#d3edff'))
      }
      const cx=1488+9*Math.sin(.42*t),cy=945-4*t,R=734
      fade(.5,()=>circle(cx,cy,R+199,light(cx,cy,R+199,[0,'#03162e'],[.782,'#58dfff'],[.82,'#278aff'],[.93,'#664ee438'],[1,'#7274ff00'])))
      circle(cx,cy,R+4,'#bdefff')
      circle(cx,cy,R,light(cx,cy,R,[0,'#05091b'],[.766,'#03071a'],[.92,'#0e2747'],[.989,'#2b6dad'],[1,'#81f2ff']))
      g.save();g.beginPath();g.arc(cx,cy,R,0,Math.PI*2);g.clip()
      g.translate(cx,cy)
      g.rotate(-.41+.012*t)
      for(let i=0;i<80;i++){
        const y=10-rand()*740
        const x=rand()*1468-734
        fade(.08*rand(),()=>shape('M'+x+' '+y+'q170 -34 353 -60 l-340 40Z','#82caff'))
      }
      g.restore()
      const x=1018+17*t, span=Math.min(Math.abs(cx-x),R), y=cy-Math.sqrt(R*R-span*span)
      g.save();g.globalCompositeOperation='lighter'
      circle(x,y,148,light(x,y,148,[0,'#e1ffff'],[.08,'#6bb6fe'],[.35,'#2e6cfa6e'],[1,'#224ad900']))
      g.translate(x,y);g.scale(1,.042)
      circle(0,0,324,light(0,0,324,[0,'#fcfeff'],[.06,'#96e6ff'],[1,'#5f8dff00']))
      g.restore()
      const mx=1080-4*t, my=124+4*Math.cos(t*.6)
      ring(mx,my,185,24,-.32,'#b2daff99',1.4)
      circle(mx,my,46,light(mx-27,my-37,91,[0,'#cafaff'],[.16,'#76c5ed'],[.48,'#295897'],[.84,'#071633']))
      shape('M'+(mx-176)+' '+(my+58)+' q45 25 352 -116',null,'#bfe5ffab',2)
      circle(mx-129,my+56,3,accent)
      solid(0,0,1000,720,wash(480,0,1000,0,[0,'#07102200'],[.74,'#0710225c'],[1,'#07102200']))
    }
    function leaf(x,y,length,rotation,col){
      g.save();g.translate(x,y);g.rotate(rotation);g.scale(length/100,length/100)
      shape('M0 0C4 -48 44 -91 112 -74Q89 2 0 0Z',col)
      shape('M0 0Q49 -54 112 -74Q89 2 0 0Z','#52967852')
      shape('M1 0Q45 -49 101 -68',null,'#eafbec',1.4)
      for(let i=1;i<6;i++) {
        const x=14*i, y=-x+x*x*.0032
        shape('M'+x+' '+y+'q5 -13 5 -21 M'+x+' '+y+'q19 -3 24 -1',null,'#fafff280',1)
      }
      g.restore()
    }
    function forest(){
      solid(0,0,1280,720,wash(50,34,900,720,[0,'#eff9df'],[.64,'#d6efdf'],[1,'#85cfba']))
      const dx=9*Math.sin(t*.61)
      circle(1091+dx,241-3*t,123,'#fff2b0')
      for(let i=0;i<3;i++) {
        fade(.66-i*.14,()=>ring(1091+dx,241-3*t,144+i*22,144+i*22,0,'#fffbe7',1.7))
      }
      const ridges=[
        ['#96d3bb','M-40 608 Q324 547 690 549 C1001 549 1077 211 1350 199V760H-40Z'],
        ['#5ab19c','M-40 661 C297 483 575 662 807 574 S1050 316 1360 366V760H-40Z'],
        ['#218876','M-40 678 C262 533 421 623 641 663 Q868 705 1360 381V760H-40Z'],
        ['#075b55','M-40 740 C160 563 520 694 775 709 Q959 723 1380 511V760H-40Z']
      ]
      ridges.forEach(([color,d],i)=>{
        g.save();g.translate(dx*(i+1)*.65,0)
        g.shadowColor='#0c533e33';g.shadowOffsetY=-9;g.shadowBlur=22
        shape(d,color,'#f0ffdd99',2)
        g.restore()
      })
      leaf(1255,18,172,2.96+.04*Math.sin(t),'#2e9077')
      leaf(1278,41,165,2.2+.035*Math.cos(t),'#69b895')
      leaf(105,730,138,-.95+.04*Math.cos(t),'#3b9675')
      leaf(148,756,148,-.29+.04*Math.sin(t),'#82cbaa')
      leaf(87,728,144,-1.55+.03*Math.sin(t),'#07584d')
      foldedBird(1100-5*t,305+4*Math.sin(t),.63,-.29,'#faffeb','#7eb49d','#f3ffe0')
      foldedBird(1199-7*t,262+6*Math.sin(t),.28,-.22,'#faffeb','#7eb49d','#f3ffe0')
    }
    g.save()
    g.setTransform(canvas.width/1280,0,0,canvas.height/720,0,0)
    g.lineJoin='round';g.lineCap='round';g.globalAlpha=1
    if(look==='night') cosmos()
    else if(look==='mint') forest()
    else editorial()
    if(scene.accent) fade(.19,()=>{
      g.globalCompositeOperation=look==='night'?'screen':'multiply'
      solid(0,0,1280,720,accent)
    })
    fade(look==='night'?.06:.12,()=>{
      g.globalCompositeOperation='soft-light'
      solid(0,0,1280,720,g.createPattern(getGrain(),'repeat'))
    })
    window.paintMotion?.(g)
    const at=88
    if(title && visible(styles.title,frame)) {
      if(!custom(styles.title)) solid(at,81,8,38,accent)
      const room=1280-at-24-64
      const face=resolveFont(styles.title?.font,sans,650)
      let titleSize=styles.title?.size ?? 37
      g.font=face.weight+' '+titleSize+'px '+face.font
      const tw=g.measureText(title).width
      if(tw>room) titleSize=Math.max(styles.title?.size ? 1 : 20,Math.floor(titleSize*room/tw))
      g.font=face.weight+' '+titleSize+'px '+face.font
      g.textBaseline='middle';g.textAlign='left';g.fillStyle=styles.title?.color ?? ink
      drawBlock(g,styles.title,frame,total,{lines:[title],size:titleSize,x:at+24,y:97,maxWidth:room})
    }
    const width=look==='mint'?818:758
    const {lines,size}=typeset(g,visible(styles.caption,frame)?text:'',font,weight,width,styles.caption?.size)
    const spacing=size*1.34,first=361-spacing*(lines.length-1)/2
    g.font=weight+' '+size+'px '+font
    g.textAlign='left';g.textBaseline='middle';g.fillStyle=styles.caption?.color ?? ink
    if(custom(styles.caption)) {
      drawBlock(g,styles.caption,frame,total,{lines,size,x:at,y:first,spacing,maxWidth:width})
    } else if(lines.length) {
      lines.forEach((line,i)=>{
        const p=local<=0?1:ease((local-.075*i)/.44)
        fade(.6+.4*p,()=>{
          if(look==='night'){g.shadowColor='#061428';g.shadowBlur=17}
          g.fillText(line,at,first+i*spacing+(1-p)*20,width)
        })
      })
      const y=Math.min(styles.caption?.size ? 590 : 533,first+spacing*(lines.length-1)+size*.87)
      solid(at,y,66+92*ease(local/.66),6,accent)
    }
    drawLayers(g,styles.layers,frame,total)
    g.restore()
  }
  window.drawType.textColor = style => palettes[style].ink
})();
