shader_type spatial;
render_mode unshaded, cull_disabled, fog_disabled;
uniform sampler2D mirror : source_color, filter_linear, repeat_disable;
uniform vec3 sun;
uniform float seconds;
uniform float dusk;
varying vec3 w;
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
float wave(vec2 p) {
 return .056*sin(p.y*1.67-.47*sin(p.x*1.07)-seconds*2.4)+.015*sin(p.x*2.9+p.y*2.7-seconds*2.8)+.008*sin(p.y*9.1+p.x*1.7+seconds*3.1);
}
void vertex(){
 w=(MODEL_MATRIX*vec4(VERTEX,1.)).xyz;
 w.y=wave(w.xz);
 VERTEX.y=w.y;
}
void fragment() {
 vec2 p=w.xz;
 vec3 eye=normalize(CAMERA_POSITION_WORLD-w);
 float dis=length(CAMERA_POSITION_WORLD-w);
 float swell=noise(p*vec2(.7,2.45)+seconds*vec2(.43,-.95))-.5;
 float ripples=noise(p*vec2(3.2,13.)+swell+seconds*vec2(-.47,.89))-.5;
 float grit=noise(p*vec2(9.,50.)+swell+ripples+seconds*vec2(-.4,.93))-.5;
 float dx=(wave(p+vec2(.042,0))-wave(p))/.042+.04*ripples;
 float dz=(wave(p+vec2(0,.042))-wave(p))/.042+.13*swell+.096*ripples+.05*grit;
 vec2 uv=vec2(SCREEN_UV.x,1.-SCREEN_UV.y)+vec2(dx*.096,-dz*.165);
 vec3 refl=texture(mirror,uv).rgb;
 vec3 n=normalize(vec3(-dx,1.,-dz));
 float d=max(0.,dot(reflect(-eye,n),sun));
 float st=pow(d,230.)*2.+pow(d,31.)*.56;
 vec3 base=mix(vec3(.013,.142,.178),vec3(.006,.009,.05),dusk);
 float f=pow(clamp(1.-dot(n,eye),0.,1.),4.);
 vec3 color=mix(base,refl*vec3(.64,.77,.92),.40+.54*f);
 color+=vec3(1.1,.61,.23)*(st*(.6+ripples+.5*grit))*(1.-dusk);
 float edge=p.y+7.5+.30*sin(p.x*.6)+.5*sin(seconds*1.58-p.x*.35);
 float breakage=sin(p.y*1.67-.47*sin(p.x*1.07)-seconds*2.4);
 float foam=smoothstep(.60,1.,breakage)*smoothstep(-8.,1.,edge)+smoothstep(-1.22,.18,edge);
 color+=smoothstep(.27,.66,foam*(.56+.57*ripples+.84*grit))*mix(vec3(.75,.72,.67),vec3(.09,.092,.245),dusk);
 color=mix(color, mix(vec3(.56,.20,.11),vec3(.034,.022,.096),dusk),.5*smoothstep(48.,145.,dis));
 ALBEDO=color;
}
