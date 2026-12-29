"""阿焰和青禾的角色原稿。沿用渡口的表情、手指形态键与骨点坐标。
在仓库根目录执行 blender -b --factory-startup --python-exit-code 1 -P engines/blender/musicians.py
"""
import sys
from math import cos, sin, pi, tau
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))
from ensemble import (
    CREAM, GOLD, SIDES, Part, Portrait, curve, export_cast, face_x, features, fingers,
    node, pigment, prepare_scene, skull, taper,
)

COAL, LEATHER, CHROME, FLAME = 0x191925, 0x323142, 0xBCC6DA, 0xE44035
TEAL, LINEN, JADE, CORAL = 0x34887C, 0xFFF0D8, 0x174653, 0xF48056
ROCK = Portrait(0xF4AA7D, 0x762332, COAL, FLAME, 0x34364E, 1.06, 1.01, 1.015)
FOLK = Portrait(0xFFCEAC, 0x302031, TEAL, LINEN, JADE, .9, 1.05, 1.07)
O = (0, 0, 0)


def flower(mesh, center, size, k, petal):
    x, y, z = center
    for j in range(6):
        t = tau*j/6
        mesh.ball((x+size*cos(t), y+size*sin(t), z), (size*.74, size*.74, size*.42), petal, 10, 6)
    mesh.ball((x, y, z+k*size*.27), (size*.67, size*.67, size*.44), GOLD, 12, 6)


def hair(mesh, actor, style):
    rock = actor == "Rock"
    base = pigment(style.hair)

    def crown(i, t):
        u = i/22
        start = -.12 + (.24 if rock else .225)*(.5+.5*cos(t))**1.36
        y = start + (.238-start)*sin(u*pi*.5)
        rx, rz, x = skull(y*.88)
        ripple = cos(36*t + 3*u)
        puff = (1.12 + .025*ripple) * (.75 if not i else 1)
        p = x-.011 + rx*cos(t)*puff, y, rz*sin(t)*puff
        return p, base*(.76+.52*u+.15*ripple)

    mesh.loft(96, 23, crown)
    for k, _ in SIDES:
        mesh.sweep([(.058,.09,k*.134),(.064,.051,k*.146),(.056,.005,k*.159),
                    (.052,-.038,k*.151)], [.037,.033,.019,.002], style.hair, 1.2, 14)
    if rock:
        quiff(mesh)
    else:
        waves(mesh, base)


def quiff(mesh):
    # 发束沿额角向后掠，外层铜橙，内层深红。
    for j in range(11):
        z = (j-5)*.033
        u = 1-abs(j-5)/5
        tip = (-.19+.08*sin(j*4), .15+.16*u+.026*cos(j*3), .79*z-.032)
        strand = curve([(.063,.055+u*.046,z*.93), (.26,.23+.15*u,z), tip], 16)
        dye = (0xC73120,0xEE4A23,0xF66625,0xCF3118)[j%4]
        mesh.sweep(strand, taper(.045+.014*u,16), dye, 1.18, 16)
        mesh.sweep([(v.x+.045, v.y+.025, v.z) for v in strand[2:12]], taper(.008,9), 0xFF9042)
    for j in range(3):
        z = -.12+j*.036
        mesh.sweep(curve([(.09,.18,z+.043),(.206,.132,z), (face_x(.046,z)+.009,.046+j*.014,z)]),
                   taper(.024), (0xDB3219,0xF35426,0xFF812C)[j])
    for k, _ in SIDES:
        for j in range(3):
            mesh.sweep(curve([(.112,.109-j*.025,.133*k),(-.09,.17-j*.034,.25*k),
                              (-.227,.183-j*.056,.091*k)]), taper(.032), (0xE84422,0xC32D25,0xA52428)[j])
        for j in range(2):
            mesh.sweep([(-.017,.032-j*.018,.18*k),(-.093,.066-j*.018,.167*k),
                        (-.151,.079-j*.018,.119*k)], [.002,.005,.001], 0xFC8144)
        mesh.sweep([(.002+.018*cos(t*.1*pi),-.076+.021*sin(t*.1*pi),.177*k)
                    for t in range(21)],.0045,CHROME)
        mesh.ball((.016,-.052,.181*k),(.007,.007,.007),CHROME)
    for z in (.088,.101,.113):
        y = -.047 + .008*sin(z*410)
        mesh.ball((face_x(y,z)+.005,y,z),(.002,.002,.0023),0x9A5336,8,5)


