"""制作江南渡口的角色原稿和运行资产。

在仓库根目录执行 blender -b --factory-startup --python-exit-code 1 -P engines/blender/ensemble.py
模型各节以关节为原点，单位为米。和 Godot 共用 +X 向前、+Y 向上、+Z 向右。
"""
from dataclasses import dataclass
from functools import lru_cache
from math import cos, sin, tau, pi, sqrt, exp, copysign
from pathlib import Path

import bpy
from mathutils import Vector

HERE = Path(__file__).resolve().parent
SIDES = ((-1, "L"), (1, "R"))
CREAM, GOLD, RED, INK = 0xFFF1CB, 0xE8B364, 0xD93431, 0x211829


@dataclass(frozen=True)
class Portrait:
    skin: int
    hair: int
    coat: int
    trim: int
    pants: int
    width: float
    head: float
    eye: float


CAST = {
    "Old": Portrait(0xD89263, 0x9F938A, 0x27505A, 0xC19759, 0x373945, 1.04, 1, .82),
    "Man": Portrait(0xF4B180, 0x282034, 0xF2E4C7, 0x455570, 0x2D3E55, .99, .99, .98),
    "Boy": Portrait(0xFFC492, 0x342135, 0xFFF3DB, 0x264C73, 0x253D65, .96, 1.24, 1.14),
    "Girl": Portrait(0xFFCAA1, 0x382234, 0xEBA230, 0x923F29, 0x264756, .91, 1.04, 1.09),
    "Young": Portrait(0xEA9E6A, 0x191C30, 0x1F4467, 0x78BAC0, 0x273344, 1.05, .98, .94),
}


@lru_cache(None)
def pigment(rgb):
    return Vector(tuple(((rgb >> shift & 255) / 255.) ** 2.2 for shift in (16, 8, 0)))


def color(value):
    return pigment(value) if isinstance(value, int) else value


def point(v):
    return (v[0], -v[2], v[1])


def signed_pow(x, power):
    return copysign(abs(x) ** power, x)


def node(parent, name, origin, data=None):
    obj = bpy.data.objects.new(name, data)
    bpy.context.collection.objects.link(obj)
    obj.parent = parent
    obj.location = point(origin)
    return obj


class Part:
    """同一关节上的细节共用一张顶点色网格，保持原稿和 GLB 的部件名一致。"""

    def __init__(self):
        self.xyz = []
        self.paint = []
        self.faces = []

    def add(self, parent, name, origin=(0, 0, 0)):
        title = parent.name + name
        mesh = bpy.data.meshes.new(title)
        mesh.from_pydata(self.xyz, [], self.faces)
        mesh.update()
        mesh.polygons.foreach_set("use_smooth", [True] * len(self.faces))
        paint = mesh.color_attributes.new(name="Pigment", type="FLOAT_COLOR", domain="POINT")
        paint.data.foreach_set("color", self.paint)
        mesh.materials.append(bpy.data.materials["Gouache"])
        return node(parent, title, origin, mesh)

    def loft(self, count, steps, vertex, cap=True, loop=True):
        start = len(self.xyz)
        for i in range(steps):
            row = start + i * count
            for j in range(count):
                p, rgb = vertex(i, tau * j / count)
                self.xyz.append(point(p))
                self.paint.extend((*color(rgb), 1))
                if i and (loop or j < count - 1):
                    a, b = row + j, row + (j + 1) % count
                    self.faces.append((a - count, a, b, b - count))
        if cap:
            self.faces.append(tuple(range(start, start + count)))
            self.faces.append(tuple(reversed(range(row, row + count))))

    def profile(self, origin, rings, rgb, power=1, count=24, pleats=0):
        x, y, z = origin

        def vertex(i, t):
            h, rx, rz, *shade = rings[i]
            fold = 1 + pleats * cos(9 * t + 2 * h)
            p = x + rx * fold * signed_pow(cos(t), power), y + h, z + rz * fold * signed_pow(sin(t), power)
            return p, color(rgb) * ((shade or [1])[0] * (1 + 2 * (fold - 1)))

        self.loft(count, len(rings), vertex)

    def ball(self, center, radii, rgb, count=16, steps=9):
        x, y, z = radii
        rings = []
        for i in range(steps):
            a = (i / (steps - 1) - .5) * (pi - .055)
            rings.append((y * sin(a), x * cos(a), z * cos(a), .97 + .05 * sin(a)))
        self.profile(center, rings, rgb, count=count)

    def sweep(self, path, radius, rgb, squash=1, count=8):
        spine = [Vector(v) for v in path]
        axis = None
        rows = []
        for i, p in enumerate(spine):
            tangent = (spine[min(i + 1, len(spine) - 1)] - spine[max(i - 1, 0)]).normalized()
            if axis is None:
                axis = Vector((1, 0, 0)) if abs(tangent.x) < .85 else Vector((0, 0, 1))
            side = axis.cross(tangent).normalized()
            axis = tangent.cross(side)
            r = radius[i] if isinstance(radius, list) else radius
            rows.append((p, axis * r * squash, side * r))

        def vertex(i, t):
            p, a, b = rows[i]
            return p + a * cos(t) + b * sin(t), color(rgb) * (1 - .10 * sin(t))

        self.loft(count, len(rows), vertex)


