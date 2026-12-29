#define GL_GLEXT_PROTOTYPES
#include <EGL/egl.h>
#include <EGL/eglext.h>
#include <GL/gl.h>
#include <GL/glext.h>
#include <cstdio>
#include <cstdlib>
void initGL(){
 EGLDeviceEXT dev[12];EGLint n=0;
 auto devices=(PFNEGLQUERYDEVICESEXTPROC)eglGetProcAddress("eglQueryDevicesEXT");
 auto disp=(PFNEGLGETPLATFORMDISPLAYEXTPROC)eglGetProcAddress("eglGetPlatformDisplayEXT");
 devices(12,dev,&n);
 for(int i=0;i<n;i++){
 EGLDisplay d=disp(EGL_PLATFORM_DEVICE_EXT,dev[i],nullptr);
 if(!eglInitialize(d,nullptr,nullptr)) continue;
 eglBindAPI(EGL_OPENGL_API);
 EGLint setup[]={EGL_SURFACE_TYPE,EGL_PBUFFER_BIT,EGL_RENDERABLE_TYPE,EGL_OPENGL_BIT,EGL_RED_SIZE,8,EGL_GREEN_SIZE,8,EGL_BLUE_SIZE,8,EGL_NONE};
 EGLConfig cfg; EGLint count;
 if(!eglChooseConfig(d,setup,&cfg,1,&count)||count==0)continue;
 EGLint attr[]={EGL_CONTEXT_MAJOR_VERSION,4,EGL_CONTEXT_MINOR_VERSION,5,EGL_CONTEXT_OPENGL_PROFILE_MASK,EGL_CONTEXT_OPENGL_CORE_PROFILE_BIT,EGL_NONE};
 EGLContext c=eglCreateContext(d,cfg,EGL_NO_CONTEXT,attr);
 EGLint dim[]={EGL_WIDTH,8,EGL_HEIGHT,8,EGL_NONE};
 if(!c)continue;
 EGLSurface s=eglCreatePbufferSurface(d,cfg,dim);
 if(!eglMakeCurrent(d,s,s,c))continue;
 fprintf(stderr,"%s %s\n",glGetString(GL_RENDERER),glGetString(GL_VERSION));
 return;
 }
 exit(2);
}
