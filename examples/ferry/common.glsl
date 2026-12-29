uniform vec3 vapor; uniform float steam;
uniform vec3 eye,sundir,forward,rightv,up,aim,ring,wake,res;
uniform float time,focal,mir,density,heat,fplane,aperture,span,fade,sea;
layout(binding=0) uniform sampler2D reflection;
layout(binding=2) uniform sampler2D mainCol;
layout(binding=3) uniform sampler2D mainDep;
layout(binding=6) uniform sampler2D depthMap;
const float PI=3.14159265;
float sat(float x){return clamp(x,0.,1.);}
float sq(float x){return x*x;}
float hash(vec2 v){vec3 p=fract(v.xyx*vec3(.1031,.103,.0973));p+=dot(p,p.yzx+33.33);return fract((p.x+p.y)*p.z);}
float noise(vec2 p){
 vec2 i=floor(p),f=fract(p); f=f*f*(3.-2.*f);
 return mix(mix(hash(i),hash(i+vec2(1,0)),f.x),mix(hash(i+vec2(0,1)),hash(i+1.),f.x),f.y);}
float fb(vec2 p){
 mat2 m=mat2(1.6,1.2,-1.2,1.6);
 return .53*noise(p)+.25*noise(m*p+4.4)+.13*noise(m*m*p-3.5)+.06*noise(m*m*m*p+1.3)+.03*noise(m*m*m*m*p);}
vec3 shadowCoord(vec3 p){
 vec3 x=normalize(cross(sundir,vec3(0,1,0))),y=cross(x,sundir);
 p-=aim;
 return vec3(dot(p,x)/span,dot(p,y)/span,-dot(p,sundir)/80.);
}
vec3 pal(vec3 a,vec3 b){return mix(a,b,heat);}
vec3 sunCol(){return pal(vec3(1.,.72,.47),vec3(1.,.74,.42));}
vec3 horizon(){return pal(vec3(.89,.78,.63),vec3(1.08,.81,.55));}
vec3 fogg(vec3 col,vec3 pos){
 float d=length(eye-pos);float solar=pow(max(0.,dot(normalize(pos-eye),sundir)),4.);
 vec3 fog=mix(pal(vec3(.48,.626,.68),vec3(.75,.64,.54)),horizon(),.12+.7*solar);
 float f=1.-exp(-density*(d*.36+.65*d*exp(-max(0.,pos.y)*.48)));
 return mix(col,fog,f)+solar*sunCol()*(.06+.05*heat)*smoothstep(1.,9.,d);
}