def curve(points, steps=12):
    a, b, c = map(Vector, points)
    return [a * (1 - t)**2 + b * (2 * (1 - t) * t) + c * t*t for t in (i / steps for i in range(steps + 1))]


def taper(size, steps=12):
    return [size * (.045 + sin(pi * i / steps)**.57) for i in range(steps + 1)]


# 从下颌到头顶的截面，依次为高度、前后半径、左右半径、前后偏移。
SKULL = [
    (-.183, .018, .023, .046), (-.176, .057, .059, .047), (-.159, .099, .098, .033),
    (-.134, .129, .124, .018), (-.097, .149, .145, .009), (-.064, .163, .157, .003),
    (-.034, .166, .161, .001), (.001, .167, .16, 0), (.039, .171, .161, -.002),
    (.088, .168, .161, -.005), (.131, .153, .15, -.008), (.169, .123, .123, -.009),
    (.193, .087, .084, -.01), (.21, .032, .032, -.01), (.212, .005, .005, -.01),
]


@lru_cache(None)
def skull(y):
    # 三次插值使下颌至颧骨之间的切向连续，避免侧光照出一圈圈横线。
    for i, (a, b) in enumerate(zip(SKULL, SKULL[1:])):
        if y <= b[0]:
            prev = SKULL[max(0, i - 1)]
            after = SKULL[min(i + 2, len(SKULL) - 1)]
            width = b[0] - a[0]
            t = (y - a[0]) / width
            left = width * t * (1-t)**2 / (b[0] - prev[0])
            right = width * t*t * (t-1) / (after[0] - a[0])
            mix = t*t * (3 - 2*t)
            return tuple(a[j] + (b[j]-a[j])*mix + (b[j]-prev[j])*left +
                         (after[j]-a[j])*right for j in (1,2,3))
    return SKULL[-1][1:]


def face_x(y, z):
    rx, rz, x = skull(y)
    return x + rx * max(0, 1 - abs(z / rz)**2.35)**.45


