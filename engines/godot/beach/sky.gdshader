shader_type sky;
uniform vec3 sun;
uniform float seconds;
uniform float dusk;
float hash(vec2 p){
 vec3 q=fract(p.xyx*vec3(.1031,.11369,.13787));
 q+=dot(q,q.yzx+19.19);
 return fract((q.x+q.y)*q.z);
}
float noise(vec2 p) {
 vec2 f=fract(p);
 f=f*f*(3.-2.*f);
 vec2 b=floor(p);
 return mix(mix(hash(b),hash(b+vec2(1,0)),f.x),mix(hash(b+vec2(0,1)),hash(b+vec2(1)),f.x),f.y);
}
void sky() {
 vec3 ray=EYEDIR;
 float y=max(0.,ray.y);
 vec2 uv=ray.xz/max(.04,y+.03)*vec2(1.5,2.95)+seconds*vec2(.014,.003);
 float value=noise(uv)*.50+noise(uv*2.1)*.26+noise(uv*4.35)*.13+noise(uv*9.2)*.07+noise(uv*18.)*.04;
 float d=max(0.,dot(sun,ray));
 float cloud=smoothstep(.41,.68,value)*smoothstep(.016,.23,y);
 vec3 aqua=mix(vec3(.026,.19,.55),vec3(.0018,.008,.046),dusk);
 vec3 sky=mix(mix(vec3(.29,.156,.53),vec3(.005,.023,.113),dusk),aqua,smoothstep(.18,.65,y));
 vec3 horizon=mix(vec3(2.15,.68,.21),vec3(.26,.055,.12),dusk);
 vec3 twilight=mix(vec3(1.5,.26,.24),vec3(.079,.026,.17),dusk);
 vec3 base=mix(horizon,twilight,smoothstep(-.025,.19,y));
 base=mix(base,sky,smoothstep(.115,.50,y));
 base+=cloud*mix(vec3(.55,.08,.05)+pow(d,3.)*vec3(1.,.55,.1),vec3(.055,.018,.094),dusk);
 base*=1.-smoothstep(.57,.82,value)*.41;
 base+=(1.-dusk)*vec3(7.,4.,1.2)*(smoothstep(.99826,.99842,d)*.8+pow(d,48.)*.06+pow(d,510.)*.15);
 vec2 p=ray.xz/(1.+y)*245.;
 vec2 cell=fract(p)-.5;
 float star=smoothstep(.975,1.,hash(floor(p)));
 base+=star*(1.-smoothstep(.05,.29,length(cell)))*smoothstep(.11,.47,y)*dusk*1.27;
 COLOR=base;
}
