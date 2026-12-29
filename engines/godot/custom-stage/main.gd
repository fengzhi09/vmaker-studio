extends Node3D
## 自定义 GLB 场景 + 人物三维镜头渲染器。
## 从工作目录读取 input.json 以及可选的 scene.glb、actor_0.glb...，按分镜摄影参数输出逐帧 JPEG。

const WIDTH := 1280
const HEIGHT := 720
const FPS := 30
const JPEG_QUALITY := 0.94

var work := ""
var trouble := ""
var total_frames := 90
var framing := "全景"
var angle_mode := "平视"
var move_mode := "缓推"
var light_mode := "暖调侧光"

var camera := Camera3D.new()
var actor_nodes: Array[Node3D] = []
var actor_players: Array[AnimationPlayer] = []
var scene_bounds := AABB()
var has_scene := false
var focus := Vector3(0, 1.1, 0)
var base_dist := 5.5

func _ready() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1 or not args[0].is_absolute_path() or not DirAccess.dir_exists_absolute(args[0]):
		fail("需要有效的工作目录绝对路径")
		return
	work = args[0]
	if prepare():
		await render_frames()
	if trouble != "":
		fail(trouble)
	else:
		get_tree().quit(0)

func fail(msg: String) -> void:
	push_error("CUSTOM_STAGE " + msg)
	if work != "":
		var f := FileAccess.open(work.path_join("error.txt"), FileAccess.WRITE)
		if f:
			f.store_string(msg + "\n")
	get_tree().quit(2)

func load_glb(path: String) -> Node3D:
	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	if doc.append_from_file(path, state, 0, work.path_join("external")) != OK:
		return null
	var root := doc.generate_scene(state, float(FPS), false, false)
	return root as Node3D

func compute_bounds(node: Node) -> AABB:
	var result := AABB()
	var found := false
	var stack: Array[Node] = [node]
	while stack.size() > 0:
		var cur: Node = stack.pop_back()
		if cur is MeshInstance3D and cur.mesh:
			var b: AABB = cur.global_transform * cur.mesh.get_aabb()
			result = b if not found else result.merge(b)
			found = true
		for c in cur.get_children():
			stack.append(c)
	return result

func collect_players(node: Node) -> void:
	if node is AnimationPlayer:
		node.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
		var chosen := ""
		for anim in node.get_animation_list():
			if anim != "RESET":
				chosen = anim
				break
		if chosen != "":
			node.assigned_animation = chosen
			actor_players.append(node)
	for c in node.get_children():
		collect_players(c)

func prepare() -> bool:
	var cfg_file := FileAccess.open(work.path_join("input.json"), FileAccess.READ)
	if cfg_file == null:
		trouble = "缺少 input.json"
		return false
	var parsed: Variant = JSON.parse_string(cfg_file.get_as_text())
	if not (parsed is Dictionary):
		trouble = "input.json 格式无效"
		return false
	total_frames = clampi(int(parsed.get("frames", 90)), 1, 1800)
	var cam: Dictionary = parsed.get("camera", {}) if parsed.get("camera") is Dictionary else {}
	framing = str(cam.get("framing", "全景"))
	angle_mode = str(cam.get("angle", "平视"))
	move_mode = str(cam.get("move", "缓推"))
	light_mode = str(cam.get("light", "暖调侧光"))

	# 1. 加载 Blender 重建的场景 GLB（若存在）
	var scene_path := work.path_join("scene.glb")
	if FileAccess.file_exists(scene_path):
		var scene_node := load_glb(scene_path)
		if scene_node == null:
			trouble = "无法解析自定义场景 scene.glb"
			return false
		add_child(scene_node)
		var sb := compute_bounds(scene_node)
		if sb.size.length() > 0.01:
			# 将场景居中放置并令底部对齐 y = 0
			scene_node.position = Vector3(-sb.get_center().x, -sb.position.y, -sb.get_center().z)
			scene_bounds = compute_bounds(scene_node)
			has_scene = true

	# 2. 加载自定义人物 GLB（支持 actor_0.glb, actor_1.glb...）
	var actor_idx := 0
	var actor_paths: Array[String] = []
	while FileAccess.file_exists(work.path_join("actor_%d.glb" % actor_idx)):
		actor_paths.append(work.path_join("actor_%d.glb" % actor_idx))
		actor_idx += 1

	var actor_count := actor_paths.size()
	for i in actor_count:
		var actor := load_glb(actor_paths[i])
		if actor == null:
			trouble = "无法解析人物模型 actor_%d.glb" % i
			return false
		add_child(actor)
		var ab := compute_bounds(actor)
		var h := maxf(0.1, ab.size.y)
		# 统一归一化人物身高到约 1.72m，避免不同建模工具尺度不一致
		var scale_factor := 1.72 / h
		actor.scale = Vector3.ONE * scale_factor
		var ab2 := compute_bounds(actor)
		var spread := 1.15
		var offset_x := (float(i) - (float(actor_count) - 1.0) * 0.5) * spread
		var offset_z := 1.2 if has_scene else 0.0
		actor.position = Vector3(offset_x - ab2.get_center().x, -ab2.position.y, offset_z - ab2.get_center().z)
		collect_players(actor)
		actor_nodes.append(actor)

	if not has_scene and actor_nodes.size() == 0:
		trouble = "缺少场景或人物 GLB 模型"
		return false

	# 3. 确定镜头焦点与距离
	var framing_map: Dictionary = {"特写": 1.35, "近景": 2.1, "中景": 3.1, "全景": 4.8, "远景": 7.2}
	var scene_framing_map: Dictionary = {"特写": 0.45, "近景": 0.62, "中景": 0.78, "全景": 0.95, "远景": 1.25}
	if actor_nodes.size() > 0:
		var focus_y := 1.35 if framing in ["近景", "特写"] else (1.15 if framing == "中景" else 0.95)
		focus = Vector3(0.0, focus_y, 1.2 if has_scene else 0.0)
		base_dist = float(framing_map.get(framing, 4.8))
	else:
		focus = scene_bounds.get_center()
		var span := maxf(2.0, scene_bounds.size.length())
		base_dist = span * float(scene_framing_map.get(framing, 0.95))

	setup_lighting()
	camera.fov = 36.0
	camera.near = 0.05
	camera.far = 300.0
	add_child(camera)
	camera.current = true
	return true

