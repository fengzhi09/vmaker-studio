import fs from 'node:fs'
const R=48000, N=83*R, pi=Math.PI, TAU=pi*2, clamp=x=>Math.max(0,Math.min(1,x)),freq=n=>440*2**((n-69)/12)
let seed=56921
const rnd=()=>((seed=(1664525*seed+1013904223)>>>0)/4294967296),noise=()=>2*rnd()-1
const stem=()=>new Float32Array(N*2), piano=stem(),haze=stem(),sfx=stem()
function emit(track,at,dur,pan,f){
 const x=Math.floor(at*R),end=Math.min(N-x,Math.floor(dur*R))
 const L=Math.sqrt(1-pan),B=Math.sqrt(1+pan)
 for(let j=0;j<end;j++){
 const t=j/R; const y=f(t,j)*Math.min(1,(end-j)/460)
 const offset=(x+j)*2
 track[offset]+=y*L;track[offset+1]+=y*B
 }
}
function key(at,n,vol=.5,len=3.8){
 let ph=0, ink=0
 const pitch=freq(n), p=clamp((n-35)/44),pan=(p-.5)*.72
 const g=vol*(1-.26*p),b=.000085+.00019*(p-.48)**2
 const velocity=[.93,.45,.19,.11,.041,.028,.015,.009]
 for(let i=1;i<=velocity.length;i++){
 const speed=TAU*i*pitch*Math.sqrt(1+i*i*b),dt=(.56+.21*i)*(.65+p)
 const a=velocity[i-1]*g/(1+.07*i)
 const phase=rnd()*.13,r=.0006+rnd()*.0011
 const k=-dt/R,dec=Math.exp(k),dec2=Math.exp(k*.35)
 let m=1,s=1
 emit(piano,at,len,pan+noise()*.08,t=>{
 m*=dec;s*=dec2;let arg=speed*t+phase
 return a*clamp(t/.008)*(.80*m+.20*s)*(.63*Math.sin(arg)+.37*Math.sin(arg*(1+r)))*clamp((len-t)/.45)
 })
 }
 emit(piano,at,.145,pan,t=>{ink+=.16*(noise()-ink);ph+=.045*(ink-ph);return g*.068*(ink-ph)*Math.exp(-t*45)*clamp(t/.004)})
}
function veil(start,dur,notes,level){
 for(const [j,n] of notes.entries())for(let s of [-1,1]){
 const base=TAU*freq(n)*(1+s*.00135),phase=rnd()*TAU, pan=s*(.39+.26*rnd())
 const gain=level*(j===0?.089:.053)
 emit(haze,start,dur,pan,t=>{
 const x=base*t+phase+.09*Math.sin(t*1.86+phase)
 const env=.5-.5*Math.cos(pi*Math.min(1,t/1.8,(dur-t)/2.1))
 return gain*env*(Math.sin(x)+.24*Math.sin(x*2)+.09*Math.sin(x*3))*(.90+.10*Math.sin(4.6*t+phase))
 })
 }
}
const bars=[
[.24,[38,45,54,61],[[.14,69],[1,76],[1.75,74],[2.9,69]]],
[4.30,[35,42,50,57],[[.06,66],[2.1,62],[3.03,64]]],
[8.35,[31,38,47,54],[[.2,62],[1.48,69],[3.19,66]]],
[12.70,[33,40,50,59],[[.7,64],[1.3,69],[3.06,71]]],
[16.40,[38,45,54,61],[[0,74],[1.55,69],[2.45,66],[3.34,64]]],
[20.35,[35,42,50,57],[[.06,62],[1.28,66],[2.1,69],[3.34,74]]],
[24.27,[31,38,47,54],[[.14,71],[1.64,69],[2.71,66],[3.48,62]]],
[28.45,[33,40,47,50],[[.42,64],[1.34,69],[2.88,76]]],
[32.4,[35,42,50,57],[[.23,74],[2.20,66],[3.14,69]]],
[36.52,[30,37,45,52],[[.27,73],[1.63,69],[2.97,64]]],
[40.58,[31,38,47,54],[[.0,66],[1.74,62],[3.42,59]]],
[44.66,[28,35,43,50],[[1.1,66],[2.93,64]]],
[48.85,[33,40,47,50],[[.1,62],[1.9,64]]],
[52.62,[33,45,52,59],[]],
[58.82,[31,38,47,54],[[.18,62],[1.12,66],[2.72,69],[3.50,71]]],
[62.75,[30,37,45,50],[[.26,74],[1.84,69],[3.03,66]]],
[66.85,[35,42,50,57],[[.1,62],[.83,64],[1.57,66],[2.6,69]]],
[70.65,[31,38,47,54],[[.24,71],[1.53,69],[2.21,66]]],
[74.19,[33,40,47,50],[[.12,64],[1.05,69],[1.88,76],[2.75,74]]],
[78.03,[38,45,54,61],[[.03,69],[.73,66],[1.61,62]]]
]
for(let i=0;i<bars.length;i++){
 const [t,chord,mel]=bars[i], dwell=(bars[i+1]?.[0]??83)-t
 let gain=i===13?.32:i>=10&&i<=12?.68:i===0?1.18:i===19?1.12:1
 veil(Math.max(.01,t-.56),dwell+1.8,[chord[0]+12,chord[1]+12,chord[2]+12],gain)
 key(t,chord[0],gain*.43,4.94)
 key(t+.52,chord[1],gain*.21)
 key(t+1.02,chord[2],gain*.20)
 if(i!==13)key(t+2.04,chord[3],gain*.15)
 if(i>2&&i<=9||i>=14&&i<=17)key(t+2.55,chord[1]+12,gain*.115,1.6)
 for(const [j,[dt,n]] of mel.entries())key(t+dt+(rnd()-.5)*.042,n,gain*(j===0?.55:.38)*(.88+.23*rnd()),i===19?4.2:3.3)
}
function resonator(at,hz,length,vol,pan,partials){
 for(const [ratio,amp,decay] of partials){
 const phase=TAU*rnd(),w=TAU*hz*ratio
 emit(sfx,at,length,pan,t=>vol*amp*clamp(t/.002)*Math.exp(-t/decay)*Math.sin(t*w+phase))
 }
}
for(const [t,f] of [[57.53,1620],[58.025,1633]]){
 const bronze=[[1,.68,.23],[1.006,.19,.24],[1.59,.29,.19],[2.23,.25,.14],[2.875,.16,.095],[3.29,.085,.069],[4.34,.11,.041]]
 resonator(t,f,1.68,.09,-.18,bronze)
 resonator(t+.042,f,1.23,.043,.05,bronze)
 emit(sfx,t-.028,.045,-.21,x=>noise()*.016*Math.exp(-x*108))
}
for(const t of [7.38,72.64]){
 resonator(t,196,3.9,.016,.32,[[1,.72,1.65],[1.49,.38,1.34],[2.02,.51,1.22],[2.61,.25,.82],[3.01,.23,.53],[4.26,.13,.19]])
}
for(let i=0;i<2;i++){
 let f=0,slow=0,faster=0
 emit(sfx,0,83,i?.77:-.77,t=>{
 const r=noise();f+=.075*(r-f);slow+=.014*(f-slow);faster+=.38*(r-faster)
 const wind=.013+.002*Math.sin(.7*t)+.002*Math.sin(3.75*t)
 const swell=.65+.37*Math.cos(2.71*t+i*.65)+.16*Math.sin(1.38*t+i)
 return ((f-slow)*wind+faster*.004*swell)*(.77+.45*Math.cos(.19*t+.2))
 })
}
for(const start of [0,7.15,24.25,34.3,42.65,69.64,75.96,80.1]){
 for(let j=0;j<58;j++){
 const hz=290+2100*rnd()**2,dt=.023+.083*rnd(),pan=noise()*.9
 const gain=(start===0||start===80.1?.010:.005)*rnd()
 emit(sfx,start+.1+2*rnd(),dt*2.8,pan,t=>Math.sin(TAU*hz*t*(1+.65*t))*gain*clamp(t/.003)*Math.exp(-t/dt*1.9))
 }
}
for(let j=0;j<18;j++){
 const t=28.86+j*.265,a=.024*Math.sin((j+.15)*pi/18),pan=.55-.065*j
 for(const d of [0,.084]){
  resonator(t+d,89,.24,a,pan,[[1,.66,.052],[2.04,.32,.044],[3.9,.13,.032],[6,.09,.01]])
  let state=0
  emit(sfx,t+d,.095,pan,x=>{state+=.18*(noise()-state);return state*a*2*Math.exp(-x*45)})
 }
}
for(const t of [1.04,1.31,13.6,22.58,71.55,71.89,79.85]){
 const f=1850+600*rnd()
 emit(sfx,t,.195,.48,t=>Math.sin(TAU*(t*f+54*Math.sin(t*10)))*.004*Math.sin(pi*t/.195)**2)
}
function space(track,amt){
 const lags=[1409,1777,2053,2203,2423,2801,3097,3449]
 const send=new Float32Array(N)
 for(let i=0;i<N;i++)send[i]=(track[2*i]+track[2*i+1])*.5
 for(const [i,d] of lags.entries()){
 const b=new Float32Array(d);let m=0,phase=0
 for(let j=0;j<N;j++){
 const w=b[phase]
 m=.54*m+.46*w;b[phase]=send[j]+m*.67
 track[j*2+i%2]+=amt*w
 phase=(phase+1)%d
 }
 }
}
space(piano,.21);space(sfx,.125)
let sum=0,pk=0
for(let j=0;j<N;j++)for(let c=0;c<2;c++){
 let t=j/R,k=j*2+c
 const lift=1+.46*clamp((3.4-t)/.92)+.28*clamp((t-79.7)/1.1)
 const cut=1-.69*clamp(Math.min(t-53.7,59.7-t)/1.4)
 const fade=clamp(t/.25)*clamp((82.95-t)/2.32)
 const y=fade*((piano[k]*.067+haze[k]*.124)*lift*cut+sfx[k])
 piano[k]=y
 sum+=y*y;pk=Math.max(pk,Math.abs(y))
}
console.log('平均与峰值',20*Math.log10(Math.sqrt(sum/(2*N))),20*Math.log10(pk))
fs.writeFileSync('score.f32',Buffer.from(piano.buffer))