def waves(mesh, base):
    for k, _ in SIDES:
        for j in range(5):
            z = (.046+j*.026)*k
            y = .084-.008*j-.039*(j == 4)
            strand = curve([(.049,.213,.032*k-.045),(.218,.157-j*.004,z*.64),
                            (face_x(y,z)+.014,y,z)])
            mesh.sweep(strand,taper(.036),base*(.91+j*.08),.89,16)
        mesh.sweep(curve([(.1,.112,.135*k),(.132,.008,.167*k),(.058,-.141,.151*k)]),
                   taper(.017),base*1.25,.75,12)
        mesh.sweep(curve([(.11,.116,.114*k),(.18,.012,.154*k),(.1,-.108,.132*k)]),
                   taper(.005),base*1.48)
        mesh.sweep([(.001,-.064,.174*k),(.001,-.121,.178*k)],.0027,GOLD)
        mesh.ball((.001,-.112,.178*k),(.01,.019,.01),0x7CD8C3)
        flower(mesh,(-.082,.079,.173*k),.026,k,LINEN)
        flower(mesh,(-.132,.042,.154*k),.018,k,CORAL)
        flower(mesh,(-.051,.041,.178*k),.014,k,LINEN)
    # 后脑的低髻遮住转头时与辫根之间的接缝。
    mesh.ball((-.142,-.024,0),(.079,.107,.112),base,24,14)


def braid(root):
    mesh = Part()
    for j in range(3):
        points, widths = [], []
        for i in range(65):
            u = i/64
            t = u*4.75*pi + tau*j/3
            r = .049-.027*u
            points.append((-.018-.084*u+.51*r*cos(2*t),-.525*u,r*sin(t)))
            widths.append(r*.83)
        mesh.sweep(points,widths,pigment(FOLK.hair)*(1+j*.22),1,12)
    mesh.profile((-.101,-.529,0),[(-.017,.04,.041),(.014,.043,.043)],CORAL)
    mesh.sweep([(-.101,-.541,0),(-.12,-.575,0),(-.13,-.606,0),(-.173,-.665,0)],
               [.023,.042,.036,.002],FOLK.hair,1,16)
    for k, _ in SIDES:
        mesh.sweep(curve([(-.106,-.525,0),(-.14,-.505,k*.156),(-.144,-.586,k*.02)]),
                   taper(.018),CORAL)
        mesh.sweep([(-.102,-.53,0),(-.149,-.594,k*.055),(-.18,-.671,k*.066)],
                   [.009,.02,.003],CORAL,.41)
    mesh.add(root,"Braid",(-.17,1.49,0))


def neck(body, style):
    body.profile(O,[(.47,.078,.073,.7),(.596,.069,.065),(.675,.071,.069)],style.skin)