def features(head, actor, style, hairstyle=None):
    face = Part()
    skin = pigment(style.skin)
    blush = pigment(0xE25543)
    heights = [-.183, -.181] + [i * .005 for i in range(-36, 43)] + [.212]

    def vertex(i, t):
        y = heights[i]
        rx, rz, x = skull(y)
        z = rz * sin(t)
        shade = .84 + .16 * cos(t)
        if cos(t) < 0:
            return (x + rx * cos(t), y, z), skin * shade
        cheek = exp(-((abs(z) - .10) / .042)**2 - ((y + .054) / .029)**2)
        nose = exp(-(z / .023)**2 - ((y + .047) / .018)**2)
        ridge = exp(-(z / .017)**2 - ((y + .015) / .046)**2)
        brow = exp(-((abs(z) - .067) / .047)**2 - ((y - .033) / .024)**2)
        x = face_x(y, z) + .006 * cheek + .004 * brow
        x += (.023 * nose + .012 * ridge) * (1.32 if actor == "Old" else 1)
        warmth = (.54 if actor in ("Girl", "Boy", "Folk") else .32) * cheek + .30 * nose
        shadow = .15 * exp(-((y + .063) / .006)**2 - (z / .017)**2)
        return (x, y, z), skin.lerp(blush, warmth) * (shade - shadow)

    face.loft(96, len(heights), vertex)
    for k, _ in SIDES:
        face.ball((-.009, -.032, k*.159), (.033, .045, .026), style.skin)
        face.ball((.015, -.032, k*.169), (.012, .025, .014), skin * .62)
        face.ball((.021, -.038, k*.164), (.01, .012, .011), skin * .86)
        face.ball((face_x(-.057, .013)+.016, -.057, k*.013), (.0018, .002, .004), skin * .51, 10, 5)
        if actor == "Girl":
            face.ball((-.003, -.071, k*.173), (.01, .01, .01), GOLD)
            face.ball((-.003, -.091, k*.174), (.009, .015, .009), 0x36B8A8)
        if actor in ("Boy", "Girl"):
            for z, y in ((.084,-.052), (.098,-.06), (.107,-.049)):
                face.ball((face_x(y,z)+.0055, y, k*z), (.002, .0022, .0022), skin * .54, 8, 5)
        if actor == "Old":
            for y in (-.035, -.047):
                face.sweep([(face_x(y,z)+.003,y,k*z) for z in (.09,.099,.109,.12)],
                           [.0001,.0018,.0014,.0001], skin * .68)
            face.sweep(curve([(.164,-.08,k*.001), (.17,-.073,k*.04), (.133,-.116,k*.072)]),
                       [.004,.01,.013,.016,.017,.017,.017,.016,.015,.014,.012,.009,.001], 0xCCC2AD)
    if actor == "Old":
        face.sweep([(.103,-.142,0),(.11,-.162,0),(.125,-.192,0),(.114,-.227,0),(.09,-.239,0)],
                   [.031,.058,.049,.028,.002], 0xD3C9B4, .56, 24)
    (hairstyle or hair)(face, actor, style)
    face.add(head, "Face")
    expression(head, actor, style)


