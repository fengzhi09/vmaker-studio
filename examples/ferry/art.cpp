#include "egl.h"
#include <cmath>
#include <iostream>
#include <vector>
#include <string>
#include <fstream>
#include <algorithm>
#include <cstring>
using namespace std;
#include "geometry.h"
V rgb(int c){return V{float(c>>16&255),float(c>>8&255),float(c&255)}/255;}
unsigned seed;
float rand01(){seed=1664525u*seed+1013904223u;return (seed>>8)*(1.f/16777216);}
float rr(float a,float b){return mix(a,b,rand01());}
float h(int a){unsigned s=a*0x9E3779B9u;s=(s^(s>>16))*0x7feb352d;s=(s^(s>>15))*0x846ca68b;return (s^(s>>16))*(1.f/4294967296.0f);}
float T,u,l;int cut;
V vapor;float steam;V eye,look,light,foam,ring;float fov,atm,focus,blur,span,heat,roll,fade,sea;
V ink=rgb(0x162431),pine=rgb(0x224342),blue=rgb(0x1e4159),rust=rgb(0xac4932),wood=rgb(0x75402d),brass=rgb(0xd89d51),white=rgb(0xffe5b5),stone=rgb(0x67716f),lamp{2.9f,1.35f,.42f},dark=rgb(0x171d27);
struct Vert{V p,n,c;};
vector<Vert> vs;
void tri(V a,V b,V c,V col){V n=norm(cross(b-a,c-a));vs.push_back({a,n,col});vs.push_back({b,n,col});vs.push_back({c,n,col});}
void quad(V a,V b,V c,V d,V col){tri(a,b,c,col);tri(a,c,d,col);}
void plate(V p,V x,V y,V c){quad(p-x-y,p+x-y,p+x+y,p-x+y,c);}
void block(V p,V a,V b,V c,V col){
 a=a*.5;b=b*.5;c=c*.5;
 for(float s:{1.f,-1.f}){
 plate(p+a*s,b,c*s,col*.91);plate(p+b*s,c,a*s,col*(s>0?1.04:.67));plate(p+c*s,a,b*s,col);}
}
void box(V p,float x,float y,float z,V c){block(p,X*x,Y*y,Z*z,c);}
void basis(V d,V& a,V& b){d=norm(d);a=norm(cross(d,fabs(d.y)>.9?Z:Y));b=cross(d,a);}
void rod(V a,V b,float ra,float rb,V c,int k=8,float scale=1){
 V x,y;basis(b-a,x,y);V prev=x;
 for(int i=1;i<=k;i++){float th=tau*i/k;V q=x*co(th)+y*(si(th)*scale);
 quad(a+prev*ra,a+q*ra,b+q*rb,b+prev*rb,c);tri(a,a+q*ra,a+prev*ra,c*.86);tri(b,b+prev*rb,b+q*rb,c);prev=q;}
}
void line(V a,V b,float r,V c,int k=6){rod(a,b,r,r,c,k);}
void ball(V p,V size,V c,int k=10,int m=6,float angle=0,V axis=Y){
 V a=rot(X*size.x,angle,axis),b=rot(Y*size.y,angle,axis),d=rot(Z*size.z,angle,axis);
 V prev[65],ring[65];for(int j=0;j<=m;j++){float ph=pi*(float(j)/m-.5),cs=co(ph),sn=si(ph);for(int i=0;i<=k;i++){
 float th=tau*i/k;ring[i]=p+b*sn+(a*co(th)+d*si(th))*cs;
 if(i&&j)quad(prev[i-1],ring[i-1],ring[i],prev[i],c);
 }memcpy(prev,ring,sizeof(V)*(k+1));}
}
void dotball(V p,float r,V c,int k=8){ball(p,{r,r,r},c,k,k/2);}
void hoop(V p,V x,V y,float r,V c,int n=36,float start=0,float end=tau){
 V a=p+x*co(start)+y*si(start);
 for(int i=1;i<=n;i++){float t=mix(start,end,float(i)/n);V b=p+x*co(t)+y*si(t);line(a,b,r,c,5);a=b;}
}
void bend(V a,V b,V c,float r,V col,int n=12){
 V q=a;for(int j=1;j<=n;j++){float t=float(j)/n;V z=mix(mix(a,b,t),mix(b,c,t),t);line(q,z,r,col);q=z;}
}
void transform(int start,V at,float yaw,float scl=1,V pivot={},float tilt=0,float pitch=0){
 for(int i=start;i<(int)vs.size();i++){
 Vert &v=vs[i];auto rot3=[&](V p){if(tilt)p=rot(p,tilt,Z);if(pitch)p=rot(p,pitch,X);return rot(p,yaw);};
 v.p=at+rot3(v.p-pivot)*scl;v.n=rot3(v.n);}
}
void world();
#include "gl.h"
#include "scenes.h"
#ifndef VMAKER_ASSETS_ONLY
int main(int argc,char**argv){
 int w=atoi(argv[1]),ht=w*9/16;initGL();setup(w,ht);
 vs.reserve(1800000);
 float rate=argc==4?atof(argv[3]):30;
 int n=argc>4?argc-3:atoi(argv[2]);
 for(int i=0;i<n;i++){
 T=argc>4?atof(argv[3+i]):i/rate;
 vs.clear();seed=123;world();render();
 if(i%100==0)fprintf(stderr,"frame %d t %.2f tris %zu\n",i,T,vs.size()/3);
 }
}
#endif