def jacket(root):
    body = Part()
    neck(body, ROCK)
    body.profile(O,[(-.077,.094,.141),(-.033,.135,.185),(.085,.149,.189)],ROCK.pants,.86)
    body.profile(O,[(.004,.148,.195),(.019,.156,.201),(.084,.151,.199)],COAL,.85)
    body.profile(O,[(.057,.153,.198),(.071,.154,.2)],CHROME,.85)
    body.profile(O,[(.073,.156,.201),(.123,.15,.192),(.21,.139,.187),(.36,.157,.224),
                    (.445,.151,.235),(.499,.131,.225),(.541,.094,.144),(.55,.08,.08)],COAL,.85)
    body.profile(O,[(.078,.159,.203),(.112,.156,.202)],FLAME,.84)
    body.profile(O,[(.506,.109,.129),(.566,.106,.115),(.585,.101,.111)],LEATHER)
    body.profile(O,[(.565,.11,.119),(.577,.108,.118)],FLAME)
    body.ball((.157,.053,0),(.016,.028,.052),CHROME)
    body.ball((.168,.053,0),(.012,.017,.034),COAL)
    for k, _ in SIDES:
        lapel = [(.091,.549,k*.068),(.121,.503,k*.114),(.147,.419,k*.105),
                 (.157,.369,k*.064),(.16,.292,k*.015)]
        body.sweep(lapel,[.026,.053,.043,.027,.003],LEATHER,.42,14)
        body.sweep([(x+.013,y,z*.76) for x,y,z in lapel],.007,FLAME)
        body.ball((.154,.454,.095*k),(.008,.012,.012),CHROME)
        body.sweep([(.132,.178,k*.098),(.127,.27,k*.126)],.007,CHROME)
        body.sweep([(.091,.479,k*.178),(.014,.517,k*.207),(-.097,.485,k*.178)],
                   [.011,.023,.009],FLAME)
        for j in range(4):
            body.ball((.126,.119+j*.018,k*.118),(.005,.006,.006),CHROME,8,6)
    body.sweep([(.159,.114,.039),(.147,.214,.028),(.161,.298,.013)],.006,CHROME)
    body.sweep([(.089,.55,-.077),(.159,.449,-.037),(.166,.395,0),
                (.159,.449,.037),(.089,.55,.077)],.0045,CHROME)
    body.ball((.168,.38,0),(.009,.025,.018),GOLD)
    # 背部闪电徽记与双环，侧面同色臂章呼应。
    body.sweep([(-.155,.329+.144*sin(t*pi/24),.135*cos(t*pi/24)) for t in range(49)],.008,FLAME)
    body.sweep([(-.17,.49,-.078),(-.17,.304,.051),(-.17,.332,-.04),(-.17,.182,.082)],
               [.004,.033,.031,.002],CREAM,.21,12)
    body.add(root,"Torso",(0,.801,0))


def bodice(root):
    body = Part()
    neck(body, FOLK)
    body.profile(O,[(.041,.148,.17),(.185,.116,.138),(.28,.127,.15),(.36,.14,.174),
                    (.437,.136,.181),(.487,.111,.185),(.526,.096,.136),(.54,.079,.077)],TEAL)
    body.profile(O,[(.518,.087,.091),(.56,.081,.086),(.567,.08,.084)],LINEN)
    for k, _ in SIDES:
        body.sweep([(.073,.54,k*.056),(.113,.476,k*.04),(.143,.423,k*.021),(.142,.394,0)],
                   [.015,.018,.016,.009],LINEN,.54)
    body.sweep([(.141,.401,0),(.134,.36,.076),(.093,.326,.125),(.043,.313,.149)],.009,LINEN)
    body.sweep(curve([(.141,.403,0),(.145,.306,.014),(.119,.219,.047)]),.0037,GOLD)
    for i in range(3):
        body.ball((.149-.008*i,.385-.062*i,.005+.012*i),(.009,.01,.011),GOLD,12,7)
    body.profile(O,[(.069,.153,.175),(.138,.136,.159),(.151,.126,.153)],JADE)
    body.profile(O,[(.132,.14,.163),(.143,.134,.159)],GOLD)
    body.profile(O,[(.085,.154,.176),(.098,.15,.173)],CORAL)
    body.ball((.148,.109,-.04),(.013,.029,.031),GOLD)
    body.ball((.154,.109,-.04),(.011,.02,.022),0x8AD6CE)
    body.add(root,"Torso",(0,.801,0))


