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
function resonator(at,hz,length,vol,pan,partials){
 for(const [ratio,amp,decay] of partials){
 const phase=TAU*rnd(),w=TAU*hz*ratio
 emit(sfx,at,length,pan,t=>vol*amp*clamp(t/.002)*Math.exp(-t/decay)*Math.sin(t*w+phase))
 }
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
function burst(t,d,f,vol,pan){
 let a=0,b=0
 emit(sfx,t,d*6,pan,(x)=>{const r=noise();a+=f*(r-a);b+=f*.13*(a-b);return(a-b)*Math.exp(-x/d)*vol*clamp(x/.002)})
}
function clop(t,p,v,wood){
 const hz=(wood?126:162)+rnd()*24
 burst(t,.031,.20,v,p);burst(t+.036,.029,.097,v*.55,p)
 resonator(t,hz,.27,v,p,[[1,.45,.036],[.5,.54,.034],[1.8,.21,.027],[3.14,.086,.029],[4.66,.057,.016]])
 if(wood)resonator(t,95,.33,v*.63,p,[[1,.6,.074],[2.3,.34,.034],[4.12,.15,.029]])
}
for(let k=1;k<40;k++){
 const t=13.8667+(k*.5-.01)*(.679*1.83)/2.387
 clop(t,.17*Math.sin(.89*t),(.03+.033*Math.exp(-((t-18.81)**2)))*(.82+.38*rnd()),t>22.12)
}
for(let k=1;k<31;k++){
 const t=55.23+k*.5*1.32192/2.2
 clop(t,.34*Math.cos(.81*t),(.026+.008*rnd())*clamp((t-56)/3),t>62.15)
 burst(t+.075,.052,.29,.019,.3)
}
for(const t of [24.6,26.43,34.93,37.51]){
 burst(t,.17,.18,.034,-.04)
 for(let j=0;j<81;j++){
 const hz=200+rnd()**2*1650
 emit(sfx,t+.044+rnd()*.37,.073,noise()*.47,x=>.012*clamp(x/.005)*Math.exp(-x*62)*Math.sin(TAU*hz*x*(1+x*3.4)))
 }
}
for(const t of [7.99,8.98,43.56]){
 burst(t,.02,.4,.055,.06)
 resonator(t,803,.24,.036,0,[[1,.6,.035],[1.33,.25,.017],[2.24,.46,.043]])
}
for(const t of [9.87,78.38]){
 burst(t,.095,.055,.042,.14);burst(t+.25,.1,.07,.052,.21)
 resonator(t+.88,870,.54,.03,.22,[[1,.72,.094],[1.34,.49,.13],[2.65,.13,.04]])
 burst(t+.86,.039,.34,.037,.2)
}
for(const t of [12.99,46.14,64.93,76.93,81.04]){
 clop(t,.28,.051,true)
}
for(let i=0;i<11;i++)burst(44.59+i*.069,.070,.12,.013,.24)
space(sfx,.088)
fs.writeFileSync('foley.f32',Buffer.from(sfx.buffer))
