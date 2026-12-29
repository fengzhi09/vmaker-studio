extends RefCounted

# 入口只读求解后的数值。镜头内同一列绑定同一物体，cut 后重新安排。
const COUNTS := {
	"dock": [0], "river": [0], "lake": [0], "light": [5], "cam": [8], "orbit": [8],
	"boat": [5], "actor": [13, 17], "deck": [12, 16], "bike": [3, 4, 5],
	"basket": [4], "lantern": [4], "reed": [4], "birds": [4], "leaves": [4],
	"steam": [4], "ripple": [3], "ribbon": [5], "box": [8], "ball": [5],
	"line": [8], "pole": [3], "cord": [4], "carry": [1], "scarf": [1],
	"joints": [48], "wheels": [3]
}
const HEIGHTS := [1.0, 1.0, 0.679, 0.918, 1.0]

class Cue:
	var op: String
	var v: PackedFloat32Array
	var body: PackedFloat32Array
	var transform := Transform3D.IDENTITY
	var node: Node3D

class Cut:
	var sight: Array[Vector3] = []
	var lower_canopy := {}

	func obstructs(bounds: AABB) -> bool:
		for i in range(0, sight.size(), 2):
			if bounds.intersects_segment(sight[i], sight[i+1]) != null:
				return true
		return false

class Frame:
	var time: float
	var location: String
	var eye: Vector3
	var target: Vector3
	var fov := 0.0
	var aperture: float
	var light := PackedFloat32Array([.35, .26, .23, -1, .04])
	var cues: Array[Cue] = []
	var cut: Cut

	func camera(op: String, v: PackedFloat32Array) -> void:
		eye = point(v)
		target = point(v, 3)
		if op == "orbit":
			target = eye
			var ray := Vector3.BACK.rotated(Vector3.LEFT, deg_to_rad(clampf(v[4], -85, 85)))
			eye += ray.rotated(Vector3.UP, deg_to_rad(v[3])) * maxf(.06, v[5])
		fov = clampf(v[6], 10, 110)
		aperture = clampf(v[7], 0, 12)

	func plan() -> void:
		cut.sight.append_array([eye, target])
		var boats: Array[int] = []
		var people: Array[Vector3] = []
		var forward := eye.direction_to(target)
		var right := forward.cross(Vector3.UP).normalized()
		var up := right.cross(forward)
		for i in cues.size():
			var cue := cues[i]
			var v := cue.v
			if cue.op == "boat":
				boats.append(i)
				var yaw := Basis(Vector3.UP, -deg_to_rad(v[2]))
				var roll := Basis(Vector3.RIGHT, .019 * sin(time * 1.67))
				var pitch := Basis(Vector3.BACK, .013 * sin(time * 2.25))
				var heave := .021 * sin(time * 2.18) + .014 * sin(time * .9)
				cue.transform = Transform3D(yaw * roll * pitch, Vector3(v[0], heave, v[1]))
			if cue.op != "actor" and cue.op != "deck":
				continue
			var deck := cue.op == "deck"
			var pose := 3 if deck else 4
			var p := point(v, 1)
			if deck:
				p = Vector3(v[1], deck_height(v[1]), v[2])
			var actor := Basis(Vector3.UP, -deg_to_rad(v[pose])).scaled(Vector3.ONE * HEIGHTS[int(v[0])])
			cue.transform = Transform3D(actor, p)
			if deck:
				cue.transform = cues[boats.back()].transform * cue.transform
			var chest := 1.36 - maxf((.69 if deck else .23) * v[pose+8], .44 * v[pose+11])
			var focus := cue.transform * Vector3(0, chest, 0)
			var delta := focus - eye
			var h := delta.dot(forward) * tan(deg_to_rad(fov/2))
			if h > 0 and absf(delta.dot(right)) < h*1.78+.25 and absf(delta.dot(up)) < h+.38:
				people.append(focus)
				cut.sight.append_array([eye, focus])
		var canopy := AABB(Vector3(-2.56,1.13,-.84), Vector3(2.37,.97,1.68))
		for i in boats:
			var inv := cues[i].transform.inverse()
			for focus in people:
				if canopy.intersects_segment(inv * eye, inv * focus) != null:
					cut.lower_canopy[i] = true

	static func point(v: PackedFloat32Array, start := 0) -> Vector3:
		return Vector3(v[start], v[start+1], v[start+2])

	static func deck_height(x: float) -> float:
		return .39 + .4 * pow(absf(x)/3.37, 3)

var frames: Array[Frame] = []
var line_number := 1

func read(path: String) -> bool:
	var file := FileAccess.open(path, FileAccess.READ)
	if not file:
		return false
	var header := file.get_line().split(" ", false)
	if header.size() != 2 or not header[0].is_valid_int() or not header[1].is_valid_int():
		return false
	var count := int(header[1])
	if count < 1 or count > 1800:
		return false
	var cut := Cut.new()
	for i in count:
		var f := Frame.new()
		f.time = (int(header[0])+i) / 30.0
		f.cut = cut
		if not read_frame(file, f):
			return false
		f.plan()
		frames.append(f)
		cut = f.cut
	return file.get_buffer(file.get_length()-file.get_position()).get_string_from_utf8().strip_edges().is_empty()

func read_frame(file: FileAccess, f: Frame) -> bool:
	var waiting := ""
	var boat := false
	var actor := false
	for index in 100:
		var row := file.get_line().strip_edges()
		line_number += 1
		if row == "cut" and index == 0:
			f.cut = Cut.new()
			continue
		if row == "end":
			return waiting.is_empty() and f.fov > 0 and not f.location.is_empty()
		var fields := row.split(" ", false)
		if fields.is_empty():
			return false
		var op := fields[0]
		if not COUNTS.has(op) or not fields.size()-1 in COUNTS[op]:
			return false
		var v := PackedFloat32Array()
		for i in range(1, fields.size()):
			if not fields[i].is_valid_float() or absf(float(fields[i])) > 16777215:
				return false
			v.append(float(fields[i]))
		if waiting != "":
			if op != waiting:
				return false
			f.cues.back().body = v
			waiting = ""
			continue
		match op:
			"joints", "wheels":
				return false
			"dock", "river", "lake":
				if f.location != "": return false
				f.location = op
				continue
			"cam", "orbit":
				if f.fov != 0: return false
				f.camera(op, v)
				if f.eye.direction_to(f.target).cross(Vector3.UP).is_zero_approx(): return false
				continue
			"light":
				f.light = v
				continue
			"boat":
				boat = true
			"actor", "deck":
				if op == "deck" and not boat: return false
				if v[0] != int(v[0]) or v[0] < 0 or v[0] >= HEIGHTS.size(): return false
				v.resize(16 if op == "deck" else 17)
				waiting = "joints"
				actor = true
			"bike":
				waiting = "wheels"
			"carry", "scarf", "pole", "cord":
				if not actor: return false
		var cue := Cue.new()
		cue.op = op
		cue.v = v
		f.cues.append(cue)
	return false
