import fs from 'node:fs'
const info=fs.readFileSync('plan.txt','utf8').trim().split('\n').map(r=>r.split('|'))
const labels=fs.readFileSync('scenes.h','utf8').match(/float beats\[\]=\{([^}]*)/)[1].split(',').map(Number)
let captions=fs.readFileSync('film.ass','utf8').split('Dialogue:')[0].replace('1280','1960').replace('720','2704')
const text=(msg,x,y,size,hue)=>captions+='Dialogue: 0,0:00:00.00,1:00:00.00,Voice,,0,0,0,,{\\an7\\pos('+x+','+y+')\\b0\\bord0\\shad0\\fsp0\\fs'+size+'\\1c&H'+hue+'&}'+msg+'\n'
for(const [i,[t,name,desc]] of info.entries()){
 const f=Math.round(labels[i]*30),time=[Math.floor(f/1800),Math.floor(f/30)%60,f%30].map(a=>String(a).padStart(2,'0')).join(':')
 const x=480*(i%4)+31,y=333*Math.floor(i/4)+288
 text(String(i+1).padStart(2,'0')+'    '+time+'    '+name,x,y,25,'8AC0EA');text(desc,x,y+28,28,'EAF0EF')
}
text('多 等 一 分 钟',1513,2448,61,'CDF0FF')
text('江南渡口   /   三维动画分镜',1518,2540,32,'8AC0EA')
text('31 个镜头    ·    83 秒    ·    30 fps',1518,2601,27,'DFE2D7')
fs.writeFileSync('caption-board.ass',captions)
fs.writeFileSync('filter-new',fs.readFileSync('board-filter','utf8').split(',drawtext')[0]+',tile=4x8:nb_frames=31:margin=20:color=#101d23,ass=caption-board.ass')
