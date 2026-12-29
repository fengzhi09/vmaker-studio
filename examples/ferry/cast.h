#include "locomotion.h"
V skin=rgb(0xe9a573),skin2=rgb(0xdd9363),hair=rgb(0x171928),navy=rgb(0x203f57),terra=rgb(0xc02c1e),sunny=rgb(0xfab82c);
void petal(V a,V b,V w,V c){
 V center=mix(a,b,.42);quad(a,center+w,b,center-w,c);
}
void head(int id,V p,float yaw,float nod,float hscale,float smile,float talk,bool hat,float closed=0){
 bool old=id==0,son=id==1,boy=id==2,girl=id==3;
 int base=vs.size();
 V face=old?skin2:skin,locks=old?rgb(0x626066):hair;
 V ears=face*.92;
 ball({0,.017,0},{.174,.20,.176},face,24,14);
 ball({.034,-.04,0},{.144,.145,.156},face,24,14);
 ball({.166,-.038,0},{.034,.027,.023},face*.98,10,7);
 float blink=max(closed,sm(.048,.012,abs(fract((T+.413*id)*.305)-.61f)));
 for(float s:{-1.f,1.f}){
  ball({-.038,-.012f,.164f*s},{.045,.051,.025},ears,10);
  ball({-.035,-.012f,.186f*s},{.019,.026,.008},rust*.77);
  V e{.161f,.003f,.077f*s};float o=1-.9*blink;
  if(closed>.92){
   bend(e+V{-.011,0,.022f*s},e+V{.006,-.009,0},e+V{.007,0,-.016f*s},.0038,hair,6);
  }else if(smile>.79&&(!boy||talk<.01)){
   bend(e+V{-.011,-.005,.022f*s},e+V{.006,.018,0},e+V{.007,-.005,-.016f*s},.0045,hair,6);
  }else{
   ball(e,{.008,.016f*o,.010},hair,12,6);
   if(blink<.01)dotball(e+V{.007,.006,.002f*s},.0035,white,6);}
  bend(e+V{-.024,.036f,.04f*s},e+V{-.004,.052f-.014f*smile,0},e+V{.003,.042f+.006f*smile,-.02f*s},.006,locks,6);
  if(old){
    for(int j=0;j<2;j++)line(e+V{-.019,-.013f-.008f*j,.023f*s},e+V{-.033,-.008f-.018f*j,.038f*s},.0019,wood*.91,5);}
  if(boy||girl)ball({.124f,-.045f,.109f*s},{.012,.014,.021},rgb(0xdc7456),9,5,-s*.76);
 }
 if(old){
  ball({.08,-.153f,0},{.077,.062,.084},locks*1.35,12);
  for(float s:{-1.f,1.f})
  bend({.18f,-.064f,0},{.178f,-.058f,.047f*s},{.155f,-.095f,.069f*s},.014,locks,7);}
 float lip=old?-.091:-.087;
 bend({.165f,lip+smile*.018f,-.051},{.18f,lip-.015f*smile,0},{.165f,lip+smile*.018f,.051},.0045,wood*.68,10);
 if(talk>0)ball({.171f,lip-.005f,0},{.008,.024f*talk,.036},wood*.56,9);
 ball({-.015,.111,0},{.204,.144,.193},locks,18,10);
 ball({-.106,.032,0},{.113,.15,.155},locks,16,9);
 for(float s:{-1.f,1.f}){
 ball({-.022,.091,.144f*s},{.109,.086,.054},locks,10);
 ball({.012,.04,.165f*s},{.03,.072,.019},locks*.94,10);}
 if(!old){
  for(int k=0;k<7;k++){
   float z=(k-3)*.042f;
   V b{.103f-.37f*abs(z),.163f-.12f*abs(z),z};
   ball(b,{.076f,.068f+.012f*co(k),.053f},locks*(1.05+.28*si(k)),11,6,.21,Z);
   rod(b+Y*.03,{.152f-.32f*abs(z),.052f+.026f*si(k*6.63),z-.036f},.048,.006,locks,8);}
 }
 if(girl){
  ball({-.188,.142,0},{.106,.115,.112},hair,14);
  ball({-.22f,.049,0},{.062,.034,.072},terra,10);
  V a{-.239,.06,0};V b=a+V{-.056f+.032f*si(10*T),-.23f,.04f*co(T*8)};
  rod(a,b,.069,.042,hair,10);ball(b,{.052,.06,.05},hair);}
 if(hat){
  int brim=vs.size();
  rod(Y*.113,Y*.33,.378,.089,rgb(0xd2a15a),36);
  line(Y*.106,Y*.119,.382,wood*.73,38);
  rod(Y*.26,Y*.3,.185,.132,wood*.81,30);
  for(int i=0;i<25;i++){V d=rot(X,tau*i/25);
   line(Y*.115+d*.372,Y*.33+d*.084,.0028,brass*.76,4);}
  transform(brim,{},0,1,{},.121);
  for(float s:{-1.f,1.f})bend({0,.14,.236f*s},{-.002,-.12f,.205f*s},{.028,-.205f,0},.0045,wood*.72,9);
 }
 transform(base,p,yaw,hscale,{},nod);
}
struct Pose : motion::Gesture {
 float yaw=0,pitch=0,smile=.25,talk=0,run=0,closed=0,untie=0;
 bool hat=false;
};
struct Hands { V left, right; };
Hands actor(int id,V foot,float yaw,Pose a,const motion::HumanFrame& body){
 Hands hands;
 bool old=id==0,son=id==1,boy=id==2,girl=id==3,young=id==4;
 int base=vs.size();float s=motion::human(id).scale;
 V jacket=old||young?navy:girl?sunny:rgb(0xe4e0c7);
 V cuff=old||young?rgb(0x42708b):girl?rgb(0xd8832b):rgb(0xb9c7be);
 V cloth=boy?blue:rgb(0x242a3b),flesh=old?skin2:skin;
 float phase=body.phase;
 V hip=body.pelvis, shoulders=body.shoulders, neck=body.neck;
 auto spine=[&](float y){return body.spine(y);};
 line(shoulders,neck+Y*.053,.092,flesh);
 for(const auto& leg:body.sides){
  V hf=leg.hip,knee=leg.knee,ankle=leg.ankle;
  rod(hf,knee,.116,.088,cloth,10);dotball(knee,.087,boy?flesh:cloth);
  V sock=mix(knee,ankle,.54);
  if(boy)rod(knee,sock,.076,.065,flesh,12);
  else rod(knee,ankle,.087,.061,cloth*.92,10);
  if(boy){rod(sock,ankle,.071,.064,white,12);line(sock,mix(sock,ankle,.112),.073,white,12);}
  else line(ankle+Y*.04,ankle+Y*.093,.077,cloth*1.33);
  int start=vs.size();
  ball({.043,-.019,0},{.146,.068,.072},boy?white:ink*.66,12);
  ball({.046,-.070,0},{.151,.033,.075},boy?terra:wood*.66,12);
  transform(start,ankle,0,1,{},leg.pitch);
 }
 rod(hip-Y*.044,spine(.16),.162,.153,jacket*.83,14,.89);
 rod(spine(.16),shoulders,.154,.189,jacket,16,.86);
 ball(shoulders-Y*.037,{.185,.109,.243},jacket,16);
 line(spine(.056),spine(.117),.18,old||young?rust*.72:cloth,14);
 for(int i=0;i<4;i++)dotball(spine(.178f+.083f*i)+X*(.169+.006*i),.012,brass*.86);
 V collar=boy?mix(terra,blue,a.untie):old||young?cuff:blue;line(neck-Y*.105,neck-Y*.042,.128,collar,14);
 for(float k:{-1.f,1.f}){
  V q=shoulders+Z*k*.106;
  tri(q+Y*.09,q+X*.135,shoulders+X*.175-Y*.121,collar);
  line(q+Y*.09,shoulders+X*.175-Y*.131,.011,collar);
 }
 if(boy){
  V pack=spine(.316)-X*.191;
  ball(pack,{.151,.273,.245},terra,16,10);
  box(pack,.211,.366,.382,terra);
  for(float side:{-1.f,1.f}){
   line(pack+Z*side*.17-Y*.17,pack+Z*side*.17+Y*.17,.052,terra,10);
   ball(pack+Z*side*.205-Y*.088,{.102,.094,.043},terra,10);
  }
  ball(pack+Y*.156,{.145,.121,.221},rust*1.36,14,7);
  ball(pack-X*.109-Y*.048,{.09,.127,.198},rgb(0xc43822));
  box(pack-X*.2-Y*.043,.012,.031,.355,brass);
  box(pack-X*.141+Y*.13,.014,.072,.116,white);
  for(float z:{-1.f,1.f})bend(pack+Y*.181+Z*z*.141,shoulders+Y*.343+X*.201+Z*z*.151,spine(.17)+Z*z*.141,.027,terra,14);
  V prev=neck-Y*.032;
  for(int j=0;j<12 && a.untie<1;j++){
   float r=(j+1)/12.f;
   V b=neck+V{-.87f*r,-.045f-.047f*r+.086f*r*si(10*T-7*r),.096f*si(6*T-3*r)*r}*(1-a.untie);
   quad(prev-Y*.033,prev+Y*.029,b+Y*.035,b-Y*.028,terra*1.18);
   prev=b;}
 }
 if(girl){
 V apr=rgb(0xf2ddae);
 V a=spine(.12)+X*.188;
 V b=hip+V{.337f+.051f*si(phase*2),-.219f,.028f*co(phase*2)};
 for(int i=-6;i<6;i++){
  auto q=[&](int j){return b+Z*(.047*j)-X*(.0027f*j*j+.007f*co(j*2.7f+phase*2));};
  quad(a+Z*(i*.028f),a+Z*((i+1)*.028f),q(i+1),q(i),apr);
 }
 quad(spine(.12)+X*.19-Z*.168,spine(.12)+X*.19+Z*.168,shoulders+X*.215+Z*.086,shoulders+X*.215-Z*.086,white);
 }
 for(float k:{-1.f,1.f}){
  const auto& arm=body.sides[k>0];
  V sh=arm.shoulder,hand=arm.wrist,el=arm.elbow;
  (k>0?hands.right:hands.left)=foot+rot(hand,yaw)*s;
  dotball(sh,.104,jacket);rod(sh,el,.103,.081,jacket,11);
  dotball(el,.082,boy?flesh:jacket);
  V mid=mix(el,hand,(old||girl)?.74:.29);
  rod(el,mid,.086,.077,jacket*.93,10);line(mid,mix(mid,el,.22),.085,cuff);
  rod(mid,hand,.062,.041,flesh,10);
  ball(hand,{.073,.055,.049},flesh,12);
  dotball(hand+Y*.034-Z*k*.022,.034,flesh);
 }
 head(id,neck+Y*(boy?.195:.144),a.yaw,a.pitch,boy?1.29:1.04,a.smile,a.talk,a.hat,a.closed);
 transform(base,foot,yaw,s);
 return hands;
}
Hands actor(int id,V foot,float yaw,Pose a){
 return actor(id,foot,yaw,a,motion::fromPhase(motion::human(id),{foot,yaw,a,T},a.run));
}
