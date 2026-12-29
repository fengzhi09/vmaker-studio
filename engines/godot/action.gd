extends RefCounted

const Take = preload("res://take.gd")
const Rig = preload("res://kinematics.gd")
const AXES := {
	"right": Vector3.RIGHT, "left": Vector3.LEFT, "up": Vector3.UP,
	"down": Vector3.DOWN, "forward": Vector3.FORWARD, "back": Vector3.BACK
}
const FLOATING := ["ribbon","birds","leaves","steam","boat"]
const ADDED := ["pet","reptile","car"]

var name: String
var axis: Vector3
var distance: float
var speed: float
var time: float
var shift: Vector3
var turn: Basis
var size: float
var meters: float
var _first: int
var _length: int
var _points := PackedVector3Array()
var _travel := PackedFloat32Array()
var _heading := PackedFloat32Array()

static func accepts(kind: String, action: String) -> bool:
	if action == "custom": return true
	match kind:
		"actor": return action in ["walk","run","wave"]
		"bike","car": return action in ["drive","brake"]
		"pet": return action in ["trot","wag"]
		"reptile": return action in ["crawl","bask"]
	if kind in FLOATING: return action in ["drift","bob"]
	return action in ["sway","pulse"]

func _init(data: Dictionary, length: int):
	name = data.get("name","")
	axis = AXES[data.get("direction","right")]
	distance = data.get("distance",0)
	speed = data.get("speed",1)
	_length = maxi(1,length-1)

# 速度调整路程的时间分布。首尾仍然是原点和设定距离。
func _progress(i: int) -> float:
	var u := float(i)/_length
	var t := u*speed/(1.+(speed-1.)*u)
	match name:
		"custom": return smoothstep(0.,1.,t)
		"brake": return 1.-pow(maxf(0,1.-t/.87),2)
		"drive": return t*t*(2.-t)
		"walk","run","trot","crawl","drift": return t
	return 0.

static func _ground(cue: Take.Cue) -> Vector3:
	if cue.op == "actor": return Take.Frame.point(cue.v,1)
	if cue.op == "deck": return Vector3(cue.v[1],Take.Frame.deck_height(cue.v[1]),cue.v[2])
	return Take.Frame.point(cue.v)

# 新物体沿跟拍主体的地面轨迹活动。机位摇动、缩放时保持原世界位置。
static func _subject(f: Take.Frame) -> int:
	var bike := -1
	for j in f.cues.size():
		var cue := f.cues[j]
		if cue.op == "actor": return j
		if cue.op == "bike": bike = j
	return bike

static func _floor(f: Take.Frame) -> float:
	var height := .54 if f.location=="dock" else .01
	for cue in f.cues:
		if cue.op!="box": continue
		var v := cue.v
		var top := v[1]+.5*v[4]
		if minf(v[3],v[5])<1. or top>f.target.y+.06: continue
		if absf(f.target.x-v[0])<=.5*v[3] and absf(f.target.z-v[2])<=.5*v[5]:
			height = maxf(height,top)
	return height

static func _placement(f: Take.Frame, kind: String, number: int, focus: int) -> Vector3:
	var p := f.target
	p.y = _ground(f.cues[focus]).y if focus >= 0 else _floor(f)
	var right := f.eye.direction_to(f.target).cross(Vector3.UP).normalized()
	var depth := right.cross(Vector3.UP)
	var side := 1. if number%2 else -1.
	var column := 1. if number < 3 else 2.25
	var gap := minf(1.,f.eye.distance_to(f.target)*tan(deg_to_rad(f.fov*.5)))
	if kind == "car":
		return p - right*side*column*gap*.93 - depth*.88
	var spacing := .61 if focus >= 0 else .55
	var front := .68 if focus >= 0 else .12
	if kind == "reptile":
		side *= -1
		spacing = 1.24 if focus >= 0 else .7
		front = .21
	return p + (right*side*column*spacing + depth*front)*gap

# 每个切镜独立求出逐帧的水平路程，单帧预览和顺序播放共用同一条曲线。
func plan(frames: Array[Take.Frame], start: int, kind: String, index: int, number: int) -> void:
	_first = start
	var opening := frames[start]
	var added := kind in ADDED
	var subject := _subject(opening) if added else index
	var placement := _placement(opening,kind,number,subject) if added else Vector3.ZERO
	var origin := _ground(opening.cues[subject]) if subject >= 0 else Vector3.ZERO
	var previous := origin
	var travel := Vector3.ZERO
	var total := 0.
	var heading := atan2(-axis.z,axis.x)
	for i in range(start,frames.size()):
		var frame := frames[i]
		if frame.cut != opening.cut or subject >= frame.cues.size(): break
		if subject >= 0 and frame.cues[subject].op != opening.cues[subject].op: break
		var source := _ground(frame.cues[subject]) if subject >= 0 else Vector3.ZERO
		var step := source-previous
		if name == "brake":
			step *= 1.-smoothstep(.48,.87,float(i)/_length)
		travel += step
		var p := travel + axis*_progress(i)*distance
		if not _points.is_empty():
			var delta := (p-_points[-1]).slide(Vector3.UP)
			total += delta.length()
			if delta.length_squared() > .00000001:
				heading = atan2(-delta.z,delta.x)
				if i == start+1: _heading[0] = heading
		_points.append(p)
		_travel.append(total)
		_heading.append(heading)
		previous = source
	for k in _points.size():
		if added:
			_points[k] += placement
		else:
			_points[k] += origin-_ground(frames[start+k].cues[index])

