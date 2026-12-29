(() => {
  const schemes = {
    paper: {bg:'#fff9e9', ink:'#182d49', muted:'#516177', blue:'#285be0', red:'#e64b29', green:'#087b63', grid:'#dac8aa', sun:'#ffd150'},
    mint:  {bg:'#e1f7ec', ink:'#103c40', muted:'#3e7167', blue:'#078775', red:'#d54821', green:'#00785b', grid:'#a8d8c3', sun:'#ffcf5b'},
    night: {bg:'#111e3b', ink:'#f3f8ff', muted:'#c1ceed', blue:'#6294ff', red:'#ff875e', green:'#55e4c2', grid:'#41567b', sun:'#75e8d9'}
  }
  const fallback = [
    ['五天需要多少纸？','每天印 45 张，五天需要 225 张。'],
    ['200 张，够用吗？','装满 200 张，还差 25 张。'],
    ['换成 250 张呢？','换成 250 张，还剩 25 张。']
  ]
  const clamp = (n,min=0,max=1) => Math.max(min,Math.min(max,n))
  const ease = v => v*v*(3-2*v)
  const face = '"Noto Sans SC","PingFang SC","Microsoft YaHei","Noto Sans CJK SC",sans-serif'
  const choices = {
    paper: ['#8fb4ff','#5688ff','#d8e7ff'],
    mint: ['#9ce4ca','#3bb59b','#c6f5e3'],
    night: ['#456ec2','#294578','#658adb']
  }
  function darkText(color) {
    const rgb = /^#([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(color)
    if (!rgb) return false
    const [r,g,b] = rgb.slice(1).map(v => parseInt(v,16)/255)
    return (.2126*r**2.2 + .7152*g**2.2 + .0722*b**2.2)>.30
  }

  window.drawPaper = function drawPaper(canvas,t,scene={},styles={},frame,total) {
    const ctx = canvas.getContext('2d')
    const style = Object.hasOwn(schemes,scene.style) ? scene.style : 'paper'
    const night = style==='night', mint = style==='mint'
    const {bg, ink, muted, red, green, grid, sun} = schemes[style]
    const main = scene.accent || schemes[style].blue
    const [light,middle,pale] = choices[style]
    const printInk = '#182944'
    const chapter = t<4.3?0:t<6.2?1:2
    const title = scene.title ?? fallback[chapter][0]
    const caption = scene.caption ?? fallback[chapter][1]
    const phase = (a,b) => ease(clamp((t-a)/(b-a)))
    const days = [0,1,2,3,4].map(i=>phase(.28+i*.73,.82+i*.73))
    const count = days.filter(d=>d>.48).length
    const pulse = days.reduce((sum,d)=>sum+Math.sin(Math.PI*d),0)
    const hit = phase(4.30,4.68)
    const shift = phase(6.2,6.94)
    const capacity = 200+shift*50
    const deltaColor = capacity<225?red:green
    const contrast = darkText(main)?printInk:'#ffffff'
    const accentInk = darkText(main)===night ? main : ink
    const paint = (fill,line,w) => {
      if (fill) { ctx.fillStyle=fill; ctx.fill() }
      if (line) { ctx.strokeStyle=line; ctx.lineWidth=w; ctx.stroke() }
    }
    const box = (x,y,w,h,r,fill,line=null,sw=3) => {
      ctx.beginPath(); ctx.roundRect(x,y,w,h,r); paint(fill,line,sw)
    }
    const ellipse = (x,y,w,h,color,line=null,sw=3) => {
      ctx.beginPath(); ctx.ellipse(x,y,w,h,0,0,Math.PI*2); paint(color,line,sw)
    }
    const path = (str,fill,col,width=3) => {
      const p=new Path2D(str)
      if (fill) {ctx.fillStyle=fill;ctx.fill(p)}
      if (col) {ctx.strokeStyle=col;ctx.lineWidth=width;ctx.stroke(p)}
    }
    const line = (x,y,a,b,color,width=2) => {
      ctx.beginPath();ctx.moveTo(x,y);ctx.lineTo(a,b);paint(null,color,width)
    }
    const opacity = (alpha,draw) => {
      if(alpha<=0) return
      ctx.save(); ctx.globalAlpha*=alpha; draw(); ctx.restore()
    }
    const label = (s,x,y,size,color,weight=750,align='left',max=1280,font=face) => {
      ctx.font=weight+' '+size+'px '+font
      ctx.fillStyle=color;ctx.textAlign=align; ctx.textBaseline='middle'
      ctx.fillText(s,x,y,max)
      return Math.min(ctx.measureText(s).width,max)
    }
    function editable(s,{x,y,size,w,weight:baseWeight,top,bottom},style={}) {
      if (!s || !window.textPaint.visible(style,frame)) return
      const text = String(s).replace(/[\r\n]+/g,' ')
      const {font,weight} = window.textPaint.resolveFont(style.font,face,baseWeight)
      const color = style.color ?? ink
      const requested = style.size ?? size
      function write(lines,size,y,spacing) {
        ctx.font=weight+' '+size+'px '+font
        ctx.fillStyle=color
        ctx.textAlign='left'
        window.textPaint.drawBlock(ctx,style,frame,total,{lines,size,x,y,spacing,maxWidth:w})
      }
      ctx.font=weight+' '+requested+'px '+font
      ctx.textBaseline='middle'
      const m=ctx.measureText(text)
      const scale=w/Math.max(1,m.width)
      if(scale>=.48) {
        const ascent=m.actualBoundingBoxAscent ?? requested/2
        const descent=m.actualBoundingBoxDescent ?? requested/2
        const fit=Math.min(1,scale,style.size ? (bottom-top)/Math.max(1,ascent+descent) : 1)
        const baseline=style.size ? clamp(y,top+ascent*fit,bottom-descent*fit) : y
        write([text],requested*fit,baseline)
        if (!window.textPaint.custom(style)) return Math.min(ctx.measureText(text).width,w)
        return
      }
      const chars=window.textPaint.glyphs(text), cut=Math.ceil(chars.length/2)
      const a=chars.slice(0,cut).join(''), b=chars.slice(cut).join('')
      const lineSize=style.size ? Math.min(style.size,48) : 39
      ctx.font=weight+' '+lineSize+'px '+font
      const fit=Math.min(1,w/Math.max(1,ctx.measureText(a).width,ctx.measureText(b).width))
      const fittedSize=lineSize*fit
      const gap=style.size ? fittedSize*.62 : 23
      write([a,b],fittedSize,y-gap,gap*2)
    }
    function sparkle(x,y,r,color) {
      ctx.save();ctx.translate(x,y);ctx.scale(r,r)
      path('M0 -1 Q.08 -.1 .8 0 Q.08 .08 0 1 Q-.08 .08 -.8 0 Q-.08 -.1 0 -1',color)
      ctx.restore()
    }
    function printer() {
      ctx.save();ctx.translate(1033,165);ctx.scale(.91,.91)
      if (night) {
        ellipse(0,0,174,109,'#233966')
        ctx.save();ctx.rotate(-.3)
        ellipse(0,0,212,98,null,grid,2)
        ellipse(0,0,232,117,null,grid,1)
        ctx.restore()
      } else {
        ellipse(0,-4,149,139,sun)
        ctx.save();ctx.beginPath();ctx.arc(0,-4,139,0,Math.PI*2);ctx.clip()
        for(let j=0;j<15;j++) for(let i=0;i<20;i++)
          ellipse(-143+i*15,-142+j*12,Math.max(.8,2.5-i*.1),2,'#ffba3d')
        ctx.restore()
      }
      sparkle(-181,-51,15,main);sparkle(167,-105,19,night?sun:printInk)
      sparkle(204,-66,9,night?sun:printInk)
      ellipse(12,129,216,13,night?'#0b1328':'#dbcfae')
      for (let j=0;j<3;j++) box(93+j*3,116-j*13,111,13,5,'#fff',printInk,4)
      line(161,122,185,122,middle,2)
      ctx.rotate(-.038)
      path('M-98 -10 L-113 -82 Q-115 -91 -105 -91 H88 L110 -18Z',main,printInk,5)
      ctx.save();ctx.translate(0,18*pulse)
      path('M-74 -31 L-84 -154 H42 L72 -126 L80 -30Z','#fffdf6',printInk,5)
      path('M42 -154 L44 -126 H72Z',light,printInk,4)
      box(-58,-130,66,8,4,main)
      box(-57,-108,104,5,2,light)
      box(-56,-93,73,5,2,light)
      ctx.restore()
      path('M-144 -24 L-108 -56 Q-103 -61 -92 -61 H94 Q104 -61 111 -56 L144 -24Z',pale,printInk,5)
      box(-146,-28,292,131,20,main,printInk,5)
      box(-146,-28,260,131,20,light,printInk,5)
      box(-145,-22,257,51,14,pale)
      line(-144,28,111,28,printInk,4)
      ellipse(-113,1,9,9,'#32ce97',printInk,3.5)
      ellipse(-86,1,6,6,'#ff8351',printInk,3)
      box(32,-12,59,23,6,printInk)
      box(39,-5,34+9*pulse,8,2,'#8beada')
      box(-118,47,215,38,10,printInk)
      for (let k=0;k<3;k++) line(125,43+k*11,135,40+k*11,printInk,3)
      ctx.save()
      ctx.translate(-13,60)
      ctx.scale(1,.82+.18*pulse)
      path('M-76 1 H76 Q72 59 99 82 H-57 Q-78 63 -76 1Z','#fffdf7',printInk,5)
      for(let i=0;i<5;i++) box(-45+i*21,56-i*6,14,10+i*6,1,i===4?red:main)
      line(-51,68,59,68,printInk,3)
      ctx.restore()
      ctx.restore()
    }
    function backdrop() {
      box(0,0,1280,720,0,bg)
      if(night){
        const glow=ctx.createRadialGradient(970,280,48,930,265,665)
        glow.addColorStop(0,'#20345e');glow.addColorStop(1,bg)
        box(0,0,1280,720,0,glow)
      }
      opacity(night?.45:.56,()=>{
        ctx.fillStyle=grid
        ctx.beginPath()
        for(let y=18;y<720;y+=32)for(let x=18;x<1280;x+=32)ctx.rect(x,y,2,2)
        ctx.fill()
      })
      if(mint){
        path('M1300 485Q1130 600 1152 750H1300Z','#b8ebd4')
        path('M-20 235Q100 150 98 -20H-20Z','#c8eedf')
      }
      printer()
    }
    function arithmetic() {
      const titleWidth=editable(title,{x:84,y:91,size:78,w:765,weight:890,top:8,bottom:145},styles.title)
      if(titleWidth) {
        const end=clamp(titleWidth*.68,128,315)
        ctx.save();ctx.translate(86,146);ctx.scale(end/305,1)
        path('M0 4Q120 -8 302 1L286 12Q141 7 9 16Z',sun)
        ctx.restore()
      }
      const n=Math.max(count,1)
      const formula= '45 × '+n+' ='
      let x=84
      if(count===0) label('45 张 × 5 天',x,235,67,accentInk,800)
      else {
        x+=label(formula,x,234,69,muted,650)+24
        x+=label(String(45*n),x,222-5*pulse,108,accentInk,900)+12
        label('张',x,240,52,accentInk)
      }
    }
    function ruler() {
      const X=v=>90+4.4*v, Y=367, H=90
      const a=X(capacity), b=X(225), start=Math.min(a,b), end=Math.max(a,b)
      box(90,Y+7,1100,H,6,'#dfd8c4')
      box(90,Y,1100,H,6,'#eee9da')
      ctx.save();ctx.beginPath();ctx.roundRect(90,Y,1100,H,7);ctx.clip()
      for(let i=0;i<5;i++) {
        const x=X(i*45), p=days[i]
        if(p) box(x,Y,198*p,H,0,main)
        if (i%2) opacity(.12,()=>box(x,Y,198*p,H,0,'#fff'))
        if(i) line(x,Y,x,Y+H,bg,5)
      }
      opacity(hit,()=>{
        if(end-start<.4)return
        box(start,Y,end-start,H,0,deltaColor)
        ctx.save(); ctx.beginPath();ctx.rect(start,Y,end-start,H);ctx.clip()
        opacity(.21,()=>{for(let j=start-H;j<=end;j+=15)line(j,Y+H,j+75,Y,'#fff',6)})
        ctx.restore()
      })
      ctx.restore()
      for(let i=0;i<5;i++){
        const x=X(i*45+22.5)
        label('第 '+(i+1)+' 天',x,329,31,days[i]>.05?ink:muted,670,'center')
        const visible=i===4?1-phase(4.3,4.45)+phase(6.57,6.9):1
        opacity(visible*ease(clamp((days[i]-.4)/.6)),()=>label('45',x,Y+41,51,contrast,820,'center'))
      }
      opacity(phase(4.45,4.68)*(1-phase(6.2,6.37)),()=>{
        label('20',X(190),Y+43,38,contrast,790,'center')
        label('25',X(212.5),Y+43,38,'#fff',790,'center')
      })
      opacity(phase(6.79,6.97),()=>label('+25',X(237.5),Y+43,37,'#fff',790,'center'))
      line(90,477,1190,477,ink,2)
      for(let i=0;i<=250;i+=5) {
        const major=i%25===0
        line(X(i),477,X(i),major?491:484,major?ink:muted,major?2:1)
        if (major) {
          const col=i===225?accentInk:(hit&&i===capacity?deltaColor:ink)
          label(i,X(i),513,26,col,710,'center')
        }
      }
      opacity(hit,()=>{
        line(a,Y-9,a,Y+H+13,deltaColor,5)
        line(b,Y-6,b,Y+H+10,ink,3)
        ctx.beginPath();ctx.moveTo(a-12,Y-18);ctx.lineTo(a+12,Y-18);ctx.lineTo(a,Y);ctx.closePath()
        paint(deltaColor)
      })
    }
    function stacks() {
      const width=mint?164:118
      const xOf=i=>178+220*i
      const base=494, h=117
      if(night) for(let j=0;j<=4;j++){
        const y=base-j*h/4
        line(84,y,1190,y,grid,1)
      }
      for(let i=0;i<5;i++){
        const x=xOf(i),p=days[i],top=base-h*p,left=x-width/2
        ellipse(x,base+5,width*.63,10,night?'#0d1931':'#b1dbc6')
        const levels=9
        for(let layer=0;layer<Math.ceil(p*levels);layer++){
          const height=h/levels
          const y=base-Math.min((layer+1)*height,p*h)
          const missing=i===4&&layer+.5>levels*(capacity-180)/45
          const color=missing&&hit>.2?deltaColor:main
          const dx=mint?Math.sin(layer*7+i)*3:0
          box(left+dx,y,width,height+1,mint?3:2,color,night?bg:'#094d44',night?2:1.7)
          if(mint) box(left+dx+3,y+1,width-28,height-3,1,'#fffdf7')
        }
        if(p>.25&&mint) {
          path('M'+left+' '+top+'l19 -13h'+width+'l-19 13Z','#fcffef','#094d44',2)
        }
        function number(value,middleY,size,fill,color) {
          const span=size*1.55
          box(x-span/2,middleY-size*.62,span,size*1.24,6,fill)
          label(value,x,middleY-2,size,color,890,'center')
        }
        if(p>.6){
          const split=hit>.2&&i===4&&capacity<221
          if(split){
            opacity(phase(4.4,4.6)*(1-phase(6.2,6.38)),()=>{
              number('25',top+31,36,mint?'#fffdf7':red,mint?red:printInk)
              number('20',base-26,33,mint?'#fffdf7':main,mint?ink:contrast)
            })
          } else opacity(i===4?1-phase(4.3,4.4)+phase(6.62,6.9):1,()=>{
            number('45',(base+top)/2,46,mint?'#fffdf7':main,mint?ink:contrast)
          })
        }
        label('第 '+(i+1)+' 天',x,533,30,p>.1?ink:muted,660,'center')
      }
      opacity(hit,()=>{
        const y=base-h*(capacity-180)/45-(mint&&capacity>225?12*shift:0)
        line(xOf(4)-width*.55-12,y,1199,y,deltaColor,4)
        if (capacity>225) {
          const peak=base-h-(mint?12*shift:0)
          opacity(.17,()=>box(xOf(4)-width/2,y,width,peak-y,3,deltaColor))
          opacity(phase(6.75,6.98),()=>label('+25',xOf(4),y+27,34,deltaColor,820,'center'))
        }
      })
    }
    function footer() {
      const col=chapter===0?accentInk:chapter===1?red:green
      if(window.textPaint.visible(styles.caption,frame) && !window.textPaint.custom(styles.caption)) box(84,578,10,63,5,col)
      editable(caption,{x:119,y:604,size:53,w:1076,weight:780,top:552,bottom:710},styles.caption)
    }
    ctx.save()
    ctx.setTransform(canvas.width/1280,0,0,canvas.height/720,0,0)
    ctx.globalAlpha=1;ctx.lineCap='round';ctx.lineJoin='round'
    backdrop()
    window.paintMotion?.(ctx)
    arithmetic()
    if(mint||night) stacks()
    else ruler()
    footer()
    window.textPaint.drawLayers(ctx,styles.layers,frame,total)
    ctx.restore()
  }
  window.drawPaper.textColor = style => schemes[style].ink
})();
