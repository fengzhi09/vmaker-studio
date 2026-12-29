#include "town.h"
#include "cast.h"
#include "props.h"
#include "railway.h"
float beats[]={0,3,7.23333,9.31,11.34,13.86666,18.0333,19.52,21.72,24.2,27.05,29.2,31.39,33.6,38.3,42.8,44.12,48.23333,51.06,52.6,55.25,56.65,58.76666,62.14,64.4,67.06,69.56666,72.16666,76,77.76,81.21,83};
float mouth(){return .52+.34*si(19*T)+.115*co(30*T);}
void town(bool near=false,bool dock=true){farbank();village(near);if(dock)pier();}
void scraps(V p,int n,float w=1){
 for(int i=0;i<n;i++){
 float t=fract(h(i+81)+T*(.118+.05*h(i)));
 float f=T*1.54+i*4.53;
 V b=p+V{(h(i+10)-.5f)*10+co(f*.3)*.35f,t*4+.05f,3.2f*(h(i+20)-.5f)+.47f*si(f)}*w;
 V dx=rot(X,(i+T)*3.27)*(.102*w);
 petal(b,b+dx+Y*(.075f*co(f)*w),cross(dx,Y)*(.27*si(f)),i%3==0?rust:brass*.93);
 }
}
void flash(float opacity){fade*=opacity;}
void ropeClose(){
 float t=T-44.12;
 float grab=sm(.04,.58,t),lift=sm(.46,1.8,t)-.42f*sm(2.1,2.49,t);
 float intervene=sm(1.46,2.03,t),relax=sm(2.43,3.3,t);
 V knot{-.125,0,0};
 rod(knot-Y*.84,knot+Y*.17,.083,.08,wood*.57,17);
 for(int k=0;k<5;k++)hoop(knot+Y*.171,X*(.075-.013*k),Z*(.075-.013*k),.0013,wood*.41,28);
 for(int k=0;k<3;k++)hoop(knot+Y*k*.038,X*.102,Z*.102,.019,brass*.72,28);
 for(int i=-6;i<7;i++)box({.175f*i,-.123,0},.171,.13,1.76,wood*.83);
 V b=knot+V{.0,.076,.101},mid{.102f-.048f*lift,.07f+.082f*lift,.086f-.04f*lift};
 V c{1.13,.208,-.27};V prev=b;
 for(int j=1;j<=96;j++){
 float r=j/96.f;
 V a=r<=.25?mix(b,mid,4*r):mix(mid,c,(r-.25)/.75);
 a.y-=.039*si(pi*r*2.8)*lift;
 line(prev,a,.0168,brass*.83,8);
 for(int k=0;k<3;k++){
 V q=rot(Y*.0158,j*.96f+k*tau/3,X);
 V f=rot(Y*.0158,(j-1)*.96f+k*tau/3,X);
 line(prev+f,a+q,.004,brass,4);}
 prev=a;
 }
 V a=mid+V{.29f*(1-grab)+.025f*relax,.047f+.178f*(1-grab),0};
 fingers(a,a+V{.57f,.176f,.149f},2.93,grab*1.64,1,rgb(0xdbdabb),-.16);
 V f=a+V{-.35f*(1-intervene)-.069f,.077f+.314f*(1-intervene),.016f};
 fingers(f,f+V{-.44,.17,-.08},.28f,.52,1.14,navy,.025);
 camera({.203f-.47f*u,.37f+.054f*si(u*pi),.701f-.15f*u},{.008,.157,.068},31,9);
}
void spray(V origin,float a){
 seed=98;
 for(int i=0;i<52;i++){
 float speed=rr(.68,2.55),rad=rr(.14,1.33),angle=rr(0,tau);
 float t=a-rr(.0,.134);
 V vel=rot(X*rad,angle)+Y*speed;
 V p=origin+vel*t-Y*(4.91*t*t);
 if(t<0||p.y<.008)continue;
 ball(p,{.008f,.016f,.007f},V{1.45,1.24,.77},5,4);
 }
}
void streamer(V p,float s,float phase,V color){
 V last=p;float h=.179*s;
 for(int i=1;i<=24;i++){
  float k=i/24.f;V cur=p+V{-k*s,.078f*k*si(k*9-T*5+phase)-.12f*k,k*.135f*si(T*5.-k*11+phase)}*s;
  quad(last,last-Y*h,cur-Y*h,cur,color*(.91+.12*co(k*11.-T*5+phase)));
  if(i==24)tri(cur,cur-Y*h*.53,cur-X*.19*s,color);
  last=cur;
 }
}
#ifndef VMAKER_ASSETS_ONLY
void world(){
 cut=0;while(cut<30&&T>=beats[cut+1])cut++;
 l=T-beats[cut];u=sat(l/(beats[cut+1]-beats[cut]));
 steam=0;vapor={};heat=.21;sea=0;fade=1;light={.26,.193,-1};foam={};ring={0,0,-1};roll=0;focus=0;
 float bob=.021*si(2.18*T)+.014*si(.9*T);
 V bp{0,bob,0};
 Pose dad{},kid{},son{},girl{};dad.hat=true;
 if(cut<2){
  town(true);boat(bp,0);
  dad.lean=.045f*si(T*2.3)+.03;dad.yaw=.20*si(T*1.5);dad.pitch=-.14+.091*co(T*2.26);dad.yaw-=sm(3.64,5.7,T)*.83;dad.lean=.146*sm(4.11,6.75,T);dad.L={.165,-.41,-.07};dad.R={.18f-.046f*si(T*2),-.36f,.212f};
  actor(0,bp+V{1.38,.421,0},-.24,dad);
  line({2.04,.04,.82},{1.67,1.57,.44},.029,wood,9);
  flock({-4.4,4.11,-18},1.36,7);
  foam={.3,.61,.12};
  if(cut==0){
   light={.33,.19,-1};heat=.013;flock({-2.38,2.46,4.02},.79,5);
   camera({-1.95f+2.18f*u,1.17f+u*1.12f,13.2f-2.6f*u},{.13f,-.21f+u*1.25f,0},35,2,.037);
   reed({-3.06,0,9.52},1.16,18);
  }else{
   light={-.64,.208,-1};heat=.065;
   camera({6.8f-u*1.47f,.34f+u*.62f,3.15f+u*2.21f},{.64f+u*.4f,.998f,0},32-.9*u,1.1,.045);
   ring={2.4,1.08,l};}
 }
 if(cut==2||cut==15){
  sea=-7;light=V{-.42,.61,.825};
  clockface(l+.1);camera({1.38f-u*.47f,.12f+u*.51f,2.53f-u*.61f},{0,.027,0},41-u*4,4,.044);
 }
 if(cut==3||cut==4||cut==29){
  farbank();light={-.37,.19,-1};heat=.47;sea=-.25;
  float t=cut==29?T-77.89f:T-9.31f;
  cup(t,cut!=29);
  if(cut==3)camera({-.33f+.26f*u,.49f-.16f*u,.721f},{.024,.22,0},32,11);
  if(cut==4)camera({.143f-.31f*u,.593f,.39f+.083f*u},{.008,.215,0},25-u*3,13);
  if(cut==29)camera({-.59f+u*.31f,.30f+.10f*u,.87f+.13f*u},{.025,.193,0},30,9);
 }
 if(cut>=5&&cut<=8){
  heat=.79;town(true);
  light={1,.29,-.26};boat(bp,0);
  float t=clamp(T-13.86667f,0.f,10.24f);
  float x=-23.5f+2.387f*t;
  float ground=streetH(x);
  float gait=(x+23.5)/(.679f*1.83f);
  float z=1.936f+.097f*si(t*1.3);
  float board=sm(23.46,24.29,T);z-=.97f*board;ground+=.35f*si(pi*board);
  V boy{x-.465f*board,ground,z};
  kid.run=gait+.01;kid.smile=.81;kid.pitch=.07f+.087f*si(T*6.2);kid.talk=cut==8?mouth():0;kid.yaw=.11*si(t*4.61);
  actor(2,boy,.71*sm(23.3,24.09,T),kid);
  dad.pitch=-.16;dad.yaw=.07+.43*sm(22.32,23.52,T);dad.smile=.91;
  dad.R={.17f,-.55f+.26f*board,.09f};dad.L={.054f+.37f*board,-.604f+.42f*board,-.074f};actor(4,bp+V{1.47,.41,0},-2.42f,dad);
  scraps({-9,.0,1.55},41,1.06);
  if(cut==5)camera(boy+V{-3.65f+u*1.31f,1.05f+u*.15f,-.67f+.93f*u},boy+V{.12,.76,0},32+u*6,3,.066);
  if(cut==6){
   camera(boy+V{.52f-u*.68f,.192f,1.15f},boy+V{.11,.284,0},31,4,.041);roll=.05*si(T*4.05);}
  if(cut==7)camera(boy+V{3.55f-u*.82f,1.f,-.65f+u*.58f},boy+V{0,.74,0},35,5,.077);
  if(cut==8)camera({3.51f,1.26f+u*.51f,4.03f},{-.52f+1.16f*u,1.27,1.05},38,2.2,.046);
 }
 if(cut==9||cut==10){
  heat=.72;light={-.48,.256,-1};farbank();
  float t=T-24.2,travel=.35*t+.24*t*t,w=sm(0,2.65,t);
  bp={travel,bob,-.98f-.23f*t};boat(bp,0);
  V a=bp+V{1.38,.42,0};
  V hit={2.17f,-.11f,.095f};
  V poleTip=hit+V{.16f*sm(2.1,4,t),1.57f*sm(2.18,4.28,t)+.45f*(1-sm(0,.58,t)),0};
  V rest=a+V{.245f+.124f*co(w*pi),1.087,.335f};
  float sweep=sm(1.97,3.44,t);
  poleTip=mix(poleTip,rest-V{.36f,1.04f,-.54f},sweep);
  V v=norm(rest-poleTip);

  V top=poleTip+v*3.72;
  line(poleTip,top,.026,rgb(0xc48c4c),9);
  for(float j=.12;j<3.7;j+=.32)line(poleTip+v*j,poleTip+v*(j+.022),.029,wood*.82);
  float yaw=-.68f;
  V sh=a+Y*1.275;
  auto target=[&](float y,float z){V dest=poleTip+v*((sh.y+y-poleTip.y)/max(v.y,.55f));return rot(dest-sh,-yaw)-Z*z;};
  dad.lean=.13f*co(w*pi);dad.R=target(-.305,.203);dad.L=target(.045,-.203);
  dad.smile=.98;dad.talk=(t>2.96&&t<4.36)?mouth():0;dad.pitch=-.12f+.089f*si(T*5);dad.yaw=.21f*si(t*.9)-.48;
  actor(4,a,yaw,dad);
  kid.seat=1;kid.yaw=.04;kid.pitch=.21;actor(2,bp+V{.45,.309,.18},.015,kid);
  spray({hit.x,0,hit.z},t-.39);spray({hit.x+.26f,0,hit.z},t-2.19);ring={hit.x,hit.z,t-.39f};foam={bp.x-1,bp.z,.93};
  if(cut==9)camera({2.6f+t*.34f,1.51f-.85f*u,4.55f},bp+V{.87,.955,0},33,2,.043);
  else camera(a+V{.935f-.7f*u,1.38f,1.64f},a+Y*1.48,32,6,.042);
 }
 if(cut==11||cut==12){
  heat=.66;light={-.42,.22,-1};
  farbank();railway(T-29.2);
  if(cut==11)camera({-9.31f+u*7.11f,2.56f+u*.91f,9.8f},{-12.53f+u*12.7f,5.13,0},39,2,.017);
  else{camera({-5.f+u*4,1.4f+u*1.08f,29.f+u*1.3f},{4.f+u*3,3.6,0},30,1,.019);
   reed({-15,0,22},2.2,52);flock({-37,7,-18},1.37,8);}
 }
 if(cut==13){
  farbank();light={.13,.37,-1};
  float t=l;
  bp={-6.f+t*2.2f,bob,0};
  boat(bp,.0);foam={bp.x-1.08f,0,1.0};float row=co(2.45*T);
  dad.lean=.16*row;dad.L={.44f+.12f*row,.0,.47};dad.R={.32f-.21f*row,-.396,.19};
  actor(4,bp+V{1.36,.42,0},-.2,dad);
  V low=bp+V{1.48f-.98f*row,-.15f+.34f*max(.0f,si(T*2.45)),.94f};
  line(low,bp+V{1.8f+.50f*row,2.56,.2},.036,brass*.75);
  ring={low.x,low.z,fract(T*.39f)*1.4f};
  flock({-64,2.44,-6},1.77,8);
  camera({4.3f-u*7.5f,8.2f+u*4.6f,8.f+u*4.16f},bp*.62,36,1,.024);
 }
 if(cut==14||cut==17||cut==18||cut==19||cut==25||cut==28){
  farbank();boat(bp,0,cut!=14);
  float rise=sm(76.34,77.52,T);
  float dy=0;
  V fa=bp+V{.76,.421,-.34},sa=bp+V{1.33,.43,.32};
  if(cut==14){
   sa=bp+V{.43,.157,.36};fa=bp+V{.43,.157,-.33};
   son.seat=dad.seat=1;dad.yaw=-.13f-.36f*sm(39.67,41.52,T);
   son.yaw=.5f*sm(39.82,41.83,T);
   light={1,.20,-.09};flock({-19,3,2.91},.72,8);
   actor(0,fa,0,dad);actor(1,sa,0,son);
   camera({-1.52f+u*.334f,1.76f+u*.23f,.633f-.773f*u},{.72,1.525,0},36,3,.045);
  }else if(cut==28){
   son.seat=rise;son.lean=.27*si(rise*pi);son.pitch=-.19*rise;sa=bp+V{.39f+.44f*(1-rise),.404f-.263f*rise,0};
   actor(1,sa,-.18,son);
   camera({2.68f,.98f+u*.54f,3.48f},{.42f,1.29f-.12f*rise,0},27,2.3);
  }else{
   sa=bp+V{1.46,.43,.34};fa=bp+V{.55,.393,-.32};
   float turn=sm(52.59,53.78,T);
   light={-.33,.26,-1};dad.yaw=-turn*1.13f;dad.pitch=.062f+.185f*std::exp(-sq((T-54.16f)*4))+.02f*si(3*T);
   dad.smile=.46+turn*.33;dad.R={.12f+.185f*turn,-.53f+.27f*turn,.046f};son.yaw=.06f+.66f*sm(54.1,55.25,T);son.lean=.046f*si(T*3.4);
   son.pitch=.12f*si(T*4.8);son.talk=T<52.32?mouth():0;
   if(cut==25){
    dad.R={.31,-.43,.06};dad.yaw=-.55f;dad.smile=.98;dad.talk=l<1.54?mouth():0;dad.pitch=-.12+.066f*si(T*5);}
   actor(0,fa,-.67,dad);
   if(cut!=25)actor(1,sa,2.5,son);
   if(cut==17)camera({1.21f-u*.69f,1.57f+.22f*u,2.74f},{1.04,1.72,.04},35,2.1);
   if(cut==18)camera({.75f,1.83f,-.75f+.36f*u},{1.46,1.98,.37},36,4);
   if(cut==19)camera({1.848f-u*1.17f,1.96f,1.345f},fa+V{0,1.552,0},27,5);
   if(cut==25)camera(fa+V{.94f-u*.69f,1.38f,1.64f},fa+Y*1.48,32,5.5);
  }
 }
 if(cut==16){sea=-2;farbank();ropeClose();}
 if(cut>=20&&cut<=24){
  heat=.45;
  if(cut==21){
    sea=-3;farbank();light={-.32,.34,-1};
    bell(T-56);
    camera({-.34f+.16f*u,.223f+.084f*u,.45f},{0,.081,0},30,13,.084);
  }else{
   town(true);
   float x=min(1.37f,-18.93f+2.20f*(T-55.23f)),g=streetH(x);
   V pos{x,g,2.18};float t=T-64.4f;
   girl.run=x<1.36?(x+19)/1.32192:0;girl.pitch=.059*si(T*3.0);girl.smile=.58;
   girl.R={.29,-.59,-.02};girl.L={.22,-.15,-.036};
   actor(3,pos+V{.033,0,.43},0,girl);
   int ib=vs.size();cycle(pos,x,cut!=24);if(cut!=24)transform(ib,pos,0,1,pos,-.109f*(1-sm(-4.94,-3.5,x)));
   if(cut==20){
     camera({.82f-.38f*u,1.56f,2.11f},{-18,2.92,2},18,1.3,.069);scraps({-8,0,1.8},24);}
   if(cut==22){
     camera(pos+V{3.77f-.94f*u,1.34f-.28f*u,-1.2f-1.98f*u},pos+V{0,.94,0},28+5*u,3,.044);}
   if(cut==23){
     camera(pos+V{-.10f+u*.36f,.26f,-1.43f},pos+V{-.214f,.33,0},35,4,.036);}
   if(cut==24){
    V basketPos=pos+V{.665,.73,0};
    float t1=sm(.41,2.34,t);
    V lift=V{.24f*t1,.361f*t1+.162f*si(pi*t1),-.76f*t1};
    V bp=basketPos+lift;
    basket(bp,.827);steamP(bp+Y*.218,2);
    V q=bp+Y*.432;
    V hand=q+V{.043,.012,-.036}+V{.08,.28,-.15}*(1-sm(.0,.62,t));
    fingers(hand,hand+V{.26,.13,-.61},2.14,1.58,1.03,navy,.052);
    light={-.3,.22,-1};
    camera(bp+V{1.3f-.19f*u,.52f,.46f+u*.11f},bp+Y*.281,30,7);
   }
  }
 }
 if(cut==26||cut==27||cut==30){
  heat=.84;town(true);boat(bp,0);
  if(cut==30){
   son.seat=1;son.pitch=-.20;
   actor(1,bp+V{.4,.25,0},-.18,son);}
  if(cut==26||cut==30){
   light={-.18,.219,-1};flock({-79,3.3,-10},1.02,8);
   if(cut==26){son.yaw=.63f*sm(.09,1.57,l);son.pitch=.14f*si(u*pi);actor(1,bp+V{.78,.41,.09},-.52,son);}
   if(cut==26)camera({2.7f+u*2.1f,1.43f+u*.79f,10.01f+u*1.61f},{.73,1.03,0},31,1.6,.045);
   else camera({5.f+2*u,.67f+u*.34f,-7.7f-1.85f*u},{.51,.72,0},29,1.6,.037);
   if(cut==30)light={-.36,.185,1};
  }else{
   light={-1,.25,-.18};camera({2.87f-1.47f*u,1.01f+.52f*u,1.88f},{-8,1.29,2},28,1.72,.088);scraps({-4,0,2},17);}
 }
}
#endif
