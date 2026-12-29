extends SceneTree
## Godot 4.8 无头场景重建器（无需 Blender）。
## 读取 input.json（Three.js 场景草稿 spec.parts + 2×3 All-in-One 场景总设计图 JPEG + 主色），
## 用 Godot 原生网格、Image 切片贴图与 StandardMaterial3D 重现三维场景，并直接导出自包含 GLB 2.0。

func _init() -> void:
	var args: PackedStringArray = OS.get_cmdline_user_args()
	if args.size() != 2:
		push_error("SCENE_BUILDER 需要两个参数：input.json 与 output.glb")
		quit(2)
		return
	var input_path: String = args[0]
	var output_path: String = args[1]
	var code: int = run_build(input_path, output_path)
	quit(code)

func slice_textures(sheet_path: String) -> Dictionary:
	var out: Dictionary = {}
	if sheet_path == "" or not FileAccess.file_exists(sheet_path):
		return out
	var img: Image = Image.new()
	if img.load(sheet_path) != OK:
		return out
	var w: int = img.get_width()
	var h: int = img.get_height()
	if w < 64 or h < 64:
		return out
	if w >= int(h * 1.2):
		var cw: int = w / 3
		var ch: int = h / 2
		out["front"] = ImageTexture.create_from_image(img.get_region(Rect2i(0, 0, cw, ch)))
		out["side"] = ImageTexture.create_from_image(img.get_region(Rect2i(cw, 0, cw, ch)))
		out["top"] = ImageTexture.create_from_image(img.get_region(Rect2i(cw * 2, 0, w - cw * 2, ch)))
		out["mood"] = ImageTexture.create_from_image(img.get_region(Rect2i(0, ch, cw, h - ch)))
	else:
		out["front"] = ImageTexture.create_from_image(img)
	return out

func make_mat(color_hex: String, roughness: float, metallic: float, tex: Texture2D, emission_strength: float) -> StandardMaterial3D:
	var mat: StandardMaterial3D = StandardMaterial3D.new()
	var col: Color = Color.from_string(color_hex, Color(0.45, 0.5, 0.56))
	mat.roughness = clampf(roughness, 0.05, 1.0)
	mat.metallic = clampf(metallic, 0.0, 1.0)
	if tex != null:
		mat.albedo_color = Color(1.0, 1.0, 1.0)
		mat.albedo_texture = tex
		if emission_strength > 0.0:
			mat.emission_enabled = true
			mat.emission_texture = tex
			mat.emission_energy_multiplier = emission_strength
	else:
		mat.albedo_color = col
		if emission_strength > 0.0:
			mat.emission_enabled = true
			mat.emission = col
			mat.emission_energy_multiplier = emission_strength
	return mat

func build_mesh(shape: String, size: Vector3) -> Mesh:
	var sx: float = maxf(0.02, size.x)
	var sy: float = maxf(0.02, size.y)
	var sz: float = maxf(0.02, size.z)
	match shape:
		"sphere":
			var m: SphereMesh = SphereMesh.new()
			m.radius = maxf(sx, sz) * 0.5
			m.height = sy
			return m
		"cylinder":
			var m: CylinderMesh = CylinderMesh.new()
			m.top_radius = maxf(sx, sz) * 0.5
			m.bottom_radius = maxf(sx, sz) * 0.5
			m.height = sy
			return m
		"cone":
			var m: CylinderMesh = CylinderMesh.new()
			m.top_radius = 0.0
			m.bottom_radius = maxf(sx, sz) * 0.5
			m.height = sy
			return m
		"torus":
			var m: TorusMesh = TorusMesh.new()
			var outer: float = maxf(sx, sy) * 0.5
			m.outer_radius = outer
			m.inner_radius = maxf(0.01, outer * 0.6)
			return m
		_:
			var m: BoxMesh = BoxMesh.new()
			m.size = Vector3(sx, sy, sz)
			return m

func add_node(parent: Node3D, node_name: String, shape: String, pos: Vector3, size: Vector3, rot_deg: Vector3, mat: StandardMaterial3D) -> void:
	var mi: MeshInstance3D = MeshInstance3D.new()
	mi.name = node_name
	var mesh: Mesh = build_mesh(shape, size)
	mesh.surface_set_material(0, mat)
	mi.mesh = mesh
	mi.position = pos
	mi.rotation_degrees = rot_deg
	parent.add_child(mi)
	mi.owner = parent

func has_any(text: String, keywords: Array[String]) -> bool:
	for k in keywords:
		if text.contains(k):
			return true
	return false

