extends "res://model.gd"

const Rig = preload("res://kinematics.gd")
const Action = preload("res://action.gd")
const FUR := Color("#d9772c")
const IVORY := Color("#fff2ce")
const BLACK := Color("#1b1921")
const JADE := Color("#39865a")
const LIME := Color("#a9db62")
const TYRE := Color("#20222e")
const ENAMEL := Color("#de4732")
const GLASS := Color("#295779")
const RIM := Color("#dadbe2")
const RADIUS := .224

func build(parent: Node3D, kind: String) -> void:
	if kind == "car":
		_car(parent)
		return
	var dog := kind == "pet"
	if dog:
		_dog(parent)
	else:
		_lizard(parent)
	var fur := FUR if dog else JADE
	var trim := IVORY if dog else LIME
	var joint := .054 if dog else .03
	for i in 4:
		var key := str(i)
		rod(Vector3.ZERO,-Y*.16,joint,fur,10,joint*.77)
		orb(Vector3.ZERO,Vector3.ONE*joint*1.17,fur)
		finish(parent,"Upper"+key)
		rod(Vector3.ZERO,-Y*.16,joint*.76,fur,10,joint*.52)
		orb(Vector3.ZERO,Vector3.ONE*joint*.79,fur)
		finish(parent,"Lower"+key)
		if dog:
			orb(X*.014,Vector3(.059,.035,.046),trim,12)
			for j in [-1.,0.,1.]:
				orb(Vector3(.051,0,j*.022),Vector3(.023,.023,.015),trim)
		else:
			for j in [-1.,0.,1.]:
				var toe := Vector3(.066,0,j*.035)
				rod(Vector3.ZERO,toe,.014,trim,7,.009)
				orb(toe,Vector3(.016,.008,.011),trim)
		finish(parent,"Paw"+key)
	for i in 8:
		var width := (.042 if dog else .054)*(1.-i*.099)
		var color := fur if i<6 else trim
		rod(Vector3.ZERO,-X*.081,width,color,10,width-.004)
		orb(Vector3.ZERO,Vector3.ONE*width,color)
		finish(parent,"Tail"+str(i))

func _dog(parent: Node3D) -> void:
	orb(Vector3.ZERO,Vector3(.325,.161,.148),FUR,20,12)
	orb(Vector3(.11,-.049,0),Vector3(.189,.121,.134),IVORY,16,9)
	rod(X*.157,X*.276+Y*.143,.139,FUR,16,.112)
	rod(X*.233+Y*.086,X*.276+Y*.143,.127,Color("#208da0"),20,.133)
	orb(Vector3(.357,.06,0),Vector3.ONE*.034,GOLD)
	finish(parent,"Body")
	orb(Vector3.ZERO,Vector3(.177,.175,.196),FUR,24,16)
	orb(Vector3(.107,-.058,0),Vector3(.124,.089,.146),IVORY,20,10)
	orb(Vector3(.218,-.022,0),Vector3(.037,.026,.045),BLACK,16,9)
	orb(Vector3(.205,-.107,0),Vector3(.019,.046,.043),Color("#f18275"),14,7)
	for z: float in [-1,1]:
		var spot := Vector3(.14,.028,.095*z)
		orb(spot,Vector3(.026,.036,.028),BLACK,14,8)
		orb(spot+Vector3(.018,.014,.012*z),Vector3.ONE*.009,Color.WHITE)
		orb(Vector3(.104,.089,.101*z),Vector3(.036,.021,.031),IVORY)
		var ear := Vector3(-.031,.094,.122*z)
		var tip := Vector3(-.054,.243,.175*z)
		rod(ear,tip,.076,FUR,10,.01)
		rod(ear+X*.051,tip+X*.007-Y*.026,.037,Color("#ac4d39"),8,.004)
		rod(Vector3(.213,-.088,0),Vector3(.194,-.079,z*.081),.008,BLACK)
	finish(parent,"Head")

func _lizard(parent: Node3D) -> void:
	orb(Vector3.ZERO,Vector3(.247,.082,.105),JADE,20,10)
	orb(-Y*.026,Vector3(.214,.061,.091),LIME,18,9)
	rod(X*.14,X*.256,.069,JADE,12,.061)
	for i in range(-4,5):
		var p := Vector3(i*.042,.063,0)
		rod(p,p+Vector3(-.022,.057-.007*absf(i),0),.019,LIME,6,.001)
		for side: float in [-1,1]:
			orb(p+Vector3(0,-.04,.099*side*(1.-i*i*.018)),Vector3.ONE*.012,GOLD)
	finish(parent,"Body")
	orb(Vector3.ZERO,Vector3(.128,.086,.106),JADE,18,10)
	orb(Vector3(.072,-.028,0),Vector3(.105,.056,.083),LIME,16,8)
	for z: float in [-1,1]:
		var spot := Vector3(.031,.055,.078*z)
		orb(spot,Vector3.ONE*.046,GOLD,14,8)
		orb(spot+Vector3(.019,0,.033*z),Vector3(.014,.031,.013),BLACK)
		orb(spot+Vector3(.025,.012,.043*z),Vector3.ONE*.007,Color.WHITE)
		orb(Vector3(.145,.008,.042*z),Vector3.ONE*.006,INK)
		rod(Vector3(.16,-.036,.04*z),Vector3(.088,-.033,z*.084),.005,INK)
	finish(parent,"Head")

