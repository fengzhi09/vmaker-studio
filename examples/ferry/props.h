
void steamP(V base,float intensity=1){vapor=base;steam=intensity;}
void fingers(V p,V wrist,float yaw,float grip,float size,V sleeve,float tilt=0){
 int start=vs.size();V f=skin;
 ball({-.034f,0,0},{.078,.033,.056},f,16,10);
 for(int i=0;i<4;i++){
  float z=(i-1.5f)*.025f;
  float L=.047f-.005f*abs(1-i);
  V a{.004f,0,z},b=a+V{L,-.009f,z*.11f};
  V c=b+V{.034f*co(grip),-.034f*si(grip),0};
  V d=c+V{.024f*co(1.8*grip),-.024f*si(1.8*grip),0};
  line(a,b,.015,f,10);line(b,c,.014,f,10);line(c,d,.013,f,10);
  dotball(b,.015,f);dotball(c,.014,f);dotball(d,.013,f);
  ball(mix(c,d,.65)+V{.012f*si(1.8*grip),.012f*co(1.8*grip),0},{.009,.003,.008},white*.78,8,4,-1.8*grip,Z);
 }
 V a{-.046f,-.011f,.04f},b{-.012f,-.037f,.069f},c{.032f,-.064f,.059f};
 line(a,b,.021,f,10);line(b,c,.017,f,10);dotball(c,.017,f);
 transform(start,p,yaw,size,{},tilt);
 V end=p+rot(rot(-X*.078,tilt,Z)*size,yaw);
 line(end,mix(end,wrist,.42),.036*size,f,11);
 rod(mix(end,wrist,.23),wrist,.058*size,.079*size,sleeve,12);
 line(mix(end,wrist,.22),mix(end,wrist,.30),.06*size,sleeve*1.35,10);
}
void cup(float moment,bool old){
 V enamel=rgb(0x175958),rim=rgb(0xc69b65),top{0,.226,0};
 seed=42;
 for(int i=-5;i<=5;i++){
 box({.12f*i,-.036f,0},.118f,.072f,1.1f,wood*rr(.58,1.03));
 for(int j=0;j<20;j++){
 float x=.12f*i+rr(-.057,.057),z=rr(-.53,.53);
 tri({x,.0003f,z},{x+.001f,.0003f,z},{x+.002f,.0003f,z+rr(.03,.23)},wood*.48);}
 }
 rod(Y*.004,Y*.192,.088,.086,enamel,52);
 for(int j=0;j<3;j++)line(Y*(.015+j*.004),Y*(.017+j*.004),.088,rim,48);
 line(Y*.189,Y*.197,.088,rim,52);
 line(Y*.198,Y*.219,.077,enamel*.66,48);
 hoop(Y*.219,X*.075,Z*.075,.0035,rim,48);
 line(Y*.219,Y*.220,.073,rgb(0x795025),48);
 for(int k=0;k<5;k++){
 float a=tau*k/5+moment*.49;
 V p={.043f*co(a),.221f,.036f*si(a)};
 petal(p,p+rot(X*.028,a+.7),rot(Z*.006,a+.7),pine*1.44);
 }
 for(float y:{.123f,.11f,.097f})hoop({0,y,0},X*.087,Z*.087,.0012,rim,44,.88,1.42);
 float turn=sm(.25,1.48,moment),lift=sm(1.27,2.28,moment),away=sm(1.96,3.68,moment);
 V q=top+V{.27f*away,.016f+.01f*turn+.14f*lift-.36f*away,.041f*away};
 int b=vs.size();
 line(-Y*.029,Y*.027,.091,enamel,48);line(Y*.026,Y*.031,.086,enamel*1.12,52);
 for(int j=0;j<40;j++){
 V a=rot(X*.091,j*tau/40);line(a-Y*.011,a+Y*.016,.0011,enamel*1.36,5);}
 line(-Y*.029,-Y*.022,.092,rim,42);
 transform(b,q,-turn*1.8,1,{},-.13*lift*(1-away));
 if(moment<4.48){
 float r=sm(3.62,4.32,moment);
 fingers(q+V{.035f+.39f*r,.048f+.09f*r,.016f},q+V{.41f+.42f*r,.208f,-.14f},3.26f+turn*.37f,1.41,1,old?navy:rgb(0xd2cfb5),-.09);
 }
 steamP(top,lift);
}
void clockface(float local){
 V face=rgb(0xf8d18c);
 box({0,-1.25,-.43},2.14,5,.74,wood*.52);
 line(-Z*.13,Z*.05,1.02,brass,72);
 line(Z*.05,Z*.062,.93,face,72);
 hoop(Z*.066,X*.87,Y*.87,.011,wood,66);
 for(int j=0;j<60;j++){
 V p=rot(Y,j*tau/60,Z);
 line(p*(j%5?.795:.696)+Z*.069,p*.834+Z*.069,j%5?.005:.015,ink,6);}
 for(int j=0;j<3;j++){
 float angle=j==0?3.66519f:j==1?-.008f+.008f*sm(0,1,local):(.10472f*(floor(local)+sm(.83,.96,fract(local))-1));
 V p=rot(Y,-angle,Z);line(p*-.116+Z*(.079+j*.024),p*(j==0?.46:j==1?.67:.83)+Z*(.079+j*.024),j==2?.009:.029,j==2?rust:ink,9);}
 line(Z*.078,Z*.174,.058,brass,20);
}
void basket(V p,float scale=1){
 int b=vs.size();V wicker=rgb(0xb67a3b);
 rod(Y*.0,Y*.245,.196,.269,wicker,22);
 for(int i=0;i<=9;i++)hoop(Y*(i*.025),X*(.2+.007*i),Z*(.2+.007*i),.009,i%2?brass:wicker*.73,26);
 for(int i=0;i<26;i++){V q=rot(X,i*tau/26);line(q*.198,q*.271+Y*.25,.009,wicker*.86,6);}
 for(int j=0;j<8;j++){
 V center=j?rot(X*.179,j*tau/7)+Y*.25:Y*.27;
 ball(center,{.083,.066,.083},white,12);
 for(int k=0;k<7;k++)rod(center+rot(X*.051,tau*k/7)+Y*.034,center+Y*.072,.018,.013,white*.92,6);}
 hoop(Y*.22,X*.266,Y*.299,.018,wicker*.85,26,0,pi);
 transform(b,p,.25,scale);
}
void cycle(const motion::BikeRig& rig,const motion::BikeFrame& frame,bool carry=true){
 int b=vs.size();
 V rear=rig.hub(0),front=rig.hub(1),saddle{-.225,.892,0},pedal{-.048,.303,0},fork{.427,.81,0},handle{.33,1.066,0};
 V chrome=rgb(0xa38b73);
 for(auto hub:{rear,front}){
 hoop(hub,X*.318,Y*.318,.026,dark*.73,52);
 hoop(hub,X*.294,Y*.294,.009,chrome,52);
 for(int k=0;k<18;k++)line(hub,hub+rot(X*.296,k*tau/18+frame.spin,Z),.0027,chrome*.87,4);
 dotball(hub+rot(X*.255,frame.spin,Z),.021,brass,8);
 line(hub-Z*.04,hub+Z*.04,.034,chrome,8);}
 for(auto ab:vector<pair<V,V>>{{rear,saddle},{rear,pedal},{pedal,saddle},{pedal,fork},{saddle,fork},{front,fork},{fork,handle}})line(ab.first,ab.second,.023,ink,9);
 hoop(pedal+Z*.045,X*.084,Y*.084,.011,chrome,26);
 line(pedal+Z*.04,pedal+Z*.054,.032,ink);
 bend(rear+Z*.04,(rear+pedal)*.5-Y*.28+Z*.05,pedal+Z*.05,.006,ink,18);
 line(handle-Z*.28,handle+Z*.28,.016,chrome);
 for(float s:{-1.f,1.f})line(handle+Z*s*.20,handle+Z*s*.32,.025,ink);
 ball(handle+Z*.164+Y*.044,{.046,.029,.046},brass,16,7);
 ball(saddle+Y*.044,{.123,.036,.08},wood,10);if(carry)basket({.665,.73,0},.827);
 transform(b,frame.root,frame.yaw,1,{},frame.tilt);
}
void cycle(V p,float dist,bool carry=true){
 motion::BikeRig rig;
 cycle(rig,{p,0,0,-dist/rig.radius},carry);
}
void bell(float m){
 V gold=rgb(0xf2b855);line(-Z,Z,.035,dark,24);
 line(-Z*.22,-Z*.08,.041,wood,20);
 line(Y*.027,Y*.068,.032,ink,16);
 float kick=0;for(float n:{1.53f,2.025f})if(m>n)kick+=si((m-n)*65)*exp(-(m-n)*12);
 V p=Y*.096+X*(.007*kick);ball(p,{.096,.071,.096},gold,44,16);
 line(p-Y*.022,p-Y*.014,.098,brass*.76,40);
 line(p+Y*.065,p+Y*.080,.019,ink,12);
 line(p+Y*.077,p+Y*.082,.021,gold,12);
 V q=V{-.132f,.066f+.03f*kick,.04f};
 line(Y*.044,q,.008,dark,8);dotball(q,.024,ink,14);
 for(float side:{-1.f,1.f}){
 float r=m-.1f-side*.03f;if(r>.9f)for(float n:{1.53f,2.025f}){
 float t=r-n;if(t<=0||t>.57)continue;
 float size=.121f+t*.22f;
 hoop(p+X*side*size,X*(side*.034),Y*.066,.0022*(1-t/.57),lamp*.78,14,-1.32,1.32);}}
}
