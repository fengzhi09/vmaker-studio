#pragma once
#include <algorithm>
#include <cmath>

const float pi=3.14159265f,tau=2*pi;
inline float sat(float x){return std::min(1.f,std::max(0.f,x));}
inline float sm(float a,float b,float x){x=sat((x-a)/(b-a));return x*x*(3-2*x);}
inline float mix(float a,float b,float t){return a+(b-a)*t;}
inline float fract(float x){return x-floorf(x);}
inline float sq(float a){return a*a;}
struct V{
 float x=0,y=0,z=0;
 V operator+(V b)const{return{x+b.x,y+b.y,z+b.z};}
 V operator-(V b)const{return{x-b.x,y-b.y,z-b.z};}
 V operator-()const{return{-x,-y,-z};}
 V operator*(float m)const{return{x*m,y*m,z*m};}
 V operator/(float m)const{return *this*(1/m);}
 V&operator+=(V b){return *this=*this+b;}
};
inline constexpr V X{1,0,0},Y{0,1,0},Z{0,0,1};
inline float dot(V a,V b){return a.x*b.x+a.y*b.y+a.z*b.z;}
inline float len(V a){return sqrtf(dot(a,a));}
inline V norm(V a){return a/std::max(1e-8f,len(a));}
inline V cross(V a,V b){return{a.y*b.z-a.z*b.y,a.z*b.x-a.x*b.z,a.x*b.y-a.y*b.x};}
inline V mix(V a,V b,float t){return a+(b-a)*t;}
inline float co(float a){return cosf(a);}
inline float si(float a){return sinf(a);}
inline V rot(V p,float a,V k=Y){return p*co(a)+cross(k,p)*si(a)+k*(dot(k,p)*(1-co(a)));}
