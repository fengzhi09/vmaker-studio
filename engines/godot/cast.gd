extends RefCounted

const MODEL := "res://cast/ensemble.glb"
const NAMES := ["Old", "Man", "Boy", "Girl", "Young"]
const MUSICIANS := "res://cast/musicians.glb"
const LOOK := "res://look.json"
# 动作编号、GLB 根节点、可换色衣料的原始色号。文件路径不来自素材数据。
const WARDROBE := {
	"old": [0, "Old", "#27505a"],
	"man": [1, "Man", "#f2e4c7"],
	"boy": [2, "Boy", "#fff3db"],
	"girl": [3, "Girl", "#eba230"],
	"young": [4, "Young", "#1f4467"],
	"rock": [4, "Rock", "#e44035"],
	"folk": [3, "Folk", "#34887c"],
}
const SIDES := ["L", "R"]

# 同类角色复用网格，保留各自的表情、骨点和手持物坐标。
var _templates: Dictionary[String, PackedScene] = {}

var _slot := -1
var _character := ""
var _label := ""
var _dye: ShaderMaterial
var _look_loaded := false

func _read_look() -> bool:
	if not FileAccess.file_exists(LOOK):
		return true
	var look: Variant = JSON.parse_string(FileAccess.get_file_as_string(LOOK))
	if not look is Dictionary:
		return false
	if not look.has("characterAsset"):
		return true
	var asset: Variant = look.characterAsset
	if not asset is Dictionary or asset.get("kind") != "character" or not WARDROBE.has(asset.get("model")):
		return false
	var color: Variant = asset.get("color")
	if not color is String or color.length() != 7 or not color.begins_with("#") or not Color.html_is_valid(color):
		return false
	var style: Array = WARDROBE[asset.model]
	_slot = style[0]
	_character = style[1]
	if asset.get("name") is String:
		_label = asset.name
	if style[2] != color:
		var rgb := Color(style[2])
		_dye = ShaderMaterial.new()
		_dye.shader = preload("res://cast/dye.gdshader")
		_dye.set_shader_parameter("original", Vector3(pow(rgb.r,2.2),pow(rgb.g,2.2),pow(rgb.b,2.2)))
		_dye.set_shader_parameter("chosen",Color(color))
	return true

func display_name(id: int) -> String:
	if id == _slot and _label:
		return _label
	return ["老船工","米白衣青年","男孩","姑娘","青年船工"][id]

static func _has_parts(model: Node3D, name: String) -> bool:
	if not model or not model.get_node_or_null(name+"Torso") is MeshInstance3D:
		return false
	var head := model.get_node_or_null(name+"Head")
	if not head:
		return false
	for part in ["Face", "Eyes", "Lids", "Brows", "Mouth"]:
		if not head.get_node_or_null(head.name+part) is MeshInstance3D:
			return false
	for side in SIDES:
		for part in ["Thigh", "Shin", "Shoe", "Sleeve", "Cuff", "Hand"]:
			if not model.get_node_or_null(name+side+part) is MeshInstance3D:
				return false
	if head.get_node(head.name+"Mouth").get_blend_shape_count() < 2:
		return false
	if model.get_node(name+"RHand").get_blend_shape_count() < 1:
		return false
	if name == "Folk":
		var skirt := model.get_node_or_null("FolkSkirt") as MeshInstance3D
		return skirt and skirt.get_blend_shape_count() >= 3 and model.has_node("FolkBraid")
	if name == "Boy" and not model.has_node("BoyTie"):
		return false
	if name == "Girl":
		var apron := model.get_node_or_null("GirlApron") as MeshInstance3D
		return apron and apron.get_blend_shape_count() >= 1
	return true

func _load_cast(file: String, names: Array) -> bool:
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	var result := document.append_from_file(file, state)
	if result != OK:
		push_error("角色模型读取失败 %s (%s)" % [file, error_string(result)])
		return false
	var scene := document.generate_scene(state)
	if not scene:
		push_error("角色模型未生成场景 " + file)
		return false
	var templates: Dictionary[String, PackedScene] = {}
	for name: String in names:
		var model := scene.get_node_or_null(name) as Node3D
		if not _has_parts(model, name):
			scene.free()
			push_error("角色部件不完整 " + name)
			return false
		for part in model.find_children("*", "Node3D", true, false):
			part.owner = model
		var template := PackedScene.new()
		if template.pack(model) != OK:
			push_error("角色无法打包 " + name)
			scene.free()
			return false
		templates[name] = template
	scene.free()
	_templates.merge(templates)
	return true

