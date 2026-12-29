void railway(float m){
 for(int i=-8;i<=8;i++){
  float x=6*i;
  box({x,1.74,0},.63,5,.65,ink);
  box({x,3.3,0},.81,.46,3.39,ink);
  box({x,4.07,0},6,.20,3.4,wood*.63);
  for(float s:{-1.f,1.f}){
   V a{x,3.44f,s*1.36f};
   box(a,6.05,.15,.14,ink);
   for(int j=-3;j<3;j++){
    V b=a+X*j;
    line(b,b+X+Y*.67,.067,dark,5);line(b+Y*.67,b+X,.063,ink,5);}
   V p={x,4.33f,s*.81f};box(p,6,.16,.08,dark);
  }
  for(int j=0;j<8;j++)box({x+(j-4)*.75f,4.19,0},.24,.13,2.41,ink);
 }
 float x0=-14+9.85*m;
 for(int j=0;j<7;j++){
 V p{x0-j*9.61f,4.98,0};
 if(p.x<-57||p.x>44)continue;
 V olive=rgb(0x24594c);
 for(float d:{-1.f,1.f}){
  for(float dx:{-1.f,1.f}){
   V o=p+X*(3.08f*d+dx*.48)-Y*.206;
   line(o-Z*.97,o+Z*.97,.355,ink,16);
   for(float s:{-1.f,1.f}){
   V mid=o+Z*s*.99;hoop(mid,X*.256,Y*.256,.031,stone,12);
   line(mid,mid+rot(Y*.248,-x0*2.82,Z),.038,brass,7);}}
 }
 box(p+Y*.18,9.27,.33,2.16,dark);
 box(p+Y*1.42,9.30,2.29,2.47,olive);
 box(p+Y*.87,9.32,.11,2.49,brass);
 box(p+Y*2.62,9.31,.19,2.29,ink);
 for(float s:{-1.f,1.f})for(int k=0;k<9;k++){
 V q=p+V{(k-4)*.97f,1.71f,s*1.239f};
 box(q,.81,.94,.041,ink);
 box(q+Z*s*.027,.745,.836,.028,lamp*.53);
 box(q+Z*s*.06,.043,.823,.025,ink);}
 if(j==0){
  for(float s:{-1.f,1.f}){
   V q=p+X*4.659+Z*s*.51;
   box(q+Y*1.66,.055,.84,.94,ink);
   line(q+Y*.70,q+Y*.70+X*.1,.156,lamp,16);
  }
  for(int k=0;k<4;k++)box(p+Y*2.78-X*k,.6,.22,1.1,dark);}
 }
}