def skirt(root):
    cloth = Part()
    rings = [
        (-.581,LINEN),(-.566,LINEN),(-.563,JADE),(-.538,JADE),(-.532,GOLD),(-.526,GOLD),
        (-.519,TEAL),(-.496,TEAL),(-.481,TEAL),(-.467,TEAL),(-.451,TEAL),(-.436,TEAL),
        (-.418,TEAL),(-.388,TEAL),(-.316,TEAL),(-.24,TEAL),(-.156,TEAL),(-.075,TEAL),
        (.022,TEAL),(.068,TEAL),(.091,TEAL)
    ]

    def panel(i,t):
        y,rgb = rings[i]
        u = (.091-y)/.672
        fold = cos(16*t+u*.64)
        r = 1 + (.012+.04*u)*fold
        if 7 <= i <= 11:
            diamond = abs((t/tau*16+.5)%1-.5) + abs(i-9)/5
            if diamond < .35:
                rgb = GOLD if diamond < .12 else LINEN
        return ((.14+.243*u)*r*cos(t),y+.011*fold*u*u,(.163+.156*u)*r*sin(t)), pigment(rgb)*(.93+.12*fold)
    cloth.loft(128,len(rings),panel,False)
    obj = cloth.add(root,"Skirt",(0,.801,0))
    obj.shape_key_add(name="Rest")
    step = obj.shape_key_add(name="Stride")
    for v in step.data:
        u = max(0,(.085-v.co.z)/.67)
        v.co.x += max(v.co.x,0)*.62*sin(u*2.25)
        v.co.z += .032*u*u
    # 甲板坐姿将膝盖提到腰带以上。截面沿膝盖绕回脚踝，后片贴着甲板。
    drape(obj.shape_key_add(name="Deck"), rings, [
        (0,.14,.091,-.14,.091),(.10,.169,.203,-.156,-.035),
        (.28,.221,.371,-.09,-.093),(.38,.286,.414,-.011,-.099),
        (.52,.375,.373,.129,-.099),(.68,.477,.273,.242,-.097),
        (.8,.527,.196,.315,-.096),(1,.614,.066,.41,-.084)
    ])
    drape(obj.shape_key_add(name="Seat"), rings, [
        (0,.14,.091,-.14,.091),(.1,.239,.068,-.137,-.037),
        (.28,.394,.024,-.059,-.104),(.39,.452,-.013,.036,-.119),
        (.54,.499,-.081,.168,-.152),(.69,.509,-.169,.219,-.21),
        (.8,.518,-.251,.238,-.277),(1,.543,-.381,.243,-.397)
    ])


