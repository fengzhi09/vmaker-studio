layout(location=0)in vec3 p;
layout(location=1)in vec3 n;
layout(location=2)in vec3 c;
out vec3 ws,nrm,albedo;
void main(){
 vec3 d=p*vec3(1,mir,1)-eye;float z=dot(d,forward);
 gl_Position=vec4(dot(d,rightv)*focal*res.y/res.x,dot(d,up)*focal,z*1.0002-.04,z);
 ws=p;nrm=n;albedo=c;
}
