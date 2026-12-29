#define VMAKER_ASSETS_ONLY
#include "art.cpp"
#include <array>
#include <limits>
#include <map>
#include <sstream>
#include <variant>

const float degree = pi / 180;
struct Vessel {
    V center;
    float yaw;
};

struct Sight {
    V from, to;

    bool crosses(V center, V half, float until=1.f) const {
        V p=from-center, d=to-from;
        float near=0.f, far=until;
        auto axis=[&](float x, float dx, float radius) {
            if (fabsf(dx)<1e-6f) return fabsf(x)<=radius;
            float a=(-radius-x)/dx, b=(radius-x)/dx;
            near=max(near,min(a,b));
            far=min(far,max(a,b));
            return near<=far;
        };
        return axis(p.x,d.x,half.x) && axis(p.y,d.y,half.y) && axis(p.z,d.z,half.z);
    }
};

struct Visibility {
    vector<Sight> path;
    vector<float> covers;
    map<array<float, 6>, bool> hidden;

    bool blocks(V center, V half) {
        const array<float, 6> box{center.x, center.y, center.z, half.x, half.y, half.z};
        auto [entry, added] = hidden.try_emplace(box, false);
        if (added) {
            entry->second = any_of(path.begin(), path.end(), [&](const Sight& view) {
                return view.crosses(center, half + V{.45, .35, .45});
            });
        }
        return entry->second;
    }
};

float deckHeight(float x) {
    return .39f + .4f * powf(fabsf(x) / 3.37f, 3);
}

V footPosition(const float* v, bool deck) {
    if (!deck) return {v[1], v[2], v[3]};
    return {v[1], deckHeight(v[1]), v[2]};
}

Vessel vessel(const float* v) {
    return {{v[0], .021f * si(2.18f * T) + .014f * si(.9f * T), v[1]}, -degree * v[2]};
}

bool inView(V point) {
    V forward = norm(look - eye), right = norm(cross(forward, Y));
    V delta = point - eye;
    float height = dot(delta, forward) * tanf(fov * pi / 360);
    return height > 0 && fabsf(dot(delta, right)) < height * (16.f/9) + .18f &&
        fabsf(dot(delta, cross(right, forward))) < height + .38f;
}

V chest(const float* v, const Vessel* ship) {
    const float* pose = v + (ship ? 3 : 4);
    const float height = v[0]==2 ? .91f : v[0]==3 ? 1.15f : 1.28f;
    const float seat = ship ? .69f : .23f;
    V at = footPosition(v, ship != nullptr);
    at.y += height - max(seat*sat(pose[8]),.44f*sat(pose[11]));
    return ship ? ship->center + rot(at,ship->yaw) : at;
}

bool blockedRoof(const Vessel& ship, V actor) {
    const Sight view{rot(eye-ship.center,-ship.yaw), rot(actor-ship.center,-ship.yaw)};
    return view.crosses({-1.38,1.66,0},{1.15,.47,.79},.96f);
}

struct Draw {
    string op;
    float v[17]{};
    int count=0;
    variant<monostate,motion::HumanFrame,motion::BikeFrame> body;
};

// 同一段共用整条机位路径。船按每帧的绘制顺序对应，避免切换遮挡时屋墙闪现、篷顶跳变。
void preview(const vector<Draw>& frame, Visibility& scene) {
    scene.path.push_back({eye, look});
    vector<V> targets;
    vector<Vessel> boats;
    for (const auto& step : frame) {
        const float* v = step.v;
        if (step.op=="boat") {
            boats.push_back(vessel(v));
        } else if (step.op=="actor" || step.op=="deck") {
            if (step.op == "deck" && boats.empty()) exit(6);
            V target = chest(v, step.op == "deck" ? &boats.back() : nullptr);
            if (!inView(target)) continue;
            targets.push_back(target);
            scene.path.push_back({eye, target});
        }
    }
    auto& covers = scene.covers;
    if (covers.size() < boats.size()) covers.resize(boats.size(), 1.f);
    for (size_t i=0;i<boats.size();++i) {
        for (V actor : targets) if (blockedRoof(boats[i], actor)) covers[i]=.56f;
    }
}

Pose readPose(const float *v, bool deck) {
    const float *pose = v + (deck ? 3 : 4);
    Pose p{};
    p.hat = v[0] == 0;
    p.smile = sat(pose[2]);
    p.pitch = degree * clamp(pose[3], -32.f, 32.f);
    p.yaw = -degree * clamp(pose[4], -80.f, 80.f);
    p.wave = sat(pose[5]);
    p.lean = clamp(pose[6], -.3f, .45f);
    p.talk = sat(pose[7]);
    p.seat = sat(pose[8]);
    p.reach = sat(pose[9]);
    p.closed = sat(pose[10]);
    p.kneel = sat(pose[11]);
    p.untie = sat(pose[12]);
    p.deck = deck;
    return p;
}

