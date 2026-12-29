#include "locomotion.h"
#include <cassert>

using namespace motion;

void gait(int id, float speed, int turnFrames) {
    auto rig=human(id);
    std::vector<HumanKey> path;
    V root{};
    for (int i=0;i<150;++i) {
        float yaw=turnFrames?pi*sm(50,50+turnFrames,i):0;
        path.push_back({root,yaw,{},i/30.f});
        if (i<120) root+=rot(X,yaw)*(speed/30.f);
    }
    auto frames=solve(rig,{},path);
    assert(frames.size()==path.size());
    int leftLeads=0, rightLeads=0, planted=0;
    for (size_t i=0;i<frames.size();++i) {
        auto& sides=frames[i].sides;
        float dx=sides[1].ankle.x-sides[0].ankle.x;
        if (std::abs(dx)>.001f) {
            assert((sides[1].wrist.x-sides[0].wrist.x)*dx<0);
            if (dx>0) ++rightLeads;
            else ++leftLeads;
        }
        assert(sides[1].ankle.z-sides[0].ankle.z>=.149f);
        for (int k=0;k<2;++k) {
            auto& s=sides[k];
            assert(std::abs(len(s.knee-s.ankle)-rig.shin)<.0001f);
            assert(s.ankle.y>=rig.ankle.y-.0001f);
            if (i>=120) {
                assert(std::abs(s.ankle.y-rig.ankle.y)<.0001f);
                assert(std::abs(s.ankle.x)<.0001f);
                assert(std::abs(sides[0].wrist.x-sides[1].wrist.x)<.0001f);
            }
            if (i==0 || i>=120 || turnFrames) continue;
            auto prev=frames[i-1].sides[k].ankle;
            if (s.ankle.y==rig.ankle.y && prev.y==rig.ankle.y) {
                V delta=path[i].root-path[i-1].root+(s.ankle-prev)*rig.scale;
                assert(len(delta)<.0001f);
                ++planted;
            }
        }
    }
    assert(leftLeads>0 && rightLeads>0);
    if (!turnFrames) assert(planted>0);
}

int main() {
    for (int id:{0,1,2,3,4}) {
        gait(id,1.2f,0);
        gait(id,3.2f,0);
        gait(id,1.8f,5);
    }
    std::vector<HumanKey> poses(3);
    poses[0].gesture.seat=1;
    poses[1].gesture.kneel=1;
    poses[2].gesture.wave=1;
    auto body=solve(human(2),{},poses);
    assert(body[0].pelvis.y<body[2].pelvis.y && body[0].sides[0].ankle.x>.3f);
    assert(body[1].sides[0].knee.y<.1f);
    assert(body[2].sides[1].wrist.y>body[2].sides[1].shoulder.y);

    BikeRig rig;
    auto bike=solve(rig,{},{{{},0},{X,0},{X,0},{X+Z,0},{Z,0}});
    assert(std::abs(bike[1].spin+1/rig.radius)<.0001f);
    assert(bike[2].spin==bike[1].spin && bike[3].spin==bike[2].spin);
    assert(std::abs(bike[4].spin)<.0001f);
    auto forward=solve(rig,{},{{{},{}},{{},{}},{Z,{}}});
    for (const auto& frame:forward) {
        auto rear=frame.world(rig.hub(0)), front=frame.world(rig.hub(1));
        assert(std::abs(front.z-rear.z-2*rig.halfBase)<.0001f);
        assert(std::abs(front.y-rig.radius)<.0001f);
    }
    assert(std::abs(forward.back().spin+1/rig.radius)<.0001f);
}
