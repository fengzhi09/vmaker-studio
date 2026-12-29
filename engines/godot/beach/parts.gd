extends RefCounted

const CAST := ["吉他手", "领舞", "红衫舞者", "黄裙舞者", "蓝衣青年", "红裙舞者", "深蓝衣青年", "紫裙舞者", "蓝衫舞者"]

class Part:
	var id: int
	var label: String
	var parent: Part
	var objects: Array
	var edit := {}
	var delta := Transform3D.IDENTITY
	var tint := ""
	var hidden := false

	func pivot() -> Vector3:
		var mesh: MeshInstance3D = objects[0]
		return mesh.global_transform * mesh.get_aabb().get_center()

var parts: Array[Part] = []
var mapping := {}
var original := {}
var base_transform := Transform3D.IDENTITY
var fixed_count: int

func register(label: String, objects: Array, parent: Part = null) -> Part:
	var part := Part.new()
	part.id = parts.size() + 1
	part.label = label
	part.parent = parent
	part.objects = objects
	mapping[label] = part.id
	parts.append(part)
	return part

func actor(stage, i: int):
	var person: Node3D = stage.people[i]
	var model: String = stage.actors[i]._character
	var label: String = CAST[i]
	var body := register(label, [person.get_node(model + "Torso")])
	var head := person.get_node(model + "Head")
	var face := register(label + " · 脸部与头发", head.get_children(), body)
	for item in [["Skirt", "长裙"], ["Apron", "围裙"], ["Braid", "发辫"]]:
		var mesh := person.get_node_or_null(model + item[0])
		if mesh:
			register(label + " · " + item[1], [mesh], face if item[0] == "Braid" else body)
	for side in ["R", "L"]:
		var prefix: String = model + side
		var limb := label + (" · 右" if side == "R" else " · 左")
		var arm := register(limb + "臂", [person.get_node(prefix+"Sleeve"), person.get_node(prefix+"Cuff")], body)
		var hand := register(limb + "手", [person.get_node(prefix+"Hand")], arm)
		if side == "R" and i > 0:
			register(label + " · 荧光棒", [stage.handles[i-1]], hand)
		register(limb + "腿", [person.get_node(prefix+"Thigh"), person.get_node(prefix+"Shin"), person.get_node(prefix+"Shoe")], body)
	if i == 0:
		register("木吉他", [stage.guitar], body)

func _init(stage, with_fireworks: bool):
	for i in stage.people.size():
		actor(stage, i)
	var platform := register("木舞台", [stage.get_node("木舞台")])
	for side in ["-1", "1"]:
		register("左音箱" if side == "-1" else "右音箱", [stage.get_node("音箱"+side), stage.get_node("舞台灯"+side)], platform)
	register("舞台脚灯", [stage.get_node("脚灯")], platform)
	var fire := register("篝火堆", [stage.get_node("篝火堆")])
	register("火焰与火星", [stage.flames, stage.flame], fire)
	for i in range(1,5):
		register("灯笼立柱 " + str(i), [stage.get_node("灯笼"+str(i)), stage.get_node("灯光"+str(i))])
	register("彩旗与灯串", [stage.get_node("灯串-1"), stage.get_node("灯串1")])
	for i in 9:
		register("沙滩伞 " + str(i+1), [stage.get_node("阳伞"+str(i))])
	if with_fireworks:
		register("海上焰火", [stage.fireworks])
	fixed_count = parts.size()

static func vector(values: Array) -> Vector3:
	return Vector3(values[0], values[1], values[2])

static func transform(edit: Dictionary, center: Vector3, unit: float) -> Transform3D:
	var position := vector(edit.get("position", [0,0,0])) * unit
	var rotation := vector(edit.get("rotation", [0,0,0])) * (PI/180)
	var size := vector(edit.get("size", [1,1,1]))
	var basis := Basis.from_euler(rotation) * Basis.from_scale(size)
	return Transform3D(basis, center + position - basis * center)

func add_shape(stage, shape: Dictionary, center: Vector3, unit: float):
	var obj := MeshInstance3D.new()
	var form := Transform3D.IDENTITY
	match shape.shape:
		"box":
			obj.mesh = BoxMesh.new()
		"sphere":
			obj.mesh = SphereMesh.new()
		"cylinder", "cone":
			var cylinder := CylinderMesh.new()
			cylinder.height = 1.
			cylinder.top_radius = 0. if shape.shape == "cone" else .5
			obj.mesh = cylinder
		"torus":
			var ring := TorusMesh.new()
			ring.inner_radius = .3
			ring.outer_radius = .5
			obj.mesh = ring
			form.basis = Basis.from_scale(Vector3(1,1,5)) * Basis(Vector3.RIGHT, PI/2)
	var surface := StandardMaterial3D.new()
	surface.albedo_color = Color(shape.color)
	surface.metallic = shape.get("metalness", .16)
	surface.roughness = shape.get("roughness", .38)
	obj.material_override = surface
	obj.transform = Transform3D(Basis.from_scale(Vector3.ONE * unit), center) * transform(shape, Vector3.ZERO, 1) * form
	stage.add_child(obj)
	register("新增几何体 " + str(parts.size()), [obj])