func setup_lighting() -> void:
	var world := WorldEnvironment.new()
	var env := Environment.new()
	env.background_mode = Environment.BG_COLOR
	var key := DirectionalLight3D.new()
	var fill := DirectionalLight3D.new()
	key.shadow_enabled = true

	match light_mode:
		"晨雾侧光":
			env.background_color = Color(0.16, 0.22, 0.30)
			env.ambient_light_color = Color(0.65, 0.75, 0.88)
			env.ambient_light_energy = 0.75
			key.light_color = Color(1.0, 0.92, 0.80)
			key.light_energy = 1.6
			key.rotation_degrees = Vector3(-24, -55, 0)
		"正午顺光":
			env.background_color = Color(0.24, 0.34, 0.48)
			env.ambient_light_color = Color(0.85, 0.88, 0.95)
			env.ambient_light_energy = 0.9
			key.light_color = Color(1.0, 0.98, 0.94)
			key.light_energy = 1.9
			key.rotation_degrees = Vector3(-60, 15, 0)
		"夕阳逆光":
			env.background_color = Color(0.22, 0.13, 0.16)
			env.ambient_light_color = Color(0.82, 0.56, 0.46)
			env.ambient_light_energy = 0.65
			key.light_color = Color(1.0, 0.68, 0.38)
			key.light_energy = 2.0
			key.rotation_degrees = Vector3(-16, 155, 0)
		"冷调侧光":
			env.background_color = Color(0.06, 0.09, 0.15)
			env.ambient_light_color = Color(0.45, 0.60, 0.85)
			env.ambient_light_energy = 0.65
			key.light_color = Color(0.62, 0.84, 1.0)
			key.light_energy = 1.75
			key.rotation_degrees = Vector3(-28, 60, 0)
		_:
			# 暖调侧光（默认影视夜/室内光）
			env.background_color = Color(0.07, 0.09, 0.13)
			env.ambient_light_color = Color(0.55, 0.58, 0.68)
			env.ambient_light_energy = 0.65
			key.light_color = Color(1.0, 0.82, 0.58)
			key.light_energy = 1.8
			key.rotation_degrees = Vector3(-32, -40, 0)

	fill.light_color = Color(0.55, 0.72, 0.95)
	fill.light_energy = 0.6
	fill.rotation_degrees = Vector3(-20, 130, 0)
	env.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	world.environment = env
	add_child(world)
	add_child(key)
	add_child(fill)

func update_frame(frame_idx: int) -> void:
	var u := 0.0 if total_frames <= 1 else float(frame_idx) / float(total_frames - 1)
	var t := float(frame_idx) / float(FPS)

	# 驱动骨骼动画；静态 GLB 人物加轻微呼吸/微动
	for p in actor_players:
		var anim_len := p.current_animation_length
		if anim_len > 0.01:
			p.seek(fmod(t, anim_len), true)
	if actor_players.size() == 0:
		for i in actor_nodes.size():
			var a := actor_nodes[i]
			a.rotation.y = sin(t * 0.9 + float(i)) * 0.08

	var angle_map: Dictionary = {"仰拍": -12.0, "平视": 7.0, "俯拍": 24.0, "高位俯拍": 42.0}
	var pitch_deg: float = float(angle_map.get(angle_mode, 7.0))
	var yaw_deg := 10.0
	var dist := base_dist

	match move_mode:
		"缓推":
			dist = lerpf(base_dist * 1.18, base_dist * 0.86, u)
		"后拉":
			dist = lerpf(base_dist * 0.86, base_dist * 1.22, u)
		"弧移":
			yaw_deg = lerpf(-22.0, 22.0, u)
		"跟拍":
			yaw_deg = lerpf(-12.0, 12.0, u)
			dist = lerpf(base_dist * 1.04, base_dist * 0.96, u)
		_:
			yaw_deg = 8.0

	var pitch := deg_to_rad(pitch_deg)
	var yaw := deg_to_rad(yaw_deg)
	var offset := Vector3(
		sin(yaw) * cos(pitch) * dist,
		sin(pitch) * dist,
		cos(yaw) * cos(pitch) * dist
	)
	camera.position = focus + offset
	camera.look_at(focus, Vector3.UP)

func render_frames() -> void:
	var frames_dir := work.path_join("frames")
	DirAccess.make_dir_recursive_absolute(frames_dir)
	var vp := get_viewport()
	for i in total_frames:
		update_frame(i)
		await RenderingServer.frame_post_draw
		var img := vp.get_texture().get_image()
		if img == null:
			trouble = "第 %d 帧渲染图像为空" % (i + 1)
			return
		var out_path := frames_dir.path_join("%06d.jpg" % i)
		if img.save_jpg(out_path, JPEG_QUALITY) != OK:
			trouble = "保存第 %d 帧失败" % (i + 1)
			return