def expression(head, actor, style):
    eyes, lids, brows = Part(), Part(), Part()
    colors = {
        "Folk": (0x141525,0x141525,0x192431,0x36605A,0x539485,0x1C222B),
        "Rock": (0x201426,0x201426,0x341A28,0xA94E22,0xF6A134,0x391723)
    }
    for k, _ in SIDES:
        width = .037 * style.eye
        height = (.021 if actor == "Rock" else .024) * style.eye
        if actor in ("Girl", "Boy", "Folk"):
            height *= 1.2

        def eye_point(i, t):
            t = -t
            r = (.008, .45, .78, 1)[i]
            z = k * .068 + width * r * cos(t)
            y = height * r * sin(t) + .003 * k * cos(t) * r
            white = pigment(0xFFF7EA) * (1 - .25 * max(0, r * sin(t)))
            return (face_x(y, z) + .003 + .007 * (1 - r*r), y, z), white

        # 外眼角稍抬，角膜和高光分别着色。
        eyes.loft(32, 4, eye_point, False)
        def iris(i, t):
            t = -t
            r = (.01,.42,.60,.72,.88,1)[i]
            dz = .022 * style.eye * r * cos(t)
            z = k * .065 + dz
            y = height * .965 * r * sin(t)
            x = face_x(y, z) + .005 + .008 * (1 - ((z-k*.068)/width)**2 - (y/height)**2)
            rgb = colors.get(actor, (0x181320,0x181320,0x241826,0x75402C,0x713828,0x251625))[i]
            return (x, y, z), color(rgb) * (1 - .64 * sin(t))
        eyes.loft(32, 6, iris, False)
        z = .065 * k + .006
        eyes.ball((face_x(.009,z)+.012,.009,z),(.0025,.0065,.006),0xFFFFFF,12,6)
        z = .065 * k - .008
        eyes.ball((face_x(-.011,z)+.010,-.011,z),(.002,.0028,.003),0xFFD386,8,5)
        upper, closed, arch = [], [], []
        for i in range(17):
            t = i * pi / 16
            z = .068 - width * cos(t)
            y = height * sin(t) - .003 * cos(t)
            upper.append((face_x(y,z)+.004,y,k*z))
            y = .006 * sin(t) - .005
            closed.append((face_x(y,z)+.004,y,k*z))
            z = .069 - .048 * cos(t)
            y = .043 + .012 * sin(t) + .003 * cos(t)
            if actor == "Rock":
                y -= .014*cos(t) + .01
            if actor == "Folk":
                y += .008*sin(t)
            arch.append((face_x(y,z)+.006,y,k*z))
        eyes.sweep(upper,taper(.0052,16),INK)
        lids.sweep(closed,taper(.0046,16),INK)
        if actor == "Folk":
            for j in range(3):
                p = upper[12+j]
                eyes.sweep([p,(p[0]-.007,p[1]+.007,p[2]+k*.013)],[.004,.0005],INK)
        thickness = {"Girl": .006, "Folk": .0055, "Rock": .0095, "Old": .011}.get(actor,.008)
        brows.sweep(arch,[r*(1.38-.043*i) for i,r in enumerate(taper(thickness,16))],
                    0x512732 if actor == "Rock" else style.hair)
    eyes.add(head, "Eyes")
    shut = lids.add(head, "Lids")
    shut.hide_viewport = shut.hide_render = True
    brows.add(head, "Brows")
    mouth = Part()
    for y, rgb, radius in ((-.098,0x5F2523,.0042),(-.102,0xCB7658,.0026)):
        points = []
        for i in range(21):
            z = .049 * (i / 10 - 1)
            points.append((face_x(y,z)+.001,y,z))
        mouth.sweep(points,taper(radius,20),rgb)
    lips = mouth.add(head, "Mouth")
    lips.shape_key_add(name="Rest")
    for target in ("Smile","Speak"):
        shape = lips.shape_key_add(name=target)
        for v in shape.data:
            x,z,y = v.co
            side = (z / .049)**2
            if target == "Smile":
                v.co.z += .019 * side
                v.co.x += .005 * side
            else:
                v.co.z += (y + .098) * (1 - side) * 2.6


def hair(mesh, actor, style):
    hair_color = pigment(style.hair)
    fringe = {"Old": .112, "Boy": .07, "Girl": .104, "Man": .112, "Young": .121}[actor]

    def cap(i, t):
        side = cos(t)
        start = -.11 + (.11 + fringe) * (.5 + .5*side)**1.32
        start += .008 * sin(4*t) + .01 * sin(6*t)
        u = i/17
        angle = -.25*pi + .75*pi * u
        y = start + (.232-start) * (sin(angle)+.707)/1.707
        rx, rz, x = skull(.855*y)
        puff = 1 + .04 * sin(6*t+4*u) + .012*cos(29*t + 5*u)
        puff *= (1 if i else .75) * (1 if i < 17 else .1)
        return (x-.009 + rx * cos(t)*1.145*puff, y, rz*sin(t)*1.145*puff), hair_color * (.82+.28*u+.10*cos(29*t+5*u))

    mesh.loft(64,18,cap,False)
    for k, _ in SIDES:
        mesh.sweep([(.046,.091,k*.128),(.057,.046,k*.144),(.055,.003,k*.151),
                    (.048,-.036,k*.148)], [.041,.032,.020,.003], style.hair, 1.18, 12)
    if actor == "Old":
        for k, _ in SIDES:
            mesh.sweep(curve([(.105,.12,k*.095),(.164,.084,k*.14),(.045,.015,k*.158)]),taper(.02),0xC4B7A5)
        straw_hat(mesh)
        return
    # 发束从分缝向外梳。沿梳理方向逐层改变深浅和长度。
    if actor == "Boy":
        ends = [(-.145,.021),(-.109,.05),(-.066,.057),(-.012,.068),(.033,.051),(.08,.079),(.121,.042),(.149,.004)]
        part = .052
    elif actor == "Girl":
        ends = [(-.148,-.032),(-.126,.049),(-.091,.066),(-.057,.077),(.09,.064),(.116,.041),(.144,-.041)]
        part = .023
    else:
        ends = [(-.147,-.001),(-.13,.059),(-.1,.086),(-.071,.078),(-.034,.085),(.058,.103),(.104,.067),(.144,.006)]
        part = .065 if actor == "Man" else -.067
    for i,(z,y) in enumerate(ends):
        if actor == "Young":
            z = -z
            y += .008
        base = (.064, .195+.012*sin(i*1.3), .24*z+.76*part)
        tip = (face_x(y,z)+.007,y,z)
        middle = (.244-.56*abs(z), .139+.024*cos(i), z + .019*(1 if z>part else -1))
        path = curve([base, middle, tip])
        mesh.sweep(path,taper(.041),hair_color * (.91+.14*(i%3)),.80,14)
    if actor == "Girl":
        mesh.ball((-.146,.155,0),(.105,.1,.108),style.hair,24,13)
        mesh.sweep([(-.19,.131,0),(-.221,.103,0),(-.211,.049,0),(-.227,-.034,0),
                    (-.225,-.112,0),(-.253,-.155,0),(-.298,-.179,0)],
                   [.045,.062,.075,.069,.063,.044,.005],hair_color*.91,1,18)
        mesh.sweep([(-.19,.136,0),(-.201,.11,0)],.076,RED)
        for k, _ in SIDES:
            for j in range(5):
                t = j*tau/5
                mesh.ball((-.115+.026*sin(t),.132+.026*cos(t),k*.122),(.017,.018,.013),0xED6351,12,7)
            mesh.ball((-.115,.132,k*.132),(.013,.013,.01),GOLD)
            mesh.sweep(curve([(-.123,.128,k*.122),(-.247,.054,k*.154),(-.22,-.109,k*.133)]),taper(.014),RED,.6)