func make_actor(id: int) -> Node3D:
	if not _look_loaded:
		if not _read_look():
			push_error("look.json 的人物配置无效")
			return null
		_look_loaded = true
	if id < 0 or id >= NAMES.size():
		return null
	var name: String = _character if id == _slot else NAMES[id]
	if not _templates.has(name):
		var musicians := name == "Rock" or name == "Folk"
		if not _load_cast(MUSICIANS if musicians else MODEL, ["Rock","Folk"] if musicians else NAMES):
			return null
	var root := _templates[name].instantiate() as Node3D
	root.transform = Transform3D.IDENTITY
	if _dye and id == _slot:
		for part in ["Torso", "LSleeve", "RSleeve", "LCuff", "RCuff", "LThigh", "RThigh", "LShoe", "RShoe", "Skirt"]:
			var cloth := root.get_node_or_null(name+part) as MeshInstance3D
			if cloth:
				cloth.material_override = _dye
	return root

static func _point(values: PackedFloat32Array, i: int) -> Vector3:
	return Vector3(values[i], values[i+1], values[i+2])

# 衣袖和裤腿均沿自身 -Y 制作，根据求解后的两端位置对准关节。
static func _align(piece: Node3D, origin: Vector3, direction: Vector3, length: float) -> void:
	var axis := direction.normalized()
	var x := axis.cross(Vector3.BACK).normalized()
	if x.is_zero_approx():
		x = Vector3.RIGHT
	piece.transform = Transform3D(Basis(x, direction/length, x.cross(axis)), origin)

static func _side(root: Node3D, prefix: String, v: PackedFloat32Array, side: int, wave: float, carry: float) -> Vector3:
	var i := 9+19*side
	var hip := _point(v, i)
	var knee := _point(v, i+3)
	var ankle := _point(v, i+6)
	var shoulder := _point(v, i+9)
	var elbow := _point(v, i+12)
	var wrist := _point(v, i+15)
	if prefix.begins_with("Folk") and hip.y < .5:
		var sit := 1.0-smoothstep(.12, .5, hip.y)
		if side == 1:
			sit *= 1.0-wave
		var sign_z := -1.0 if side == 0 else 1.0
		var rest := Vector3(.057,-.273,sign_z*.146)
		var grip := Vector3(.33,-.34,sign_z*.236)
		if side == 0 and carry > 0:
			rest = Vector3(.019,-.254,-.179)
			grip = Vector3(.243,-.159,-.378)
		elbow = elbow.lerp(shoulder+rest, sit)
		wrist = wrist.lerp(shoulder+grip, sit)
	elif prefix == "FolkL" and carry > 0:
		# 篮沿半径为 0.27 米。转动整条手臂向外让位，保留肘部弯曲和两段臂长。
		var lift := clampf(.62*carry, 0, .85)
		elbow = shoulder + (elbow-shoulder).rotated(Vector3.RIGHT, lift)
		wrist = shoulder + (wrist-shoulder).rotated(Vector3.RIGHT, lift)
	_align(root.get_node(prefix+"Thigh"), hip, hip-knee, .386)
	_align(root.get_node(prefix+"Shin"), knee, knee-ankle, .381)
	var shoe := root.get_node(prefix+"Shoe") as Node3D
	shoe.transform = Transform3D(Basis(Vector3.BACK, v[i+18]), ankle)
	_align(root.get_node(prefix+"Sleeve"), shoulder, shoulder-elbow, .319)
	var cuff := root.get_node(prefix+"Cuff") as Node3D
	_align(cuff, elbow, elbow-wrist, .326)
	var hand := root.get_node(prefix+"Hand") as MeshInstance3D
	hand.transform = Transform3D(cuff.basis.orthonormalized(), wrist)
	if side == 1:
		hand.rotate_object_local(Vector3.UP, -wave*PI*.5)
		hand.set_blend_shape_value(0, wave)
	return hand.transform * Vector3(0, -.058, 0)

