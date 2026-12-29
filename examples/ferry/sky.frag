in vec2 uv;out vec4 pix;
vec3 landscape(vec3 d){
 float y=d.y;float a=atan(d.x,-d.z);
 float da=length(d-sundir);
 float nearSun=exp(-da*3.);
 float h=smoothstep(-.012,.60,y);
 vec3 col=mix(horizon(),pal(vec3(.20,.37,.54),vec3(.37,.46,.55)),pow(h,.52));
 vec2 skyUV=vec2(a,y)*vec2(4.,13.)+vec2(time*.008,0.);
 float cloud=fb(skyUV+fb(skyUV*1.2));
 col=mix(col,pal(vec3(1.,.74,.55),vec3(1.,.81,.58)),smoothstep(.40,.78,cloud)*(.42+.24*heat));
 col+=sunCol()*(nearSun*.48+.35*exp(-da*12.)+.21*exp(-da*24.));
 float sunSize=.036;
 col+=vec3(1.15,1.23,.95)*(1.-smoothstep(sunSize-.001,sunSize+.001,da));
 for(int i=0;i<5;i++){
  float j=float(i);
  vec2 m=vec2(cos(a),sin(a))*(6.6+j*1.2)+j*36.7;
  float f=fb(m)*.72+.28*fb(m*1.87);
  float ridge= (.051+.36*f*f)*(.96-.163*j)+.047*sin(a*3.+j*34.)*(1.-j*.17);
  ridge-=.047*nearSun;
  ridge+=.004*noise(m*80.);
  vec3 pine=pal(vec3(.10,.225,.292),vec3(.34,.29,.28));
  vec3 mist=mix(horizon(),sunCol()*1.22,nearSun*.68);
  vec3 mt=mix(pine,mist,clamp(.75-j*.152+.35*nearSun,.1,.98));
  mt+=vec3(.2,.18,.13)*(.8-f);
  float gap=smoothstep(.0,.11,(ridge-y)+.018*fb(skyUV+vec2(time*.018,j)));
  mt=mix(mt,mist,gap*.34);
  col=mix(col,mt,1.-smoothstep(ridge-.001,ridge+.001,y));
 }
 float haze=fb(vec2(a*4.-time*.033,y*23.+time*.018));
 float fog=(1.-smoothstep(-.02,.054,y+.05*(haze-.5)))*.88;
 col=mix(col,mix(pal(vec3(.59,.71,.73),vec3(.85,.71,.57)),horizon()*1.08,nearSun),fog);
 return col;
}
float water(vec2 p){
 float t=time;
 float n=noise(vec2(p.x*1.8+.24*t,p.y*8.-t*1.4));
 n+=.45*noise(p*vec2(5.,15.)+vec2(-.4,.7)*t);
 n+=.24*noise(p*vec2(9.,31.)+vec2(.9,-1.8)*t);
 return n-.85+.12*sin(p.y*10.+t*2.+n*2.+p.x*1.3);
}
void main(){
 vec2 q=(uv*2.-1.)*vec2(res.x/res.y,1.)/focal;
 vec3 D=normalize(forward+q.x*rightv+q.y*up);
 if(mir>0.&&D.y<-.0001&&sea>-.1){
  float dist=-eye.y/D.y;vec3 pos=eye+D*dist;
  if(dist>350.){pix=vec4(landscape(D),1.);return;}
  vec2 p=pos.xz;
  float rd=length(p-ring.xy),r=(rd-ring.z*1.5);
  float splash=ring.z<0.?0.:exp(-sq(r*3.))*(.5+.5*cos(r*44.))*exp(-ring.z*.9);
  float wakeLine=abs(p.y-wake.y)+.18*(p.x-wake.x);
  float foam=smoothstep(0.,1.6,wake.x-p.x)*exp(-abs(p.x-wake.x)*.093-sq(wakeLine*3.5))*wake.z;
  float phase=water(p);
  float w=phase+.34*splash+.26*foam*sin(wakeLine*16.-time*2.3);
  float amp=.031*min(1.,18./dist)*min(2.1,1.+.1*focal);
  vec2 delta=vec2((noise(p*3.+time*.095)-.5)*.21,w)*amp;
  vec3 ref=texture(reflection,clamp(uv+delta,.001,.999)).rgb;
  vec3 deep=pal(vec3(.032,.139,.198),vec3(.112,.198,.227));
  vec3 col=mix(deep,ref,.27+.67*pow(1.+D.y,2.25));
  col+=.042*w;
  float side=length(normalize(D.xz)-normalize(sundir.xz));
  float gl=exp(-sq(side*8./(1.-D.y*.8))-sq((D.y+sundir.y)*2.2));
  float fr=water(p+vec2(.00,.021)) - phase;
  float f=smoothstep(.104,.214,fr+.052*w);
  vec3 sparkle=vec3(1.,.78,.38);
  col+=sparkle*gl*(.34+2.33*f);
  col+=sparkle*(.43+.54*gl)*(splash+foam)*(.66+.45*phase);
  col+=.14*vec3(1,.96,.78)*smoothstep(.59,.84,phase);
  col=mix(col,landscape(vec3(D.x,.0,D.z)),smoothstep(56.,216.,dist));
  pix=vec4(col,1.);
 }else{
 D.y*=mir;pix=vec4(landscape(D),1.);
 }
}
