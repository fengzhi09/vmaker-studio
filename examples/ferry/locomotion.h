#pragma once
#include "geometry.h"
#include <array>
#include <optional>
#include <vector>

namespace motion {

// 轨迹逐帧采样。位置用米，绕 +Y 旋转用弧度。地表高度相对于给定根节点，甲板使用船内坐标。
struct Space {
    float fps = 30;
    float (*height)(float x) = nullptr;

    float rise(float x, float dx) const {
        return height ? height(x + dx) - height(x) : 0;
    }
};

struct HumanRig {
    float scale, stride;
    V hip{0,.801f,0}, ankle{0,.104f,.132f}, shoulder{0,.48f,.203f};
    float thigh=.386f, shin=.381f, upperArm=.319f, forearm=.326f;
};

inline HumanRig human(int id) {
    if (id == 2) return {.679f, 1.83f};
    if (id == 3) return {.918f, 1.44f};
    return {1.f, 1.83f};
}

struct Gesture {
    V L{}, R{};
    float lean=0, seat=0, reach=0, kneel=0, wave=0;
    bool deck=false;
};

struct HumanKey {
    V root;
    float yaw;
    Gesture gesture{};
    float time=0;
};

struct Side {
    V hip, knee, ankle, shoulder, elbow, wrist;
    float pitch=0;
};

// 人物骨点在未缩放的角色局部空间。下标 0 左侧，1 右侧。
struct HumanFrame {
    V pelvis, shoulders, neck;
    std::array<Side,2> sides{};
    float phase=0, lean=0;

    V spine(float y) const { return pelvis + V{lean*y,y,0}; }
};

inline V joint(V a, V b, V pull, float upper, float lower) {
    V axis=norm(b-a);
    float d=std::max(len(b-a),.001f);
    float along=std::clamp((sq(upper)-sq(lower)+sq(d))/(2*d),.08f,upper);
    V bend=norm(pull-axis*dot(axis,pull));
    return a + axis*along + bend*sqrtf(std::max(0.f,sq(upper)-sq(along)));
}

struct Step {
    float phase=0, run=0, weight=0;
    std::array<V,2> offsets{};
    std::array<float,2> pitch{};
};

inline HumanFrame pose(const HumanRig& rig, const HumanKey& key, Step step) {
    const Gesture& a=key.gesture;
    float t=key.time, moving=step.weight*(1-std::max(a.seat,a.kneel));
    HumanFrame body;
    body.phase=step.phase*tau;
    body.pelvis=rig.hip;
    body.pelvis.y+=.006f*si(2*t)-std::max(a.seat*(a.deck?.69f:.235f),a.kneel*.44f);
    body.pelvis.y+=moving*mix(.014f,.061f,step.run)*sq(si(body.phase));
    body.lean=a.lean+.012f*co(2.5f*t)+moving*mix(.04f,.19f,step.run);
    for (int i=0;i<2;i++) {
        auto& leg=body.sides[i];
        float k=i?1.f:-1.f;
        V rest{rig.ankle.x,rig.ankle.y,k*rig.ankle.z};
        leg.ankle=rest+step.offsets[i]*(1-std::max(a.seat,a.kneel));
        leg.pitch=step.pitch[i];
        if (a.seat>0) leg.ankle+=(a.deck?V{.54,.02,0}:V{.398,-.02,0})*a.seat;
        if (a.kneel>0) leg.ankle=mix(leg.ankle,V{i?.39f:-.18f,.104f,k*.148f},a.kneel);
        if (moving>0) {
            V reach=leg.ankle-body.pelvis-Z*(k*.101f);
            float height=sqrtf(std::max(0.f,sq(rig.thigh+rig.shin)-sq(reach.x)-sq(reach.z)));
            body.pelvis.y=std::min(body.pelvis.y,leg.ankle.y+height);
        }
    }
    body.shoulders=body.spine(rig.shoulder.y+.009f*si(t*2.2f));
    body.neck=body.spine(.609f);
    for (int i=0;i<2;i++) {
        auto& side=body.sides[i];
        float k=i?1.f:-1.f;
        side.hip=body.pelvis+Z*(k*.101f);
        side.knee=joint(side.hip,side.ankle,X+Y*(a.deck?a.seat:0)+Z*(k*.085f),rig.thigh,rig.shin);
        if (!i && a.kneel>0) side.knee=mix(side.knee,V{.20,.094,-.14},a.kneel);
        side.shoulder=body.shoulders+Z*(k*rig.shoulder.z)+X*rig.shoulder.x;
        V goal=i?a.R:a.L;
        if (len(goal)<.001f) {
            // 用两脚的实际前后关系驱动对侧腕，转弯和倒退也不会把同侧手脚一起送出。
            float swing=(body.sides[1-i].ankle.x-side.ankle.x)*.5f;
            float x=.092f+std::clamp(swing*mix(.84f,1.08f,step.run),-.38f,.38f);
            float reach=mix(.628f,.50f,moving*step.run);
            goal={x,-sqrtf(sq(reach)-sq(x)-sq(.061f)),k*.061f};
            if (a.seat) goal=mix(goal,V{.365f,-.417f,-.117f*k},a.seat);
        }
        if (a.reach>0) goal=mix(goal,V{.517f,-.11f,-.113f*k},a.reach);
        if (i && a.wave>0) {
            V up{.23,.44,.24f+.16f*si(t*8)};
            goal=mix(goal,up,a.wave)+X*((.33f-.21f*a.reach)*si(pi*a.wave));
        }
        side.wrist=side.shoulder+goal;
        side.elbow=joint(side.shoulder,side.wrist,V{-.8,-1.f,k*.38f},rig.upperArm,rig.forearm);
    }
    return body;
}

inline float yawDelta(float from,float to) { return remainderf(to-from,tau); }

struct BikeRig {
    float radius=.339f, halfBase=.56f;
    V hub(int i) const { return {i?halfBase:-halfBase,radius,0}; }
};

struct BikeKey {
    V root;
    std::optional<float> yaw;
};

struct BikeFrame {
    V root;
    float yaw, tilt, spin;