static func _face(head: Node3D, id: int, pose: PackedFloat32Array, time: float) -> void:
	var smile := clampf(pose[2], 0, 1)
	var pitch := deg_to_rad(clampf(pose[3], -32, 32)) + .012*sin(time*2.5+id)
	var yaw := -deg_to_rad(clampf(pose[4], -80, 80)) + .018*sin(time*1.9+id)
	head.rotation = Vector3(.022*sin(time*1.43+id), yaw, pitch)
	var blink := absf(fposmod(time+id*.812, 3.46)-1.73)
	var closed := maxf(clampf(pose[10], 0, 1), 1 - smoothstep(.032,.113,blink))
	closed = maxf(closed, smoothstep(.75,.85,smile))
	var eyes := head.get_node(head.name+"Eyes") as Node3D
	var lids := head.get_node(head.name+"Lids") as Node3D
	eyes.visible = closed < .78
	eyes.scale.y = maxf(.12, 1-.16*smile-closed)
	lids.visible = not eyes.visible
	var brows := head.get_node(head.name+"Brows") as Node3D
	brows.position.y = .003*sin(time*2.87+id) + .005*smile - .005*closed
	var mouth := head.get_node(head.name+"Mouth") as MeshInstance3D
	var voice := .45+.34*sin(time*22)+.21*sin(time*36.1)
	mouth.set_blend_shape_value(0, smile)
	mouth.set_blend_shape_value(1, clampf(pose[7], 0, 1)*voice)

static func _dress(root: Node3D, torso: Node3D, head: Node3D, joints: PackedFloat32Array, pose: PackedFloat32Array, time: float) -> void:
	var skirt := root.get_node("FolkSkirt") as MeshInstance3D
	skirt.position = torso.position
	var stride := smoothstep(.15, .30, maxf(joints[12], joints[31]))
	var sit := clampf(pose[8],0,1)
	var deck := 1.0-smoothstep(.12,.57,torso.position.y)
	skirt.set_blend_shape_value(0, stride*(1-sit))
	skirt.set_blend_shape_value(1, sit*deck)
	skirt.set_blend_shape_value(2, sit*(1-deck))
	var braid := root.get_node("FolkBraid") as Node3D
	braid.position = head.position + Vector3(-.19,-.065,.09*sin(head.rotation.y))
	braid.rotation = Vector3(.065*sin(2.7*time) + head.rotation.y*.17, 0, -.13 + .04*sin(time*3.1))

## 接收 HumanFrame 的 48 个局部骨点分量，返回同一坐标系中的左右手握点。
func pose_actor(root: Node3D, id: int, joints: PackedFloat32Array, pose: PackedFloat32Array, time: float, carry_scale: float = 0.0) -> Array[Vector3]:
	var name: String = _character if id == _slot else NAMES[id]
	var pelvis := _point(joints, 0)
	var shoulder := _point(joints, 3)
	var neck := _point(joints, 6)
	var torso := root.get_node(name+"Torso") as Node3D
	_align(torso, pelvis, shoulder-pelvis, .48)
	var head := root.get_node(name+"Head") as Node3D
	_face(head, id, pose, time)
	head.position = neck + head.basis * Vector3(.018, .158, 0)
	if id == 2:
		var tie := root.get_node("BoyTie") as Node3D
		tie.transform = torso.transform
		tie.visible = pose[12] < .5
	if name == "Folk":
		_dress(root, torso, head, joints, pose, time)
	if name == "Girl":
		var apron := root.get_node("GirlApron") as MeshInstance3D
		apron.transform = torso.transform
		var knee_x := maxf(joints[12], joints[31])
		apron.set_blend_shape_value(0, smoothstep(.17, .37, knee_x))
	var hands: Array[Vector3] = []
	var wave := smoothstep(.4, .93, pose[5])
	for side in 2:
		hands.append(_side(root, name+SIDES[side], joints, side, wave, carry_scale))
	return hands