def straw_hat(mesh):
    center = (-.026,.136,0)
    mesh.profile(center,[(-.031,.373,.367,.53),(-.027,.39,.384,.59),(-.017,.39,.384),
                         (.018,.318,.31),(.103,.157,.152),(.152,.038,.038),(.154,.025,.025)],0xDDA65E,count=64)
    for i in range(12):
        y = -.022 + .014*i
        r = .388 - (y + .022) * (2 if i<9 else 2.045)
        mesh.profile(center,[(y,r,r-.006),(y+.003,r-.003,r-.009)],0xBC803F,count=64)
    mesh.profile(center,[(.074,.218,.213),(.099,.169,.164)],0x804130,count=64)
    for i in range(26):
        t = tau*i/26
        mesh.sweep([(-.026+r*cos(t),y,(r-.006)*sin(t)) for r,y in
                    ((.39,.117),(.317,.155),(.22,.205),(.159,.238),(.035,.289))],.0026,0xEAB977,1,5)
    mesh.profile(center,[(-.03,.392,.387),(-.024,.396,.391),(-.012,.39,.385)],0x89542D,count=64)
    for k, _ in SIDES:
        mesh.sweep([(.016,.114,k*.208),(.01,-.096,k*.158),(.029,-.202,k*.083),(.018,-.232,0)],.0055,0x744A33)