func configure(stage, job: Dictionary) -> bool:
	var spec: Dictionary = job.spec
	var source: Dictionary = job.source
	if source.special.size() != parts.size() or job.partStart != parts.size() + 1:
		return false
	for label in mapping:
		if source.special.get(label) != mapping[label]:
			return false
	var edits := {}
	for item in spec.base.get("nodes", []):
		var label: String = job.names[str(int(item.node))]
		if not mapping.has(label):
			return false
		edits[label] = item
	var bounds: AABB
	for part in parts:
		part.edit = edits.get(part.label, {})
		part.hidden = part.edit.get("hidden",false) or (part.parent and part.parent.hidden) or source.get("omit",[]).has(float(part.id))
		part.tint = part.edit.get("tint", part.parent.tint if part.parent else spec.base.get("tint",""))
		for obj in part.objects:
			if obj is MeshInstance3D:
				var box: AABB = obj.global_transform * obj.get_aabb()
				bounds = bounds.merge(box) if bounds.has_volume() else box
			if part.hidden:
				obj.hide()
			elif part.tint and obj is MeshInstance3D and obj.material_override == stage.mat:
				obj.material_override = stage.mat.duplicate()
				obj.material_override.set_shader_parameter("tint", Color(part.tint))
			elif part.tint and obj is MeshInstance3D:
				var color := StandardMaterial3D.new()
				color.albedo_color = Color(part.tint)
				color.cull_mode = BaseMaterial3D.CULL_DISABLED
				obj.material_override = color
	var center := bounds.get_center()
	var unit := bounds.get_longest_axis_size() * .5
	base_transform = transform(spec.base, center, unit)
	for shape in spec.parts:
		add_shape(stage, shape, center, unit)
	return true

# 动作先求解。每级编辑围绕当前姿态的几何中心叠加，渲完还原以免位移逐帧累积。
func apply_edits():
	for i in fixed_count:
		var part := parts[i]
		if part.hidden:
			for obj in part.objects:
				obj.hide()
			continue
		part.delta = part.parent.delta if part.parent else base_transform
		if part.edit:
			part.delta *= transform(part.edit, part.pivot(), 1)
		if part.delta == Transform3D.IDENTITY:
			continue
		for obj in part.objects:
			original[obj] = obj.transform
			obj.global_transform = part.delta * obj.global_transform

func restore():
	for obj in original:
		obj.transform = original[obj]
	original.clear()

static func marker(id: int) -> StandardMaterial3D:
	var mat := StandardMaterial3D.new()
	mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	mat.cull_mode = BaseMaterial3D.CULL_DISABLED
	mat.albedo_color = Color8((id & 15) * 17, (id >> 4) * 17, 0)
	return mat

func prepare_mask(stage):
	var blank := marker(0)
	for mesh in stage.find_children("*","MeshInstance3D",true,false):
		mesh.material_override = blank
	for part in parts:
		var color := marker(part.id)
		for obj in part.objects:
			if obj is MeshInstance3D:
				obj.material_override = color
	var flat := Environment.new()
	flat.background_mode = Environment.BG_COLOR
	flat.background_color = Color.BLACK
	stage.camera.environment = flat
	stage.camera.attributes = null
	stage.mirror.get_parent().render_target_update_mode = SubViewport.UPDATE_DISABLED
	stage.sun.shadow_enabled = false
	stage.get_viewport().msaa_3d = Viewport.MSAA_DISABLED
	stage.get_window().size = Vector2i(320,180)

# 两个四位通道为色彩空间转换的舍入误差留出余量。
static func decode(image: Image):
	image.convert(Image.FORMAT_RGB8)
	var pixels := image.get_data()
	for i in range(0,pixels.size(),3):
		pixels[i] = roundi(pixels[i]/17.) + 16 * roundi(pixels[i+1]/17.)
		pixels[i+1] = 0
	image.set_data(image.get_width(),image.get_height(),false,Image.FORMAT_RGB8,pixels)