// 每镜指令顺序固定。只在同一列内求轨迹，同名角色也能各走自己的路。
void solveCut(vector<vector<Draw>>& commands, int start, int end, int offset) {
    const auto& opening=commands[start];
    bool dock=any_of(opening.begin(),opening.end(),[](const Draw& d){return d.op=="dock";});
    motion::Space ground{30,dock?streetH:nullptr};
    for (int i=start+1;i<end;i++) {
        if (commands[i].size()!=opening.size()) exit(6);
    }
    for (size_t col=0;col<opening.size();col++) {
        const auto& first=opening[col];
        bool deck=first.op=="deck";
        if (first.op=="bike") {
            vector<motion::BikeKey> path;
            for (int i=start;i<end;i++) {
                const auto& step=commands[i][col];
                const auto* v=step.v;
                motion::BikeKey key{{v[0],v[1],v[2]},nullopt};
                if (step.count==5) key.yaw=-degree*v[4];
                path.push_back(key);
            }
            auto frames=motion::solve(motion::BikeRig{},ground,path,first.v[3]);
            for (int i=start;i<end;i++) commands[i][col].body=frames[i-start];
        } else if (deck || first.op=="actor") {
            vector<motion::HumanKey> path;
            for (int i=start;i<end;i++) {
                const auto* v=commands[i][col].v;
                path.push_back({footPosition(v,deck),-degree*v[deck?3:4],readPose(v,deck),(offset+i)/30.f});
            }
            auto space=deck?motion::Space{30,deckHeight}:ground;
            auto frames=motion::solve(motion::human(int(first.v[0])),space,path);
            for (int i=start;i<end;i++) commands[i][col].body=frames[i-start];
        }
    }
}

Hands perform(const Draw& step, const Vessel *ship) {
    const auto* v=step.v;
    Pose p=readPose(v,ship!=nullptr);
    p.talk *= mouth();
    const int first = vs.size();
    Hands hands = actor(int(v[0]), footPosition(v,p.deck), -degree*v[p.deck?3:4], p,
                        get<motion::HumanFrame>(step.body));
    // 使用船壳的局部坐标系，甲板上的脚随船同角度摇摆。
    if (ship) {
        float tilt = .013f * si(T * 2.25), pitch = .019f * si(T * 1.67);
        transform(first, ship->center, ship->yaw, 1, {}, tilt, pitch);
        for (V* hand : {&hands.left, &hands.right}) {
            *hand = ship->center + rot(rot(rot(*hand, tilt, Z), pitch, X), ship->yaw);
        }
    }
    return hands;
}

void setCamera(const string& op, const float *v) {
    V a{v[0], v[1], v[2]}, b{v[3], v[4], v[5]};
    if (op == "cam") {
        camera(a, b, clamp(v[6], 10.f, 110.f), clamp(v[7], 0.f, 12.f), atm);
    } else if (op == "orbit") {
        float azimuth = degree * v[3], pitch = degree * clamp(v[4], -85.f, 85.f);
        V d = rot(Z, azimuth) * co(pitch) + Y * si(pitch);
        camera(a + d * max(.06f, v[5]), a, clamp(v[6], 10.f, 110.f), clamp(v[7], 0.f, 12.f), atm);
    }
}

void place(const Draw& step, Vessel& ship, Hands& hands, Visibility& scene, float cover) {
    const auto& op=step.op;
    const auto* v=step.v;
    V a{v[0], v[1], v[2]}, b{v[3], v[4], v[5]};
    float scale = clamp(v[3], .001f, 12.f);
    if (op == "dock") {
        farbank();
        village(true, [&](V center, V half) { return scene.blocks(center, half); });
        pier();
    }
    else if (op == "river") farbank();
    else if (op == "lake") return;
    else if (op == "cam" || op == "orbit") setCamera(op, v);
    else if (op == "light") {
        heat = sat(v[0]);
        light = {v[1], max(.01f, v[2]), v[3]};
        if (fabsf(light.z) + fabsf(light.x) < .001f) light.z = -.01f;
        atm = clamp(v[4], 0.f, .25f);
    } else if (op == "boat") {
        ship = vessel(v);
        boat(ship.center, ship.yaw, v[3] >= .5f, true, cover);
        foam = {v[0] - 1.08f, v[1], sat(v[4])};
    } else if (op == "actor") hands = perform(step, nullptr);
    else if (op == "deck") hands = perform(step, &ship);
    else if (op == "carry") {
        float size = clamp(v[0], 0.f, 12.f);
        if (size > 0) basket(hands.left - Y * (.519f * size), size);
    } else if (op == "scarf") {
        if (v[0] > 0) streamer(hands.right, min(12.f, v[0]), .5, terra * 1.18);
    } else if (op == "cord") {
        bend(hands.right, (hands.right + a) * .5f - Y * (2 * v[3]), a, .018, brass * .85f, 24);
    } else if (op == "pole") {
        V axis = norm(hands.right - a);
        V top = hands.right + axis * .79f;
        line(a, top, .028, rgb(0xba9246), 10);
        for (int j = 0; j < 8; ++j) {
            V joint = mix(a, top, j * .125f);
            line(joint, joint + axis * .024, .031, wood * .84f, 10);
        }
    } else if (op == "basket") basket(a, scale);
    else if (op == "lantern") lantern(a, scale);
    else if (op == "bike") {
        cycle(motion::BikeRig{},get<motion::BikeFrame>(step.body));
    } else if (op == "reed") reed(a, scale);
    else if (op == "birds") flock(a - V{3 + T * .98f, .65f, 3} * scale, scale, 8);
    else if (op == "leaves") scraps(a, 29, scale);
    else if (op == "steam") steamP(a, v[3]);
    else if (op == "ripple") ring = a;
    else if (op == "ribbon") streamer(a, scale, .5, rgb(int(v[4])));
    else if (op == "box") {
        block(a, rot(X, -degree * v[7]) * b.x, Y * b.y, rot(Z, -degree * v[7]) * b.z, rgb(int(v[6])));
    } else if (op == "ball") dotball(a, scale, rgb(int(v[4])), 22);
    else if (op == "line") line(a, b, v[6], rgb(int(v[7])), 12);
    else exit(6);
}