    V world(V local) const { return root+rot(rot(local,tilt,Z),yaw); }
};

inline std::vector<BikeFrame> solve(BikeRig rig, Space space, const std::vector<BikeKey>& path, float distance=0) {
    std::vector<BikeFrame> frames;
    frames.reserve(path.size());
    float yaw=0;
    for (size_t i=1;i<path.size();++i) {
        V d=path[i].root-path[i-1].root;
        if (hypotf(d.x,d.z)>1e-6f) { yaw=atan2f(-d.z,d.x); break; }
    }
    for (size_t i=0;i<path.size();++i) {
        V root=path[i].root;
        V d=path[std::min(i+1,path.size()-1)].root-path[i?i-1:0].root;
        if (hypotf(d.x,d.z)>1e-6f) yaw=atan2f(-d.z,d.x);
        if (path[i].yaw) yaw=*path[i].yaw;
        float dx=rig.halfBase*co(yaw);
        float tilt=atan2f(space.rise(root.x-dx,2*dx),2*rig.halfBase);
        if (i) {
            const auto& prev=frames.back();
            float heading=prev.yaw+yawDelta(prev.yaw,yaw)*.5f;
            V forward=rot(rot(X,(tilt+prev.tilt)*.5f,Z),heading);
            distance+=dot(root-prev.root,forward);
        }
        frames.push_back({root,yaw,tilt,-distance/rig.radius});
    }
    return frames;
}

// 以路程为自变量。相邻支撑点左右交替，支撑期一直采同一个落点，首尾两脚都收回根节点。
template<class Anchor>
Step strideAt(float distance, float step, float total, float run, Anchor anchor) {
    Step result;
    result.phase=distance/(2*step);
    result.run=run;
    float support=std::min(.5f*step,.275f);
    result.weight=sm(0,step*.6f,std::min(distance,total-distance));
    for (int i=0;i<2;i++) {
        float last=(floorf((distance/step-i)*.5f)*2+i)*step;
        float next=last+2*step;
        float start=std::max(0.f,last+support), end=std::min(total,next-support);
        float p=sat((distance-start)/(end-start));
        // 摆动脚沿根轨迹取样。直接在两次落点间连直线，急转弯时会抄近路穿过另一条腿。
        float a=std::clamp(last,0.f,total), b=std::clamp(next,0.f,total);
        float lift=sq(si(pi*p))*mix(.11f,.29f,run)*sat((b-a)/.9f);
        result.offsets[i]=anchor(std::min(total,mix(a,b,sm(0,1,p))),i)+Y*lift;
        result.pitch[i]=-lift*1.85f;
    }
    return result;
}

inline std::vector<HumanFrame> solve(const HumanRig& rig, Space space, const std::vector<HumanKey>& path) {
    std::vector<HumanFrame> result(path.size());
    std::vector<float> distance(path.size());
    size_t first=0;
    while (first<path.size()) {
        size_t last=first;
        distance[first]=0;
        while (last+1<path.size()) {
            V d=path[last+1].root-path[last].root;
            float advance=hypotf(d.x,d.z)/rig.scale;
            if (advance<1e-6f) break;
            distance[last+1]=distance[last]+advance;
            ++last;
        }
        float total=distance[last];
        float speed=total*space.fps/std::max<size_t>(1,last-first);
        float run=sm(1.45f,2.65f,speed);
        float length=mix(.55f,rig.stride*.5f,run);
        float step=total/std::max(1.f,roundf(total/length));
        for (size_t j=first;j<=last;j++) {
            const auto& key=path[j];
            auto anchor=[&](float at,int side) {
                auto it=std::lower_bound(distance.begin()+first,distance.begin()+last+1,at);
                size_t hi=it-distance.begin(), lo=hi>first?hi-1:first;
                float p=hi==lo?0:(at-distance[lo])/(distance[hi]-distance[lo]);
                float yaw=path[lo].yaw+p*yawDelta(path[lo].yaw,path[hi].yaw);
                V sideOffset=Z*((side?1.f:-1.f)*rig.ankle.z);
                V target=mix(path[lo].root,path[hi].root,p)+rot(sideOffset,yaw)*rig.scale;
                V offset=rot(target-key.root,-key.yaw)/rig.scale-sideOffset;
                offset.y=space.rise(key.root.x,target.x-key.root.x)/rig.scale;
                return offset;
            };
            Step gait;
            if (total>0) gait=strideAt(distance[j],step,total,run,anchor);
            for (int i=0;i<2;i++) {
                V& ankle=gait.offsets[i];
                float side=i?1.f:-1.f;
                V sideOffset=Z*(side*rig.ankle.z);
                // 转向快于换脚时，至少为同侧鞋底留出半个鞋宽。
                ankle.z=side*std::max(side*ankle.z,.075f-rig.ankle.z);
                float dx=rot(ankle+sideOffset,key.yaw).x*rig.scale;
                float slope=space.rise(key.root.x+dx,.1f*co(key.yaw))/.1f;
                gait.pitch[i]+=atanf(slope);
                ankle.y=std::max(ankle.y,space.rise(key.root.x,dx)/rig.scale);
            }
            result[j]=pose(rig,key,gait);
        }
        first=last+1;
    }
    return result;
}

// 原渡口样片直接传入周期，没有镜头轨迹表。
inline HumanFrame fromPhase(const HumanRig& rig, const HumanKey& key, float phase) {
    Step step;
    if (phase!=0) {
        float distance=(2+fract(phase))*rig.stride;
        step=strideAt(distance,rig.stride*.5f,5*rig.stride,1,[&](float at,int) {
            return X*(at-distance);
        });
        if (key.root.x<-4.05f) for (auto& foot:step.offsets) foot.y-=.113f*foot.x;
    }
    return pose(rig,key,step);
}
} // namespace motion
