in vec2 uv;out vec4 pix;
float depth(vec2 p){return .02/(1.00010-texture(mainDep,p).r);}
float coc(float d){return min(10.,abs(1.-fplane/d)*aperture);}
void main(){
 vec2 q=vec2(uv.x,1.-uv.y);
 vec2 px=1./vec2(1280.,720.);
 vec3 col=texture(mainCol,q).rgb;
 float d=depth(q),r=coc(d);
 float denom=1.;
 vec3 bloom=vec3(0.);
 for(int i=0;i<23;i++){
  float a=float(i)*2.39996;
  vec2 of=vec2(cos(a),sin(a))*sqrt((float(i)+.5)/23.)*px;
  vec2 s=q+of*r;
  float sd=depth(s);
  float w=sd<d*.84?.08:1.;
  col+=texture(mainCol,s).rgb*w;denom+=w;
  vec3 v=texture(mainCol,q+of*23.).rgb;
  bloom+=max(v-vec3(.93,.85,.67),vec3(0.));
 }
 col=col/denom+bloom*.023;
 vec2 screen=(q*2.-1.)*vec2(res.x/res.y,1.)/focal;
 vec3 ray=normalize(forward+rightv*screen.x+up*screen.y);
 float rad=length(ray-sundir);
 float a=atan(ray.x-sundir.x,ray.y-sundir.y);
 float streak=fb(vec2(a*14.+time*.077,8.4));
 col+=sunCol()*(.075+.24*streak)*exp(-3.9*rad);
 if(steam>0.){
  vec3 rel=vapor-eye;float zc=dot(rel,forward);vec2 local=screen*zc-vec2(dot(rel,rightv),dot(rel,up));
  float scale=steam>1.5?.47:1.;
  local/=scale;
  if(local.y>0.&&local.y<.49){
    float y=local.y;
    vec2 w=vec2(local.x*14.,y*8.-time*1.2);
    float f=fb(w*1.38);float x=local.x-.049*sin(y*22.-time*2.0)*smoothstep(0.,.24,y)-.052*(f-.46);
    float a=0.;
    for(int j=0;j<4;j++){
     float b=float(j);
     float r=x-.055*cos(b*1.79+y*15.+time*.6);
     a+=exp(-sq(r/(.006+.134*y)))*smoothstep(-.13,.98,noise(w+b*.4))*smoothstep(.0,.06,y)*(1.-smoothstep(.044,.46,y));}
    col=mix(col,vec3(1.,.93,.79),sat(a*.36*min(1.,steam)));
  }
 }
 float speck=0.;
 for(int j=0;j<3;j++){
  vec2 p=(screen+vec2(time*.010*(1.+float(j)),time*.007))*vec2(12.,14.)*(.5+.4*float(j));
  p.x+=.18*sin(time*1.2+p.y);
  vec2 id=floor(p);float idn=hash(id+4.);
  float f=length(fract(p)-vec2(.17+.66*idn,.17+.66*hash(id+80.)));
  speck+=max(0.,1.-f/(.015+.03*idn))*smoothstep(.67,.81,idn)*(.5+.5*cos(idn*64.+time*1.48));
 }
 col+=speck*vec3(.92,.63,.28)*(.32+.33*heat);
 col*=1.-.225*dot(q-.5,q-.5)*2.;
 col=max(col,vec3(.0));col=mix(col,vec3(dot(col,vec3(.24,.62,.14))),.055);
 col=pow(col,vec3(1.08));
 col=mix(col,.82+.18*(1.-exp(-(col-.82)*4.0)),step(.82,col));
 float grain=hash(gl_FragCoord.xy+floor(time*24.)*.72)-.5;
 col+=(grain*.023+.026*(noise(q*vec2(280.,540.))-.5));
 pix=vec4(col*fade,1.);
}
