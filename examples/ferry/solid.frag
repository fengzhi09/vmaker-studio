in vec3 ws,nrm,albedo;out vec4 pix;
float soft(vec3 n){
 vec3 q=shadowCoord(ws+n*(span*.00038))*.5+.5;
 if(max(abs(q.x-.5),abs(q.y-.5))>.497)return .75;
 float p=0.;for(int i=0;i<9;i++){
 float a=2.4*float(i);vec2 r=vec2(cos(a),sin(a))*sqrt(float(i))*.64;
 p+=smoothstep(-.00006,.00006,texture(depthMap,q.xy+r/res.z).r-q.z+.000019*span);}
 return p/9.;
}
void main(){
 if(ws.y<sea)discard;
 vec3 v=normalize(eye*vec3(1,mir,1)-ws);
 vec3 n=normalize(nrm);if(dot(n,v)<0.)n=-n;
 float sh=soft(n); float k=dot(n,sundir);
 float edge=pow(1.-sat(dot(n,v)),3.6);
 float lambert=max(k,0.)*sh;
 vec3 halfV=normalize(sundir+v);
 float spec=pow(sat(dot(n,halfV)),30.)*sh;
 vec3 light=pal(vec3(.56,.64,.76),vec3(.76,.59,.52))*(.81+.25*n.y)+sunCol()*(lambert*1.04+.07*sh);
 vec3 col=albedo*light+pal(vec3(.006,.026,.059),vec3(.045,.009,.01))+.07*spec*sunCol();
 col+=sunCol()*edge*(.045+.50*sh*max(0.,.55+k));
 if(albedo.r>.81&&albedo.b<.49&&albedo.g>.56){col+=sunCol()*(.16*pow(max(n.y,0.),4.)+.42*pow(max(0.,dot(n,normalize(vec3(-.31,.74,.61)))),55.)+.17*edge);}
 if(albedo.r>1.15)col=albedo;
 if(albedo.g>1.9){col=vec3(.97,.91,.78);col=mix(texture(reflection,gl_FragCoord.xy/res.xy).rgb,col,.36);}
 if(albedo.b>1.3)col=albedo*vec3(1.05,.83,.37);
 vec2 q=(ws.xz+ws.y*vec2(.7,1.6));
 float grain=fb(q*vec2(7,28));
 col*=.96+.08*grain;
 col=fogg(col,ws);
 if(sea>-.1)col*=.68+.32*smoothstep(0.,.19,ws.y);
 pix=vec4(col,1.);
}