func _car(parent: Node3D) -> void:
	box(Y*.276,Vector3(2.34,.212,.97),TYRE)
	box(Y*.45,Vector3(2.5,.338,1.02),ENAMEL)
	box(Y*.611,Vector3(2.42,.072,1.04),ENAMEL)
	box(Vector3(-.131,1.031,0),Vector3(1.268,.083,.96),IVORY)
	for side: float in [-1.,1.]:
		var b := Vector3(.85,.64,.506*side)
		var c := Vector3(.456,1.009,.463*side)
		var d := Vector3(-.726,1.009,.463*side)
		var a := Vector3(-.932,.64,.506*side)
		quad(a,b,c,d,GLASS)
		rod(a,d,.038,IVORY)
		rod(c,b,.038,IVORY)
		rod(Vector3(-.148,.632,.509*side),Vector3(-.148,1.005,.468*side),.025,TYRE)
		rod(a,b,.012,RIM)
		rod(Vector3(-.85,.53,.517*side),Vector3(-.698,.53,.517*side),.015,IVORY)
		orb(Vector3(.642,.723,.542*side),Vector3(.086,.046,.08),ENAMEL,12)
		box(Vector3(1.256,.506,.36*side),Vector3(.022,.091,.202),tint(IVORY,1,.96))
		box(Vector3(-1.256,.506,.36*side),Vector3(.022,.13,.129),tint(RED,1,.96))
		box(Vector3(1.25*side,.328,0),Vector3(.107,.063,1.036),RIM)
	quad(Vector3(.85,.64,-.506),Vector3(.85,.64,.506),Vector3(.456,1.009,.463),Vector3(.456,1.009,-.463),GLASS)
	quad(Vector3(-.932,.64,-.506),Vector3(-.932,.64,.506),Vector3(-.726,1.009,.463),Vector3(-.726,1.009,-.463),GLASS)
	box(Vector3(1.252,.45,0),Vector3(.022,.12,.441),TYRE)
	finish(parent,"Body")
	for i in 4:
		var side := 1. if i%2 else -1.
		rod(-Z*.085,Z*.085,RADIUS,TYRE,28)
		rod(Z*.085*side,Z*.092*side,.151,RIM,28)
		rod(Z*.092*side,Z*.095*side,.127,TYRE,28)
		for j in 5:
			rod(Z*.097*side,Z*.097*side+X.rotated(Z,j*TAU/5)*.131,.02,RIM)
		rod(Z*.095*side,Z*.113*side,.042,RIM,12)
		finish(parent,"Wheel"+str(i)).position = Vector3(.808 if i<2 else -.808,RADIUS,.49*side)

static func animate(node: Node3D, kind: String, motion: Action, size: float) -> void:
	var meters := motion.meters/size
	if kind=="car":
		for i in 4: node.get_node("Wheel"+str(i)).rotation.z = -meters/RADIUS
		return
	var dog := kind=="pet"
	var t := motion.time
	var stride := .674 if dog else .346
	var phase := meters/stride
	var gait := sin(TAU*phase)
	var body := node.get_node("Body") as Node3D
	body.position.y = (.364+.027*gait*gait if dog else .148)+.006*sin(4*t)
	body.rotation.y = gait*(.062 if dog else .221)
	var head := node.get_node("Head") as Node3D
	var lift := .5-.5*cos(3.7*t) if motion.name=="bask" else 0.
	head.position = body.transform*Vector3(.29 if dog else .253,.202 if dog else .034+.062*lift,0)
	head.rotation = Vector3(0,.13*sin(t*2.1),.062*sin(t*3.7)+lift*.294)
	var wag := motion.name=="wag"
	var tail := body.transform*Vector3(-.252 if dog else -.197,.046 if dog else 0,0)
	for i in 8:
		var segment := node.get_node("Tail"+str(i)) as Node3D
		var swing := (1.18 if wag else .35)*sin((12. if wag else 4.)*t-i*.145)
		if not dog: swing = .41*sin(TAU*phase-i*.49)+.102*sin(t*3.-i*.3)
		segment.position = tail
		segment.rotation = Vector3(0,swing,-.41-.313*i if dog else .148)
		tail = segment.transform*(-X*.081)
	for i in 4:
		_leg(node,body,i,dog,phase,stride)

# 斜对腿同步，接地期爪子抵消根节点平移。蜥蜴的膝肘向两侧张开。
static func _leg(root: Node3D, body: Node3D, i: int, dog: bool, phase: float, stride: float) -> void:
	var z := 1. if i%2 else -1.
	var x := 1. if i<2 else -1.
	var step := fposmod(phase+(.5 if x==z else 0.),1.)
	var travel := stride*(.25-step+smoothstep(.5,1.,step))
	var lift := (.095 if dog else .037)*pow(maxf(0.,-sin(TAU*step)),2)
	var hip := body.transform*Vector3(x*(.191 if dog else .136),-.041 if dog else -.013,z*(.101 if dog else .077))
	var paw := Vector3(x*.19+travel,(.035 if dog else .014)+lift,z*(.113 if dog else .196))
	var guide := Vector3(-x,.14,.15*z) if dog else Vector3(-x*.56,.12,z)
	var length := .195 if dog else .121
	var knee := Rig.joint(hip,paw,guide,length,length)
	var key := str(i)
	var upper := root.get_node("Upper"+key) as Node3D
	var lower := root.get_node("Lower"+key) as Node3D
	upper.transform = _limb(hip,knee)
	lower.transform = _limb(knee,paw)
	root.get_node("Paw"+key).position = paw

static func _limb(a: Vector3, b: Vector3) -> Transform3D:
	var basis := Basis(Quaternion(Vector3.DOWN,a.direction_to(b)))
	basis.y *= a.distance_to(b)/.16
	return Transform3D(basis,a)
