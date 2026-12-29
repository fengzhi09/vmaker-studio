extends RefCounted

const Rig = preload("res://kinematics.gd")
const Props = preload("res://props.gd")
const X := Vector3.RIGHT
const Y := Vector3.UP
const Z := Vector3.BACK
const SADDLE := Props.BIKE_SADDLE + Y*.044
const AXLE := Props.BIKE_AXLE
const CRANK := .135
const LEVER := .147

static func add_pedals(bike: Node3D, props: Props) -> void:
	if bike.has_node("Crank"):
		return
	var crank := Node3D.new()
	crank.name = "Crank"
	bike.add_child(crank)
	crank.position = AXLE
	props.rod(-Z*.09,Z*.09,.016,Props.CHROME)
	for side in [-1.,1.]:
		var pin: Vector3 = X*side*CRANK+Z*side*LEVER
		props.rod(Z*.09*side,pin-Z*.057*side,.013,Props.CHROME)
		props.rod(pin-Z*.057*side,pin+Z*.05*side,.012,Props.CHROME)
		props.finish(crank)
	for side in [-1.,1.]:
		props.box(Vector3.ZERO,Vector3(.114,.024,.099),Props.INK)
		props.box(Vector3(0,.003,.05*side),Vector3(.08,.012,.005),Props.GOLD)
		var label := "LeftPedal" if side < 0 else "RightPedal"
		props.finish(crank,label).position = (X*CRANK+Z*LEVER)*side

# 车轮转动带动踏板，脚底始终落在水平踏板上。推车时曲柄保持静止。
static func turn(bike: Node3D, spin: float) -> void:
	var crank := bike.get_node_or_null("Crank") as Node3D
	if not crank:
		return
	var angle := spin*.5
	crank.rotation.z = angle
	for pedal in ["LeftPedal","RightPedal"]:
		crank.get_node(pedal).rotation.z = -angle

static func _arm(body: PackedFloat32Array, i: int, shoulder: Vector3, grip: Vector3, side: float) -> void:
	var elbow := Rig.joint(shoulder,grip,Vector3(-.65,-1,side*.65),.319,.326+.058)
	var wrist := grip+grip.direction_to(elbow)*.058
	Rig.put(body,i+9,shoulder)
	Rig.put(body,i+12,elbow)
	Rig.put(body,i+15,wrist)

# 原始骨点在人物局部空间。将座位、踏板和把手反算到该空间，身体缩放后仍落在接触点。
static func pose(body: PackedFloat32Array, height: float, spin: float, riding: bool) -> Vector3:
	var phase := -spin*.339*TAU/1.44
	var pelvis := SADDLE/height + Y*.066 if riding else Y*(.80+.025*pow(sin(phase),2))
	var lean := .195 if riding else .077
	var shoulders := pelvis + Vector3(lean,.46 if riding else .48,0)
	var origin := Vector3.ZERO if riding else Vector3(-.075,0,.53)
	Rig.put(body,0,pelvis)
	Rig.put(body,3,shoulders)
	Rig.put(body,6,shoulders+Vector3(lean*.19,.127,0))
	for side in 2:
		var i := 9+19*side
		var sign_z := -1. if side == 0 else 1.
		var hip := pelvis + Z*.101*sign_z
		var ankle: Vector3
		if riding:
			var pedal := AXLE + (X.rotated(Z,spin*.5)*CRANK + Z*LEVER)*sign_z
			ankle = pedal/height + Vector3(-.045,.112,0)
		else:
			var step := fposmod(phase+PI*side,TAU)/TAU
			var travel := .36-1.44*step if step < .5 else -.36+.72*smoothstep(.5,1,step)
			var lift := 0. if step < .5 else .105*pow(sin(step*TAU),2)
			ankle = Vector3(travel,.104+lift,.132*sign_z)
		Rig.put(body,i,hip)
		Rig.put(body,i+3,Rig.joint(hip,ankle,Vector3(1,0,.09*sign_z),.386,.381))
		Rig.put(body,i+6,ankle)
		body[i+18] = 0
		var shoulder := shoulders + Z*.203*sign_z
		if riding or side == 0:
			var handle := Props.BIKE_GRIP + Z*.253*(sign_z if riding else 1.)
			_arm(body,i,shoulder,(handle-origin)/height,sign_z)
		else:
			_arm(body,i,shoulder,shoulder+Vector3(.16*cos(phase),-.667,.08),sign_z)
	return origin