def tunic(root, actor, style):
    body = Part()
    w = style.width
    shirt = style.coat
    trim = style.trim
    body.profile((0,0,0),[
        (.016,.149,.19*w,.77),(.025,.154,.196*w,.90),(.034,.153,.195*w),
        (.057,.142,.183*w),(.087,.132,.167*w,.71),(.13,.132,.17*w),
        (.155,.142,.176*w,.85),(.228,.13,.168*w),(.36,.147,.205*w),(.437,.142,.219*w),
        (.487,.118,.217*w),(.516,.105,.203*w),(.54,.092,.143*w),(.555,.084,.085*w)
    ],shirt,power=.89,count=40,pleats=.012)
    body.profile((0,0,0),[(.50,.081,.078,.64),(.61,.074,.074),(.676,.071,.071)],style.skin)
    body.profile((0,0,0),[(.522,.103,.103),(.55,.095,.09),(.587,.092,.089),(.593,.09,.085)],trim)
    body.profile((0,0,0),[(.584,.094,.091),(.59,.093,.09)],CREAM)
    belt = 0x76432D if actor == "Old" else trim
    body.profile((0,0,0),[(.039,.152,.193*w,.77),(.047,.156,.193*w),
                          (.108,.143,.183*w),(.115,.139,.18*w,.8)],belt,.86)
    body.profile((0,0,0),[(.05,.155,.195*w),(.056,.156,.194*w)],GOLD,.86)
    body.profile((0,0,0),[(-.077,.091,.14*w),(-.056,.113,.167*w),
                           (-.018,.133,.184*w),(.04,.14,.19*w)],style.pants,.81)
    for k, _ in SIDES:
        piping = curve([(.079,.582,k*.048),(.114,.501,k*.057),(.147,.454,0)])
        body.sweep(piping,.009,trim)
        body.sweep([(p.x+.008,p.y,p.z) for p in piping],.003,CREAM)
    body.sweep([(.139,.115,0),(.142,.156,0),(.134,.23,0),(.147,.354,0),(.147,.45,0)],.004,trim)
    for y,x in ((.44,.147),(.363,.148),(.286,.14),(.21,.135),(.14,.143)):
        body.sweep([(x-.005,y,-.047),(x+.004,y,0),(x-.005,y,.047)],.007,trim)
        body.ball((x+.01,y,.011),(.008,.011,.012),GOLD,10,6)
    if actor=="Boy":
        backpack(body)
        tie = Part()
        for k,_ in SIDES:
            tie.sweep([(-.084,.58,0),(-.03,.577,k*.097),(.061,.545,k*.1),(.14,.498,0)],
                      [.032,.026,.027,.025],RED,.86)
            tie.sweep([(.149,.498,0),(.165,.464,k*.014),(.163,.403,k*.033),(.155,.352,k*.059)],
                      [.022,.023,.029,.003],RED,.43)
        tie.ball((.148,.495,0),(.029,.033,.036),0xF13A2B)
        tie.add(root,"Tie",(0,.801,0))
    if actor=="Girl":
        apron(body,root)
    body.add(root,"Torso",(0,.801,0))


def backpack(body):
    body.profile((-.21,.30,0),[(-.19,.067,.143,.65),(-.173,.092,.174),(-.145,.105,.189),
                              (.158,.102,.19),(.185,.091,.174),(.2,.065,.143)],0xBC3029,.36,32)
    body.profile((-.209,.30,0),[(.044,.108,.196),(.126,.11,.193),(.161,.106,.193),
                               (.19,.094,.177),(.206,.066,.15)],RED,.37,32)
    body.profile((-.209,.30,0),[(.044,.109,.197),(.054,.109,.197)],0xFF9B62,.37,32)
    body.profile((-.304,.245,0),[(-.094,.024,.145),(-.083,.045,.16),(.06,.044,.162),
                                 (.078,.026,.141)],0xEB4F38,.4,28)
    body.profile((-.304,.245,0),[(.014,.046,.163),(.023,.049,.162)],0x96332A,.4,28)
    body.ball((-.351,.21,0),(.007,.028,.032),CREAM)
    body.sweep(curve([(-.202,.485,-.073),(-.217,.626,0),(-.202,.485,.073)]),.016,0xA92E25)
    for k,_ in SIDES:
        body.sweep([(-.164,.41,k*.119),(-.07,.53,k*.136),(.015,.543,k*.141),
                    (.097,.49,k*.131),(.125,.417,k*.131),(.114,.32,k*.121),
                    (.093,.213,k*.14),(.01,.177,k*.169),(-.147,.163,k*.147)],.024,RED,.69)
        body.ball((.115,.321,k*.124),(.017,.02,.029),GOLD,10,6)
        body.sweep([(-.329,.491,k*.121),(-.335,.351,k*.118),(-.351,.301,k*.115)],.014,0x85372D)
        body.ball((-.352,.301,k*.115),(.007,.018,.02),GOLD,10,6)