func seek(frame: int) -> void:
	time = frame*speed/30.
	shift = Vector3.ZERO
	turn = Basis.IDENTITY
	size = 1.
	if not _points.is_empty():
		var i := frame-_first
		shift = _points[i]
		meters = _travel[i]
		turn = Basis(Vector3.UP,_heading[i])
		return
	match name:
		"custom": shift = axis*distance*_progress(frame)
		"drift": shift = axis*distance*_progress(frame)+Vector3.UP*.05*sin(2.65*time)
		"bob": shift = axis*distance*sin(3.45*time)
		"sway":
			var hinge := axis.cross(Vector3.UP).normalized()
			if hinge.is_zero_approx(): hinge = Vector3.BACK
			turn = Basis(hinge,minf(.44,distance)*sin(4.15*time))
		"pulse": size += minf(.32,distance)*sin(4.5*time)

func actor(cue: Take.Cue, scale: float) -> void:
	var offset := 3 if cue.op=="deck" else 4
	if name == "wave":
		var lift := smoothstep(0.,.33,time)*smoothstep(0.,.33,_length*speed/30.-time)
		var shoulder := Take.Frame.point(cue.body,37)
		var hand := shoulder+Vector3(.23,.43,.25+.18*sin(time*8))
		var wrist := Take.Frame.point(cue.body,43).lerp(hand,lift)
		wrist.x += .33*sin(PI*lift)
		var elbow := Rig.joint(shoulder,wrist,Vector3(-.8,-1,.38),.319,.326)
		Rig.put(cue.body,40,elbow)
		Rig.put(cue.body,43,wrist)
		cue.v[offset+5] = lift
	elif name in ["walk","run"]:
		cue.v[offset+5] = 0
		cue.v[offset+8] = 0
		_stride(cue.body,meters/(Take.HEIGHTS[int(cue.v[0])]*scale),name=="run")

# 以着地脚的实际位移驱动步态。脚落地时在局部坐标系向后等速移动。
static func _stride(body: PackedFloat32Array, travel: float, running: bool) -> void:
	var stride := 1.8 if running else 1.22
	var contact := .34 if running else .52
	var phase := travel/stride
	var pelvis := Vector3.UP*(.796+(.06 if running else .018)*pow(sin(phase*TAU),2))
	var ankles: Array[Vector3] = []
	for side in 2:
		var step := fposmod(phase+side*.5,1.)
		var swing := smoothstep(contact,1.,step)
		var x := stride*(contact*.5-step+swing)
		var rise := sin(PI*maxf(0.,step-contact)/(1.-contact))
		var y := .104 + (.31 if running else .107)*rise*rise
		ankles.append(Vector3(x,y,-.132 if side==0 else .132))
		pelvis.y = minf(pelvis.y,y+sqrt(.766*.766-x*x-.001))
		body[27+19*side] = -rise*(.64 if running else .29)
	var torso := pelvis+Vector3(.162 if running else .046,.48,0)
	Rig.put(body,0,pelvis)
	Rig.put(body,3,torso)
	Rig.put(body,6,torso+Vector3(.025,.129,0))
	for side in 2:
		var idx := 9+side*19
		var z := -1. if side==0 else 1.
		var hip := pelvis+Vector3.BACK*.101*z
		var ankle := ankles[side]
		var knee := Rig.joint(hip,ankle,Vector3(1,0,z*.09),.386,.381)
		Rig.put(body,idx,hip)
		Rig.put(body,idx+3,knee)
		Rig.put(body,idx+6,ankle)
		var shoulder := torso+Vector3.BACK*.203*z
		var reach := .505 if running else .628
		var swing := (ankles[1-side].x-ankle.x)*(.54 if running else .42)
		var x := clampf(.093+swing,-.39,.44)
		var wrist := shoulder+Vector3(x,-sqrt(reach*reach-x*x-.004),.062*z)
		var elbow := Rig.joint(shoulder,wrist,Vector3(-.8,-1,z*.38),.319,.326)
		Rig.put(body,idx+9,shoulder)
		Rig.put(body,idx+12,elbow)
		Rig.put(body,idx+15,wrist)