func run_build(input_path: String, output_path: String) -> int:
	var f: FileAccess = FileAccess.open(input_path, FileAccess.READ)
	if f == null:
		push_error("无法读取 input.json")
		return 2
	var parsed: Variant = JSON.parse_string(f.get_as_text())
	if not (parsed is Dictionary):
		push_error("input.json 格式无效")
		return 2
	var data: Dictionary = parsed
	var sheet_path: String = str(data.get("sheet", ""))
	var accent_hex: String = str(data.get("color", "#ff502d"))
	var textures: Dictionary = slice_textures(sheet_path)

	var root: Node3D = Node3D.new()
	root.name = "SceneRoot"

	var spec_var: Variant = data.get("spec")
	var parts: Array = []
	if spec_var is Dictionary and spec_var.get("parts") is Array:
		parts = spec_var.get("parts")

	if parts.size() > 0:
		for i in parts.size():
			var part_var: Variant = parts[i]
			if not (part_var is Dictionary):
				continue
			var part: Dictionary = part_var
			var pname: String = str(part.get("name", "Part_%d" % i))
			var lower: String = pname.to_lower()
			var shape: String = str(part.get("shape", "box"))
			var col: String = str(part.get("color", "#7a8594"))
			var pos_arr: Array = part.get("position", [0, 0, 0]) if part.get("position") is Array else [0, 0, 0]
			var size_arr: Array = part.get("size", [1, 1, 1]) if part.get("size") is Array else [1, 1, 1]
			var rot_arr: Array = part.get("rotation", [0, 0, 0]) if part.get("rotation") is Array else [0, 0, 0]
			var pos: Vector3 = Vector3(float(pos_arr[0]), float(pos_arr[1]), float(pos_arr[2]))
			var size: Vector3 = Vector3(float(size_arr[0]), float(size_arr[1]), float(size_arr[2]))
			var rot: Vector3 = Vector3(float(rot_arr[0]), float(rot_arr[1]), float(rot_arr[2]))

			var tex: Texture2D = null
			var emit: float = 0.0
			if has_any(lower, ["地面", "地板", "路面", "ground", "floor"]):
				tex = textures.get("top")
			elif has_any(lower, ["主墙", "立面", "背景", "建筑", "店面", "幕墙", "facade", "wall"]):
				tex = textures.get("front")
				emit = 0.16 if tex != null else 0.0
			elif has_any(lower, ["侧墙", "侧楼", "左", "右", "side"]):
				tex = textures.get("side")
			elif has_any(lower, ["灯", "霓虹", "招牌", "光", "light", "neon", "sign"]):
				emit = 1.4
			elif size.y >= 2.2 and size.x >= 3.5 and size.z <= 1.5 and textures.has("front"):
				tex = textures.get("front")
				emit = 0.12

			var rough: float = float(part.get("roughness", 0.72))
			var metal: float = float(part.get("metalness", 0.08))
			var mat: StandardMaterial3D = make_mat(col, rough, metal, tex, emit)
			add_node(root, "Part_%d" % i, shape, pos, size, rot, mat)
	else:
		# 默认建筑纵深舞台
		var ground_mat: StandardMaterial3D = make_mat("#1b2430", 0.55, 0.1, textures.get("top"), 0.0)
		add_node(root, "StageGround", "box", Vector3(0, -0.1, 0), Vector3(16.0, 0.2, 12.0), Vector3.ZERO, ground_mat)

		var front_mat: StandardMaterial3D = make_mat("#393230", 0.68, 0.05, textures.get("front"), 0.18 if textures.has("front") else 0.0)
		add_node(root, "MainFacade", "box", Vector3(0, 3.2, -4.5), Vector3(14.0, 6.4, 0.4), Vector3.ZERO, front_mat)

		var side_mat: StandardMaterial3D = make_mat("#262d38", 0.72, 0.05, textures.get("side"), 0.0)
		add_node(root, "LeftWing", "box", Vector3(-6.8, 2.8, -1.2), Vector3(0.4, 5.6, 6.8), Vector3.ZERO, side_mat)
		add_node(root, "RightWing", "box", Vector3(6.8, 2.8, -1.2), Vector3(0.4, 5.6, 6.8), Vector3.ZERO, side_mat)

		var pillar_mat: StandardMaterial3D = make_mat("#4a423c", 0.6, 0.15, null, 0.0)
		for px in [-4.4, -2.0, 2.0, 4.4]:
			add_node(root, "Pillar_%s" % str(px).replace("-", "m").replace(".", "_"), "box", Vector3(px, 2.6, -3.4), Vector3(0.38, 5.2, 0.38), Vector3.ZERO, pillar_mat)

		var accent_mat: StandardMaterial3D = make_mat(accent_hex, 0.25, 0.2, null, 1.5)
		add_node(root, "Signboard", "box", Vector3(0, 4.6, -4.15), Vector3(4.2, 0.55, 0.18), Vector3.ZERO, accent_mat)
		add_node(root, "DoorGlow", "box", Vector3(0, 1.35, -4.2), Vector3(1.8, 2.7, 0.14), Vector3.ZERO, accent_mat)

	var doc: GLTFDocument = GLTFDocument.new()
	var state: GLTFState = GLTFState.new()
	var err: Error = doc.append_from_scene(root, state)
	if err != OK:
		root.free()
		push_error("GLTFDocument.append_from_scene 失败：%d" % err)
		return 3
	var werr: Error = doc.write_to_filesystem(state, output_path)
	root.free()
	if werr != OK:
		push_error("GLTFDocument.write_to_filesystem 失败：%d" % werr)
		return 4
	return 0