def apron(body,root):
    body.profile((0,0,0),[(.059,.162,.194),(.087,.157,.19),(.117,.154,.179)],CREAM,.84)
    cloth = Part()

    def panel(i,t):
        h = (-.229,-.221,-.21,-.207,-.2,-.192,-.174,-.123,-.04,.049,.08,.097)[i]
        a = (t*32/31 - pi)*.39
        r = .166 + (.11-h)*.47
        width = .19 + (.11-h)*.14
        fold = .009 * sin(10*a)
        dye = 0xDD8E5C if i in (2,3,4,5) else CREAM
        return (r * cos(a) + fold, h + .021*a*a, width * sin(a)), color(dye) * (.93 + 9*fold)
    cloth.loft(32,12,panel,False,False)
    skirt = cloth.add(root,"Apron",(0,.801,0))
    skirt.shape_key_add(name="Rest")
    lift = skirt.shape_key_add(name="Stride")
    for vertex in lift.data:
        amount = max(0,.07-vertex.co.z)
        vertex.co.x += amount * .45
        vertex.co.z += amount * .18
    for k,_ in SIDES:
        body.sweep(curve([(-.153,.096,0),(-.225,.178,k*.24),(-.151,.082,0)]),.023,CREAM)
        body.sweep([(-.16,.09,0),(-.195,.002,k*.044),(-.186,-.109,k*.126)],.027,CREAM,.41)


def fingers(root, style, k, side):
    hand = Part()
    hand.ball((0,-.038,0),(.052,.067,.042),style.skin)
    for j in range(4):
        x = (1.5-j)*.022
        y = -.114 - .018*sin((j+1)*pi/4)
        hand.sweep([(x,-.061,0),(x,-.088,0),(x,y+.014,-.01*k),(x,y,-.024*k),
                    (x,y+.002,-.036*k)],[.015,.015,.014,.012,.006],style.skin,1,9)
    hand.sweep([(.035,-.019,0),(.052,-.04,-.022*k),(.05,-.069,-.04*k),
                (.046,-.079,-.043*k)],[.023,.021,.018,.008],style.skin)
    palm = hand.add(root,side+"Hand",(0,.636,.261*k))
    if k == 1:
        palm.shape_key_add(name="Rest")
        wave = palm.shape_key_add(name="Wave")
        for v in wave.data:
            spread = min(1, max(0, (-v.co.z-.055)/.058))
            v.co.x *= 1+.32*spread
            v.co.z -= .017*spread
            v.co.y *= 1-.79*spread


