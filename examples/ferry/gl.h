int W,H; GLuint vao,vbo,mirrorF,mainF,finF,shadF,tex[10],sv,sky,flat,post,lightP;
vector<unsigned char> pixels;
string readfile(string f){ifstream s(f);return string(istreambuf_iterator<char>(s),{});}
GLuint prog(string v,string f){
 auto sh=[](int kind,string s){
 GLuint a=glCreateShader(kind);string str="#version 450\n"+readfile("common.glsl")+readfile(s);const char*p=str.c_str();glShaderSource(a,1,&p,nullptr);glCompileShader(a);int r;glGetShaderiv(a,GL_COMPILE_STATUS,&r);
 if(!r){char msg[16384];glGetShaderInfoLog(a,sizeof(msg),0,msg);cerr<<s<<": "<<msg<<endl;exit(2);}return a;};
 auto P=glCreateProgram();glAttachShader(P,sh(GL_VERTEX_SHADER,v));glAttachShader(P,sh(GL_FRAGMENT_SHADER,f));glLinkProgram(P);int ok;glGetProgramiv(P,GL_LINK_STATUS,&ok);if(!ok){char msg[4096];glGetProgramInfoLog(P,sizeof(msg),0,msg);cerr<<msg;exit(3);}return P;
}
void target(GLuint &fb,int idx,int w,int hh,bool sh=false,bool last=false){
 glGenFramebuffers(1,&fb);glBindFramebuffer(GL_FRAMEBUFFER,fb);
 for(int i=sh?1:0;i<=(last?0:1);i++){
 glActiveTexture(GL_TEXTURE0+idx+i);glBindTexture(GL_TEXTURE_2D,tex[idx+i]);
 glTexStorage2D(GL_TEXTURE_2D,1,i?GL_DEPTH_COMPONENT32F:(last?GL_RGBA8:GL_RGBA16F),w,hh);
 for(auto a:{GL_TEXTURE_MIN_FILTER,GL_TEXTURE_MAG_FILTER})glTexParameteri(GL_TEXTURE_2D,a,GL_LINEAR);
 for(auto a:{GL_TEXTURE_WRAP_S,GL_TEXTURE_WRAP_T})glTexParameteri(GL_TEXTURE_2D,a,GL_CLAMP_TO_EDGE);
 glFramebufferTexture2D(GL_FRAMEBUFFER,i?GL_DEPTH_ATTACHMENT:GL_COLOR_ATTACHMENT0,GL_TEXTURE_2D,tex[idx+i],0);}
 if(sh){glDrawBuffer(GL_NONE);glReadBuffer(GL_NONE);}
 if(glCheckFramebufferStatus(GL_FRAMEBUFFER)!=GL_FRAMEBUFFER_COMPLETE)exit(7);
}
const int shW=2048;
void setup(int w,int hh){
 W=w;H=hh;pixels.resize(W*H*3);glGenVertexArrays(1,&vao);glBindVertexArray(vao);glGenBuffers(1,&vbo);glBindBuffer(GL_ARRAY_BUFFER,vbo);
 for(int i=0;i<3;i++){glEnableVertexAttribArray(i);glVertexAttribPointer(i,3,GL_FLOAT,GL_FALSE,sizeof(Vert),(void*)(long)(i*12));}
 glGenTextures(10,tex);target(mirrorF,0,W,H);target(mainF,2,W,H);target(finF,4,W,H,false,true);target(shadF,5,shW,shW,true);
 sv=prog("solid.vert","solid.frag");sky=prog("flat.vert","sky.frag");post=prog("flat.vert","post.frag");lightP=prog("shadow.vert","shadow.frag");glPixelStorei(GL_PACK_ALIGNMENT,1);
}
void set(GLuint p,bool mirrored=false){
 glUseProgram(p);
 auto uni=[&](const char*s,V v){glUniform3f(glGetUniformLocation(p,s),v.x,v.y,v.z);};
 auto val=[&](const char*s,float v){glUniform1f(glGetUniformLocation(p,s),v);};
 V view=norm(look-eye),rt=rot(norm(cross(view,Y)),roll,view);
 uni("eye",eye);uni("vapor",vapor);val("steam",steam);uni("sundir",norm(light));uni("forward",view);uni("rightv",rt);uni("up",cross(rt,view));uni("aim",look);uni("ring",ring);uni("wake",foam);uni("res",{float(W),float(H),float(shW)});
 val("focal",1/tanf(fov*pi/360));val("mir",mirrored?-1:1);val("time",T);val("density",atm);val("heat",heat);val("fplane",focus>0?focus:len(eye-look));val("aperture",blur);val("span",span);val("fade",fade);val("sea",sea);
}
void render(){
 glBufferData(GL_ARRAY_BUFFER,sizeof(Vert)*vs.size(),vs.data(),GL_STREAM_DRAW);
 glBindFramebuffer(GL_FRAMEBUFFER,shadF);glViewport(0,0,shW,shW);glClear(GL_DEPTH_BUFFER_BIT);glEnable(GL_DEPTH_TEST);set(lightP);glDrawArrays(GL_TRIANGLES,0,vs.size());
 glViewport(0,0,W,H);
 for(bool m:{true,false}){
 if(m&&sea<0)continue;
 glBindFramebuffer(GL_FRAMEBUFFER,m?mirrorF:mainF);glClear(GL_DEPTH_BUFFER_BIT);
 glDisable(GL_DEPTH_TEST);set(sky,m);glDrawArrays(GL_TRIANGLES,0,3);
 glEnable(GL_DEPTH_TEST);set(sv,m);glDrawArrays(GL_TRIANGLES,0,vs.size());
 }
 glBindFramebuffer(GL_FRAMEBUFFER,finF);glDisable(GL_DEPTH_TEST);set(post);glDrawArrays(GL_TRIANGLES,0,3);
 glReadPixels(0,0,W,H,GL_RGB,GL_UNSIGNED_BYTE,pixels.data());
 auto e=glGetError();if(e){cerr<<"GL "<<e;exit(4);}
 if(fwrite(pixels.data(),1,pixels.size(),stdout)!=pixels.size())exit(5);
}
