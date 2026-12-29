void camera(V e,V target,float deg,float ap=1.7,float fog=.046){
 eye=e;look=target;fov=deg;blur=ap;atm=fog;span=clamp(len(eye-look)*.92f,1.05f,26.f);
}
void reed(V p,float s,int num=14){
 for(int j=0;j<num;j++){
 V a=p+V{rr(-.6,.6),0,rr(-.55,.55)}*s;
 V d=V{rr(-.58,.58),rr(.36,1.67),rr(-.61,.61)}*s;
 V b=a+d+X*(s*.12*si(T*1.26+a.x*1.1+j)+.08*s);
 V m=(a+b)*.5+Y*.21*s;
 V v=(X*rr(.017,.041)+Z*rr(-.035,.035))*s;
 V c=pine*rr(.44,1.45);
 quad(a-v*.55,a+v*.55,m+v,m-v,c);tri(m-v,m+v,b,c);
 if(j%6==1)rod(b-d*.18,b,.027*s,.018*s,brass*.72,4);
 }
}
void lantern(V p,float s){
 V base=p-Y*(.13*s);
 rod(base-Y*.14*s,base+Y*.14*s,.10*s,.1*s,ink,10);
 ball(base,{.155f*s,.182f*s,.155f*s},rgb(0xef4b22)*1.34,12,7);
 for(int i=0;i<8;i++){
 float a=tau*i/8;V q=X*co(a)+Z*si(a);
 bend(base-Y*.145*s+q*.094*s,base+q*.206*s,base+Y*.144*s+q*.094*s,.003*s,rust*.75,5);
 }
 for(float k:{-1.f,1.f})line(base+Y*k*.161*s,base+Y*k*.196*s,.089*s,ink,12);
 V t=base-Y*.186*s;
 rod(t,t+V{.042f*si(T*2+p.x),-.17,.02}*s,.012*s,.021*s,rust);
}
void roof(V p,float w,float z,float h,V color,bool fine){
 for(int k:{-1,1}){
 int n=fine?8:4;
 auto corner=[&](float x,float t){return p+V{x*w*.5f,h*(.96f*sq(1.f-t)+.06f*t+.23f*powf(fabs(x),6)*sq(t)),k*t*z*.5f};};
 for(int i=0;i<n;i++){
 float a=i*2.f/n-1,b=a+2.f/n;
 for(int j=0;j<4;j++){
 float v=j*.25;
 quad(corner(a,v),corner(b,v),corner(b,v+.25),corner(a,v+.25),color*rr(.91,1.08));
 }
 line(corner(a,1),corner(b,1),.067,color*.76);
 }
 for(int side:{-1,1})for(int j=0;j<4;j++){
 V a=corner(side,j*.25),b=corner(side,j*.25+.25);
 line(a,b,.064,color*.78);
 quad(a,b,b-Y*.17,a-Y*.17,wood*.7);}
 if(fine)for(float x=-.98;x<1;x+=.24/w){
 for(int j=0;j<3;j++)line(corner(x,j*.333),corner(x,(j+1)*.333),.019,color*1.2,4);}
 }
 line(p+V{-.5f*w,h,0},p+V{.5f*w,h,0},.08,color,8);
 for(float sign:{-1.f,1.f})rod(p+V{sign*.48f*w,h,0},p+V{sign*.55f*w,h+.19f,0},.087,.042,color);
}
void house(V p,float width,float d,float height,bool fine,bool two=false){
 V wall=rgb(0xe2d9bf)*rr(.8,1.04),roofC=ink*rr(.72,1.25);
 box(p+Y*(height*.47),width,height*1.05,d,wall);
 box(p+Y*.14,width+.12,.48,d+.12,stone*.63);
 int floors=two?2:1;float hs=height/floors;
 for(int side:{1,-1}){
 auto q=p+Z*(d*.5*side);
 for(int i=-1;i<=1;i++){
 V post=q+X*(i*(width*.48));
 box(post+Y*(height*.5),.126,height,.14,wood*.61);
 }
 for(int j=0;j<floors;j++){
 V w=q+Y*(hs*j);
 box(w+Y*(hs*.92),width,.18,.16,wood*.54);
 for(float i:{-1.f,1.f}){
 V mid=w+X*(i*width*.245)+Y*(hs*.49);
 float ww=width*.314,hh=hs*.43;
 if(i==1&&j==0){hh=hs*.81;mid.y=p.y+hh*.5;}
 V win=rand01()>.82?rgb(0xfca445)*1.28:ink*.95;
 box(mid,ww,hh,.065,win);
 if(!fine)continue;
 for(float s:{1.f,-1.f}){
 box(mid+Y*s*hh*.5,ww+.15,.085,.13,wood*.7);
 box(mid+X*s*ww*.5,.085,hh,.14,wood*.61);
 }
 for(float t=-ww*.4;t<ww*.45;t+=.157)box(mid+X*t,.035,hh,.11,wood*.55);
 for(float y:{-.24f,.24f})box(mid+Y*(hh*y),ww,.04,.13,wood*.56);
 }
 if(j&&fine){box(w,width+.18,.15,.89,wood*.6);for(int i=0;i<=16;i++)box(w+V{width*(i/16.f-.5f),.34f,.37f*side},.036,.68,.045,wood*.6);box(w+V{0,.69f,.37f*side},width,.052,.056,wood*.6);}
 }
 if(fine)lantern(q+V{width*.36f,hs*.81f,.35f*side},1.47);
 }
 roof(p+Y*height,width+.74,d+1,.62+width*.045,roofC,fine);
}
void tree(V p,float s,bool willow=false){
 unsigned tmp=seed;
 V stem=p+V{.1,1.8,.1}*s;
 V trunk=rgb(0x342d2a);rod(p-Y*.2,stem,.21*s,.142*s,trunk,7);
 int n=willow?11:7;
 for(int j=0;j<n;j++){
 float th=j*2.46,w=rr(.7,1.6)*s;
 V mid=stem+V{co(th)*w*.56f,rr(.3,1.32)*s,si(th)*w*.53f};
 V tip=mid+V{co(th)*w*.77f,rr(.0,.68)*s,si(th)*w*.6f};
 rod(stem-Y*rr(0,.63)*s,mid,.107*s,.069*s,trunk,6);
 rod(mid,tip,.07*s,.024*s,trunk,5);
 V color=mix(rgb(0x163433),rgb(0x788044),rr(.08,.62))*rr(.72,1.13);
 for(int i=0;i<(willow?9:6);i++){
 V o=tip+V{rr(-.72,.72),rr(-.25,.29),rr(-.66,.66)}*s;
 float r=rr(.26,.71)*s;
 ball(o,{r,r*rr(.48,.83),r},color*rr(.82,1.32),6,4);
 if(!willow)continue;
 V a=o;float L=rr(.43,1.62)*s;
 for(int k=0;k<10;k++){
 float t=(k+1)*.1f;
 V b=o+V{.23f*t*si(1.6*T-t+p.x+i*.4)+co(th)*t*.19f,-L*t/s,.16f*t*co(i+T)}*s;
 V shift=X*(s*.014);
 quad(a-shift,b-shift,b+shift,a+shift,color);
 V pet=V{rr(-.131,.132),-.18f,rr(-.13,.136)}*s;
 tri(a-shift*1.5,a+shift*1.5,b+pet,color*rr(.92,1.46));a=b;
 }
 }
 }
 seed=tmp+124;
}
void flock(V p,float s,int n){
 for(int j=0;j<n;j++){
 float f=T*7.35+j*1.6,theta=si(f)*.85f-.13f;
 V b=p+V{h(j+5)*6+T*.98f,si(.7*T+.6*j)*.25f+h(j+28)*1.3f,h(j*3+5)*6}*s;
 float k=s*(.13+.09*h(j*2+9));
 tri(b-X*k,b+X*k*.6+Z*.12*k,b+X*k*.6-Z*.12*k,dark);
 for(float z:{1.f,-1.f}){
 V w=b+V{.06f,si(theta)*.68f,z*co(theta)*.78f}*k;
 V tip=w+V{-.57f,si(theta-.3)*.61f,z*co(theta-.3)*.72f}*k;
 quad(b-X*.43*k,b+X*.35*k,w+X*.34*k,w-X*.22*k,dark);
 tri(w+X*.34*k,w-X*.22*k,tip,dark);
 }
 }
}
void farbank(){
 seed=624;
 for(int i=0;i<30;i++){
 float x=i*5-76,z=rr(-55,-39)+7*co(x*.1f);
 if(abs(x-7)<9)continue;
 V p{x,0,z};ball(p,{6,rr(.7,1.62),5},pine*.84,9,6);
 if(i%3==0)house(p+Y*.62,rr(3.4,5.2),4.7,rr(2.6,4.94),false,true);
 else tree(p,rr(.69,1.84));}
 V p{-12,0,-42};
 for(int j=0;j<6;j++){
 float w=3.6-.37*j;
 box(p+Y*1.08,w,2.34,w,wood*.7);
 roof(p+Y*2.03,w+2,w+2,1.22,ink,false);
 p.y+=1.94;}
 rod(p,p+Y*4,.18,.02,ink);
 for(int i=0;i<19;i++){
 float x=13+rr(0,12);V p{x,0,rr(-39,-22)};
 ball(p,{4.4,rr(.37,.9),3.6},pine*.86,8,5);
 if(i%3==0)house(p+Y*.42,4,4,rr(2.2,3.75),false);else tree(p,rr(.5,1.24));}
}
float streetH(float x){return .54f+max(0.f,(-x-4)*.118f);}
// 先生成整组布景再剔除，确保随机数序列及其余街景不随遮挡变化。
template<class Obstruction>
void village(bool close, Obstruction obstructs){
 seed=40;
 for(int k=0;k<36;k++){
 float x=-4.5f-1.3f*k;
 box({x,streetH(x)-2,2},1.335,3.97,60,stone*.75);
 }
 for(int i=0;i<(close?11:6);i++){
 float x=-7.6f-i*4.6f;
 for(int k:{-1,1}){
 V p{x,streetH(x),2+k*rr(4.70,5.46)};
 const auto first=vs.size();
 if(i==0&&k==1)tree(p-X*.62,1.5,true);
 else if(i==1&&k==-1)tree(p,1.72,true);
 else{
 bool hi=(k>0?i%3:i%2);
 house(p,4.41,rr(4.7,5.62),hi?5.2:3.22,close&&i<7,hi);}
 if(obstructs(p+Y*3,{2.7,3,3.1}))vs.resize(first);}
 }
 for(int j=0;j<12;j++){
 V p{rr(-8,-5.9),.6,rr(-22,-4)};
 const auto first=vs.size();
 if(j%3==0)house(p,4,4,rr(2.6,4.31),false);
 else tree(p,rr(.86,1.31));
 if(obstructs(p+Y*2.5,{2.3,2.5,2.3}))vs.resize(first);}
 if(close){
 for(int j=0;j<84;j++){
 float x=-4.09-j*.39;
 for(int k=0;k<6;k++){
 float z=-.35f+.92f*k;
 box({x,streetH(x)-.067f,z},.383,.13,.915,stone*rr(.64,1.13));
 }
 }
 for(float x=-5;x>-28;x-=2.4)for(float z:{.05f,3.98f}){
 const auto first=vs.size();
 V p{x,streetH(x),z};rod(p,p+Y*.34,.155,.222,wood,9);reed(p+Y*.27,rr(.21,.69),10);
 if(obstructs(p+Y*.66,{.64,.72,.64}))vs.resize(first);}
 }
 for(int j=0;j<26;j++){
 const auto first=vs.size();
 V p{-3.78f,0,rr(-13,.16)};reed(p,rr(.39,1.1),10);
 if(obstructs(p+Y*.9,{.8,.92,.8}))vs.resize(first);}
}
void village(bool close){village(close,[](V,V){return false;});}
void pier(){
 seed=972;
 for(int i=0;i<31;i++){
 float x=-4.145f+i*.213f;box({x,.47f,2},.207,.135,2.01+rr(-.081,.08),wood*rr(.67,1.14));
 for(float z:{1.18f,2.82f})line({x,.53f,z},{x,.54f,z},.013,dark,6);}
 for(float z:{1.15f,2.85f})box({-1,.32f,z},6.65,.20,.13,wood*.53);
 for(float x:{-3.7f,-1.12f,2.12f})for(float z:{1.16f,2.82f}){
 if(cut==23&&z<2)continue; V p{x,0,z};line(p,p+Y*.91,.105,wood*.61,10);for(int k=0;k<4;k++)line(p+Y*(.69+.03*k),p+Y*(.718+.03*k),.115,brass*.61,12);}
}
void streamer(V,float,float,V);
void boat(V p,float yaw,bool cabin=true,bool string=true,float cover=1){
 int b=vs.size();seed=77;
 auto edge=[](float t,float h,float s){
 float q=fabs(t);
 return V{(3.0f+.57f*h)*t,-.1f+.62f*h+.42f*q*q*q,(.57f+.24f*h)*(1-.67f*q*q*q*q)*s};};
 for(int j=0;j<24;j++){
 float a=j/12.f-1,b=a+1/12.f;
 for(float s:{-1.f,1.f}){
 for(int i=0;i<5;i++){
 float h=i*.2f;
 quad(edge(a,h,s),edge(b,h,s),edge(b,h+.2,s),edge(a,h+.2,s),i==3?rust*.87:wood*(.44+.13*i));
 line(edge(a,h,s),edge(b,h,s),.012,ink*.72,4);}
 line(edge(a,1,s),edge(b,1,s),.057,wood*.91,7);
 if(j%3==0)line(edge(a,.46,s),edge(a,1,s),.034,wood*.6,6);}
 float ex=3.37f*(a+b)*.5f;
 box({ex,.357f+.4f*powf(abs((a+b)*.5f),3.f),0},.276,.066,2*edge(a,.71,1).z,wood*rr(.61,.98));
 }
 for(float s:{-1.f,1.f}){
 quad(edge(s,0,-1),edge(s,0,1),edge(s,1,1),edge(s,1,-1),wood*.63);
 line(edge(s,1,-1),edge(s,1,1),.065,wood);
 }
 for(float x:{-2.4f,-1.55f,-.75f,.47f,2.42f})box({x,.597f,0},.305,.077,1.39,wood);
 if(cabin){
 int first=vs.size();
 for(int side:{-1,1})for(float x:{-2.27f,-.49f})line({x,.52f,.67f*side},{x,1.59f,.67f*side},.043,wood*.73);
 auto top=[](float t){return V{0,1.34f+si(t)*.653f,co(t)*.79f};};
 for(int j=0;j<21;j++){
 V a=top(j*pi/21),c=top((j+1)*pi/21);
 quad(a-X*2.49,c-X*2.49,c-X*.27,a-X*.27,rgb(0x544039)*rr(.77,1.24));
 line(a-X*2.49,a-X*.27,.0155,rgb(0x8d6542),5);}
 for(float x:{-2.49f,-2.26f,-1.36f,-.46f,-.27f})hoop({x,1.34f,0},Z*.809,Y*.68,.031,wood*.64,18,0,pi);
 if(cover<1)for(int i=first;i<(int)vs.size();i++){
  auto& v=vs[i];v.p.y=.52f+(v.p.y-.52f)*cover;
  v.n.y/=cover;v.n=norm(v.n);
 }
 lantern({-.44,.52f+.92f*cover,.66},.9);
 }
 if(string){
 line({2.58,.56,.0},{2.58,1.74,0},.038,ink);
 line({2.4,1.7,0},{3.11,1.7,0},.025,wood);streamer({2.58,1.66,0},.73,2.53,rgb(0xcc3427));
 lantern({3.025,1.67,0},.94);}
 transform(b,p,yaw,1,{},.013f*si(T*2.25),.019*si(T*1.67));
}