def limbs(root, actor, style, k, side):
    # 肢节的正方向是局部 -Y。袖口、裤脚和鞋底的圆边遮住相邻截面的接缝。
    upper, lower = Part(), Part()
    upper.profile((0,0,0),[
        (-.37,.041,.043,.79),(-.347,.068,.069),(-.32,.076,.071),
        (-.272,.07,.07),(-.249,.078,.076,.88),(-.195,.071,.069),
        (-.055,.089,.083),(0,.083,.077),(.032,.063,.058),(.047,.028,.025)
    ],style.coat,pleats=.018)
    upper.add(root,side+"Sleeve",(0,1.281,.203*k))
    rolled = actor in ("Old","Boy","Young")
    cuff = -.143 if rolled else -.296
    lower.profile((0,0,0),[(-.354,.036,.035),(-.325,.045,.043),(-.212,.049,.05),
                            (-.115,.061,.06),(-.041,.057,.055)],style.skin)
    lower.profile((0,0,0),[(cuff,.065,.062),(cuff+.019,.07,.068),
                            (cuff+.036,.073,.073,.85),(-.078,.076,.073),(-.052,.072,.071,.88),
                            (0,.07,.07),(.052,.051,.051),(.063,.021,.02)],style.coat,pleats=.019)
    lower.profile((0,0,0),[(cuff-.008,.065,.065),(cuff,.071,.069),
                           (cuff+.04,.077,.077),(cuff+.052,.074,.074)],style.trim)
    lower.profile((0,0,0),[(cuff+.004,.073,.071),(cuff+.011,.074,.073)],CREAM)
    lower.add(root,side+"Cuff",(0,.962,.25*k))
    fingers(root, style, k, side)
    thigh, shin, foot = Part(), Part(), Part()
    thigh.profile((0,0,0),[
        (-.434,.042,.043,.72),(-.415,.079,.08),(-.386,.087,.082),
        (-.342,.096,.094),(-.311,.092,.092,.87),(-.195,.108,.102),
        (-.078,.119,.107),(0,.117,.1),(.04,.09,.079)
    ],style.pants,pleats=.018)
    thigh.add(root,side+"Thigh",(0,.801,.101*k))
    if actor == "Boy":
        shin.profile((0,0,0),[(-.322,.058,.058),(-.211,.063,.063),(-.132,.072,.07),
                               (-.042,.068,.067),(.02,.065,.06)],style.skin)
        shin.profile((0,0,0),[(-.36,.056,.053),(-.208,.067,.066),(-.202,.065,.063)],CREAM)
        shin.profile((0,0,0),[(-.239,.068,.066),(-.228,.068,.067)],style.trim)
        shin.profile((0,0,0),[(-.027,.09,.084),(-.005,.096,.088),(.022,.092,.085)],style.pants)
    else:
        shin.profile((0,0,0),[(-.4,.055,.055),(-.34,.061,.058),(-.18,.065,.06)],0x675747)
        shin.profile((0,0,0),[
            (-.307,.066,.064,.71),(-.291,.079,.076),(-.264,.078,.076,.74),
            (-.241,.085,.082),(-.115,.096,.087),(-.054,.088,.084,.85),
            (-.034,.095,.089),(0,.088,.084),(.031,.067,.071),(.045,.031,.035)
        ],style.pants,pleats=.016)
        shin.profile((0,0,0),[(-.323,.074,.072),(-.284,.081,.079)],color(style.pants)*1.29)
    shin.add(root,side+"Shin",(0,.415,.116*k))
    foot.profile((.062,0,0),[(-.104,.147,.069),(-.097,.154,.075),(-.081,.155,.075),
                             (-.069,.147,.069)],0xD9C2A0,.76)
    shoe = 0xB83626 if actor=="Girl" else 0x282334
    foot.profile((.061,0,0),[(-.08,.15,.073),(-.06,.152,.073),
                              (-.028,.143,.07),(-.008,.101,.06),(.007,.061,.04)],shoe,.77)
    foot.profile((0,0,0),[(-.06,.082,.069),(-.015,.086,.067),(.036,.066,.064)],shoe)
    foot.profile((0,0,0),[(.018,.075,.066),(.029,.073,.065)],style.trim)
    foot.add(root,side+"Shoe",(0,.034,.132*k))


def prepare_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    mat = bpy.data.materials.new("Gouache")
    mat.use_nodes = True
    nodes = mat.node_tree.nodes
    shader = nodes.get("Principled BSDF")
    shader.inputs["Roughness"].default_value = .68
    shader.inputs["Specular IOR Level"].default_value = .3
    paint = nodes.new("ShaderNodeVertexColor")
    paint.layer_name = "Pigment"
    mat.node_tree.links.new(paint.outputs[0], shader.inputs["Base Color"])


def generate():
    prepare_scene()
    for i, (actor, style) in enumerate(CAST.items()):
        root = node(None, actor, (0,0,i-2))
        root.scale = ({"Boy":.679,"Girl":.918}.get(actor,1),)*3
        head = node(root, actor+"Head", (0,1.57,0))
        head.scale = (style.head,)*3
        features(head,actor,style)
        tunic(root,actor,style)
        for k, side in SIDES:
            limbs(root,actor,style,k,side)
    export_cast("ensemble")


def export_cast(filename):
    bpy.context.preferences.filepaths.save_version = 0
    bpy.ops.wm.save_as_mainfile(filepath=str(HERE / (filename + ".blend")), compress=True)
    for obj in bpy.data.objects:
        if obj.name.endswith("HeadLids"):
            obj.hide_viewport = obj.hide_render = False
    bpy.context.view_layer.update()
    target = HERE.parent / "godot/cast" / (filename + ".glb")
    target.parent.mkdir(parents=True,exist_ok=True)
    bpy.ops.export_scene.gltf(filepath=str(target), export_format="GLB", export_animations=False,
                              export_yup=True, export_normals=True, export_colors=True)


if __name__ == "__main__":
    generate()