def drape(seated, rings, sections):
    for index, v in enumerate(seated.data):
        u = (.091-rings[index//128][0])/.672
        for a,b in zip(sections,sections[1:]):
            if u <= b[0]+.001:
                f = (u-a[0])/(b[0]-a[0])
                fx,fy,bx,by = [i+(j-i)*f for i,j in zip(a[1:],b[1:])]
                break
        t = index*tau/128
        front = .5+.5*cos(t)
        fold = cos(16*t+u*.64)
        v.co.x = bx+(fx-bx)*front+.009*fold*u
        v.co.z = by+(fy-by)*front+.006*fold*u
        v.co.y = -(.163+.114*sin(u*pi*.68))*(1+.028*fold)*sin(t)


def limbs(root, style, k, side):
    rock = style == ROCK
    sleeve, lower = Part(), Part()
    coat = COAL if rock else LINEN
    trim = FLAME if rock else TEAL
    sleeve.profile(O,[(-.371,.035,.031),(-.343,.069,.066),(-.299,.069,.067),(-.259,.082,.079),
                      (-.19,.075,.072),(-.084,.09,.087),(-.022,.095,.093),(.03,.08,.072),
                      (.054,.052,.05),(.063,.02,.02)],coat,pleats=.026)
    sleeve.profile(O,[(-.176,.085,.081),(-.094,.093,.089)],trim)
    sleeve.profile(O,[(-.149,.09,.087),(-.135,.092,.088)],CREAM if rock else GOLD)
    if rock:
        for j in range(3):
            sleeve.ball((.043*(j-1),-.059,k*(.095-.011*abs(j-1))),(.013,.013,.011),CHROME)
    sleeve.add(root,side+"Sleeve",(0,1.281,.203*k))
    lower.profile(O,[(-.36,.035,.034),(-.307,.041,.039),(-.13,.053,.049)],style.skin)
    lower.profile(O,[(-.246,.06,.058),(-.22,.071,.069),(-.187,.064,.063),
                     (-.103,.075,.072),(-.037,.07,.067),(.012,.067,.064),(.049,.033,.031)],coat,pleats=.02)
    lower.profile(O,[(-.254,.061,.06),(-.235,.073,.07),(-.195,.074,.072)],trim)
    lower.profile(O,[(-.228,.076,.074),(-.218,.075,.074)],CREAM)
    if rock:
        lower.profile(O,[(-.317,.051,.05),(-.264,.057,.056)],LEATHER)
        for j in range(8):
            lower.ball((.055*cos(j*pi/4),-.29,.055*sin(j*pi/4)),(.009,.01,.009),CHROME,8,5)
    else:
        lower.profile(O,[(-.3,.049,.049),(-.285,.051,.051)],GOLD)
    lower.add(root,side+"Cuff",(0,.962,.246*k))
    fingers(root,style,k,side)
    thigh, shin, shoe = Part(), Part(), Part()
    thigh.profile(O,[(-.435,.026,.024),(-.401,.074,.069),(-.36,.078,.075),
                     (-.265,.087,.08),(-.089,.105,.098),(.017,.098,.093),(.051,.049,.047)], style.pants)
    if rock:
        thigh.sweep([(.005,.003,.096*k),(.005,-.09,.099*k),(.005,-.27,.081*k),(.005,-.39,.073*k)],.009,FLAME)
    else:
        thigh.xyz = [(x*.77,z*.66,y) for x,z,y in thigh.xyz]
    thigh.add(root,side+"Thigh",(0,.801,.101*k))
    shin.profile(O,[(-.415,.044,.044),(-.317,.055,.055),(-.198,.066,.06),(-.144,.073,.069),
                    (-.058,.069,.065),(-.008,.074,.071),(.036,.058,.056),(.053,.022,.02)],
                 style.pants if rock else LINEN)
    shin.add(root,side+"Shin",(0,.415,.132*k))
    base = COAL if rock else JADE
    shoe.profile((.058,0,0),[(-.104,.145,.071),(-.095,.154,.076),(-.069,.155,.076)],LINEN,.72)
    shoe.profile((.058,0,0),[(-.073,.152,.074),(-.043,.15,.071),(-.018,.13,.063),(.012,.08,.049)],base,.77)
    shoe.profile(O,[(-.052,.085,.069),(.014,.076,.063),(.093 if rock else .034,.069,.061)],base)
    shoe.profile(O,[(.016,.08,.068),(.037,.076,.066)],trim if rock else GOLD)
    for i in range(3):
        x = .075+.03*i
        y = .017-.012*i
        shoe.sweep([(x,y-.018,-.049),(x,y,0),(x,y-.018,.049)],.005,LINEN if rock else CORAL)
    shoe.add(root,side+"Shoe",(0,.104,.132*k))


def generate():
    prepare_scene()
    for name, style, position in (("Rock",ROCK,-.56),("Folk",FOLK,.56)):
        root = node(None,name,(0,0,position))
        head = node(root,name+"Head",(.018,1.568,0))
        head.scale = (style.head,style.head*style.width,style.head)
        features(head,name,style,hair)
        if name == "Rock":
            jacket(root)
        else:
            root.scale = (.918,)*3
            bodice(root)
            skirt(root)
            braid(root)
        for k, side in SIDES:
            limbs(root,style,k,side)
    export_cast("musicians")


if __name__ == "__main__":
    generate()