// 保留逐帧指令顺序，动作紧跟所属对象。浮点数往返后须能恢复原值，尤其是颜色。
void writeStep(ostream& out, const Draw& step) {
    out << step.op;
    for (int i=0; i<step.count; ++i) out << ' ' << step.v[i];
    out << '\n';
    if (auto human = get_if<motion::HumanFrame>(&step.body)) {
        auto point = [&](V p) { out << ' ' << p.x << ' ' << p.y << ' ' << p.z; };
        out << "joints";
        point(human->pelvis);
        point(human->shoulders);
        point(human->neck);
        for (const auto& side : human->sides) {
            point(side.hip);
            point(side.knee);
            point(side.ankle);
            point(side.shoulder);
            point(side.elbow);
            point(side.wrist);
            out << ' ' << side.pitch;
        }
        out << ' ' << human->phase << '\n';
    } else if (auto bike = get_if<motion::BikeFrame>(&step.body)) {
        out << "wheels " << bike->yaw << ' ' << bike->tilt << ' ' << bike->spin << '\n';
    }
}

int main(int argc, char** argv) {
    const bool exportMotion = argc==4 && string(argv[1])=="--motion";
    if (!exportMotion && argc!=2) return 6;
    ifstream stream(argv[exportMotion ? 2 : 1]);
    int offset, frames;
    if (!(stream >> offset >> frames) || frames < 1 || frames > 1800) return 6;
    string op, row;
    Visibility scene;
    vector<vector<Draw>> commands(frames);
    vector<bool> cuts(frames);
    int start=0;
    for (int i = 0; i < frames; ++i) {
        T = float(offset + i) / 30.f;
        auto& frame = commands[i];
        int cameras = 0;
        while (stream >> op && op != "end") {
            getline(stream, row);
            if (op=="cut") {
                if (!frame.empty() || start==i) return 6;
                solveCut(commands,start,i,offset);
                start=i;
                cuts[i]=true;
                continue;
            }
            istringstream args(row);
            auto& step=frame.emplace_back();
            step.op=op;
            for (float& x : step.v) {
                args >> ws;
                if (args.eof()) break;
                if (!(args >> x) || !isfinite(x) || fabsf(x)>16777215.f) return 6;
                ++step.count;
            }
            if (op=="cam" || op=="orbit") {
                if (!exportMotion) setCamera(op, step.v);
                ++cameras;
            }
        }
        if (op != "end" || cameras != 1) return 6;
        if (!exportMotion) preview(frame, scene);
    }
    solveCut(commands,start,frames,offset);
    if (exportMotion) {
        ofstream out(argv[3]);
        out.precision(numeric_limits<float>::max_digits10);
        out << offset << ' ' << frames << '\n';
        for (int i=0; i<frames; ++i) {
            if (cuts[i]) out << "cut\n";
            for (const auto& step : commands[i]) writeStep(out, step);
            out << "end\n";
        }
        out.close();
        return out ? 0 : 5;
    }
    initGL();
    setup(2560, 1440);
    vs.reserve(1800000);
    for (int i = 0; i < frames; i++) {
        T = float(offset + i) / 30.f;
        seed = 123;
        vs.clear();
        steam = roll = focus = sea = 0;
        heat = .35; fade = 1; atm = .04;
        light = {.26, .23, -1}; foam = {}; ring = {0, 0, -1};
        Vessel ship{};
        Hands hands{};
        size_t boatIndex=0;
        for (const auto& step : commands[i]) {
            float cover = step.op == "boat" ? scene.covers[boatIndex++] : 1.f;
            place(step, ship, hands, scene, cover);
        }
        render();
    }
    return fflush(stdout) == 0 ? 0 : 5;
}
