extends Node3D
## 三维导演的离线渲染器。
## 只读工作目录里的 model.glb 和 input.json，写 facts.json、still.png 或 frames/ 下的逐帧图片。
## 镜头进度和动作时间都由帧号直接算出，不读墙钟，同样的输入得到同样的画面。
## 这里不从输入接收任何路径或代码，模型里的外部资源引用一律解析到不存在的目录。

const WIDTH := 1280
const HEIGHT := 720
const FPS := 30
const FOV := 30.0
const MOVES := ["fixed", "push", "orbit"]
const MODES := ["still", "clip"]
const MAX_INPUT_BYTES := 65536
const MAX_ACTIONS := 64
const MAX_NAME := 64
## 主体在画面里最多占到的比例，其余留给背景和地面。
const FIT_WIDTH := 0.9
const FIT_HEIGHT := 0.8
const ORBIT_SWEEP := 52.0
const PUSH_PULLBACK := 0.32
const JPEG_QUALITY := 0.95
const TEXTURES := ["albedo_texture", "normal_texture", "roughness_texture", "metallic_texture", "emission_texture", "ao_texture"]
const SKY := """
shader_type sky;

uniform vec3 zenith;
uniform vec3 horizon;
uniform vec3 halo;
uniform float halo_strength;
uniform vec3 facing;

void sky() {
	vec3 color = mix(horizon, zenith, smoothstep(-0.25, 0.75, EYEDIR.y));
	float spot = max(dot(EYEDIR, facing), 0.0);
	float stripe = pow(abs(EYEDIR.x), 9.0) * smoothstep(-0.4, 0.3, EYEDIR.y);
	COLOR = color + vec3(1.55, 1.68, 1.85) * stripe + halo * pow(spot, 10.0) * halo_strength;
}
"""

var work := ""
var trouble := ""
var code := 1
var move := ""
var light := ""
var seconds := 0.0
var angle := 0.0
var tilt := 0.0
var action := ""
var mode := ""
var at := 0.5
var bounds := AABB()
var boxed := false
var extent := 1.0
var focus := Vector3.ZERO
## 机位与主体中心的距离，推近的终点和环绕全程都按它保持主体完整。
var reach := 0.0
var meshes := 0
var skeletons := 0
var actions: Array[Dictionary] = []
var players: Array[AnimationPlayer] = []
var parts: Array[MeshInstance3D] = []
var polished := {}
var fresh := {}
var camera := Camera3D.new()

func _ready() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1 or not args[0].is_absolute_path() or not DirAccess.dir_exists_absolute(args[0]):
		refuse(2, "需要且只需要一个已存在的工作目录绝对路径")
	else:
		work = args[0]
		if prepare():
			await render()
	if trouble != "":
		fail(trouble)
	else:
		get_tree().quit(0)

func refuse(exit_code: int, message: String) -> bool:
	trouble = message
	code = exit_code
	return false

func fail(message: String) -> void:
	push_error("DIRECTOR " + message)
	if work != "":
		var file := FileAccess.open(work.path_join("error.txt"), FileAccess.WRITE)
		if file:
			file.store_string(message + "\n")
	get_tree().quit(code)

func prepare() -> bool:
	if not read_input():
		return false
	var path := work.path_join("model.glb")
	if not FileAccess.file_exists(path):
		return refuse(3, "工作目录缺少 model.glb")
	var doc := GLTFDocument.new()
	var state := GLTFState.new()
	# 外部资源一律指向不存在的目录，模型只能带着自己的内嵌资源进来。
	if doc.append_from_file(path, state, 0, work.path_join("external")) != OK:
		return refuse(3, "model.glb 无法解析")
	var model := doc.generate_scene(state, float(FPS), false, false)
	if model == null:
		return refuse(3, "model.glb 无法生成场景")
	add_child(model)
	survey(model)
	if not boxed:
		return refuse(3, "model.glb 没有可见的网格")
	actions.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["name"] < b["name"])
	if action != "" and not choose_action():
		return false
	if action != "" and skeletons == 0:
		for step in 25:
			pose(seconds * step / 24.0)
			for part in parts:
				cover(part.global_transform * part.mesh.get_aabb())
		pose(0.0)
	extent = bounds.size.length()
	focus = bounds.get_center()
	for part in parts:
		part.extra_cull_margin = extent
	var file := FileAccess.open(work.path_join("facts.json"), FileAccess.WRITE)
	if file == null:
		return refuse(5, "无法写入 facts.json")
	file.store_string(JSON.stringify({"meshes": meshes, "skeletons": skeletons, "animations": actions}, "\t"))
	build_stage()
	return trouble == ""

func read_input() -> bool:
	var file := FileAccess.open(work.path_join("input.json"), FileAccess.READ)
	if file == null:
		return refuse(2, "工作目录缺少 input.json")
	if file.get_length() > MAX_INPUT_BYTES:
		return refuse(2, "input.json 超过大小上限")
	var data: Variant = JSON.parse_string(file.get_as_text())
	if not (data is Dictionary) or not only(data, ["shot", "mode", "at"]):
		return refuse(2, "input.json 不是约定结构的对象")
	var take: Variant = data.get("shot")
	if not (take is Dictionary) or not only(take, ["move", "light", "seconds", "angle", "tilt", "action"]):
		return refuse(2, "镜头参数不是约定结构的对象")
	if not (take.get("move") in MOVES):
		return refuse(2, "运镜方式无效")
	if not (take.get("light") in ["studio", "warm", "stage"]):
		return refuse(2, "灯光方案无效")
	move = take["move"]
	light = take["light"]
	if not take.has("seconds"):
		return refuse(2, "镜头参数缺少时长")
	seconds = number(take, "seconds", 0.0, 1.0, 10.0)
	angle = number(take, "angle", 25.0, -180.0, 180.0)
	tilt = number(take, "tilt", 12.0, -10.0, 60.0)
	if trouble != "":
		return false
	if not is_equal_approx(seconds * 2.0, roundf(seconds * 2.0)):
		return refuse(2, "镜头时长需为 0.5 秒的整数倍")
	var pick: Variant = take.get("action")
	if pick != null:
		if typeof(pick) != TYPE_STRING or pick == "" or pick.length() > MAX_NAME:
			return refuse(2, "动作名无效")
		action = pick
	var kind: Variant = data.get("mode")
	if not (kind in MODES):
		return refuse(2, "出图方式无效")
	mode = kind
	if mode == "still" and data.has("at"):
		at = number(data, "at", 0.5, 0.0, 1.0)
	return trouble == ""

func only(data: Dictionary, keys: Array) -> bool:
	for key in data:
		if not (key in keys):
			return false
	return true

func number(data: Dictionary, key: String, fallback: float, low: float, high: float) -> float:
	if not data.has(key):
		return fallback
	var value: Variant = data[key]
	if typeof(value) != TYPE_FLOAT and typeof(value) != TYPE_INT:
		refuse(2, "镜头的 %s 不是数字" % key)
		return fallback
	if not is_finite(value) or value < low or value > high:
		refuse(2, "镜头的 %s 超出范围 %s 到 %s" % [key, low, high])
		return fallback
	return value

func survey(node: Node) -> void:
	var part := node as MeshInstance3D
	if part and part.mesh:
		meshes += 1
		for surface in part.mesh.get_surface_count():
			polish(part.get_surface_override_material(surface))
			polish(part.mesh.surface_get_material(surface))
		if part.is_visible_in_tree():
			parts.append(part)
			cover(part.global_transform * part.mesh.get_aabb())
	var rig := node as Skeleton3D
	if rig:
		skeletons += 1
		if rig.is_visible_in_tree():
			for bone in rig.get_bone_count():
				cover_point(rig.global_transform * rig.get_bone_global_rest(bone).origin)
	var actor := node as AnimationPlayer
	if actor:
		list_actions(actor)
	# 渲染器不出声、不模拟，模型自带的播放和刚体只保持原样。
	if node is AudioStreamPlayer or node is AudioStreamPlayer2D or node is AudioStreamPlayer3D:
		node.set("autoplay", "")
	var body := node as RigidBody3D
	if body:
		body.freeze = true
	for child in node.get_children():
		survey(child)

## 运行时生成的贴图没有多级渐远，远处和斜看会闪烁，这里补上。
func polish(material: Material) -> void:
	if material == null or polished.has(material) or not (material is BaseMaterial3D):
		return
	polished[material] = true
	for slot in TEXTURES:
		var texture: Variant = material.get(slot)
		if not (texture is ImageTexture):
			continue
		# 金属度和粗糙度共用一张贴图，同一张只处理一次。
		if not fresh.has(texture):
			var image: Image = texture.get_image()
			if image == null:
				continue
			if not image.has_mipmaps():
				image.generate_mipmaps(slot == "normal_texture")
			fresh[texture] = ImageTexture.create_from_image(image)
		material.set(slot, fresh[texture])

func cover(box: AABB) -> void:
	bounds = box if not boxed else bounds.merge(box)
	boxed = true

func cover_point(point: Vector3) -> void:
	bounds = AABB(point, Vector3.ZERO) if not boxed else bounds.expand(point)
	boxed = true

func list_actions(player: AnimationPlayer) -> void:
	players.append(player)
	player.callback_mode_process = AnimationMixer.ANIMATION_CALLBACK_MODE_PROCESS_MANUAL
	for take in player.get_animation_list():
		# RESET 是导入器为恢复初始姿势生成的，不是模型自带的动作。
		if take == "RESET" or take.length() > MAX_NAME or not named(take) or actions.size() >= MAX_ACTIONS:
			continue
		var known := false
		for item in actions:
			if item["name"] == take:
				known = true
		if not known:
			actions.append({"name": take, "seconds": snappedf(player.get_animation(take).length, 0.0001)})

func named(text: String) -> bool:
	if text.strip_edges() == "":
		return false
	for i in text.length():
		var point := text.unicode_at(i)
		if point < 0x20 or point == 0x7f or (point >= 0xd800 and point <= 0xdfff):
			return false
	return true

## 选中模型里已有的片段，之后由 pose 逐帧定位。名字首尾的空白不影响匹配。
func choose_action() -> bool:
	var found := false
	for player in players:
		var take := action if player.has_animation(action) else ""
		if take == "":
			for known in player.get_animation_list():
				if String(known).strip_edges() == action:
					take = known
		if take != "":
			player.play(take)
			found = true
	return true if found else refuse(4, "模型里没有名为「%s」的动作" % action)

func orbit_vector(azimuth: float, elevation: float) -> Vector3:
	var a := deg_to_rad(azimuth)
	var e := deg_to_rad(elevation)
	return Vector3(sin(a) * cos(e), sin(e), cos(a) * cos(e))

## 让包围盒的八个角都落在画面安全框内的最近机位。方位角 0 表示站在主体的 +Z 正面。
func fit(direction: Vector3) -> float:
	var forward := -direction
	var right := forward.cross(Vector3.UP).normalized()
	var up := right.cross(forward)
	var span := tan(deg_to_rad(FOV * 0.5))
	var best := extent * 0.5
	for i in 8:
		var v := bounds.position + Vector3(i & 1, (i >> 1) & 1, (i >> 2) & 1) * bounds.size - focus
		var wide := absf(v.dot(right)) / (span * WIDTH / HEIGHT * FIT_WIDTH)
		var tall := absf(v.dot(up)) / (span * FIT_HEIGHT)
		best = maxf(best, maxf(wide, tall) - v.dot(forward))
	return best

func place_camera(progress: float) -> void:
	var azimuth := angle
	var distance := reach
	match move:
		"push":
			distance *= 1.0 + PUSH_PULLBACK * (1.0 - smoothstep(0.0, 1.0, progress))
		"orbit":
			azimuth += ORBIT_SWEEP * (progress - 0.5)
	var direction := orbit_vector(azimuth, tilt)
	camera.look_at_from_position(focus + direction * distance, focus, Vector3.UP)

func pose(clock: float) -> void:
	for player in players:
		if player.current_animation == "":
			continue
		var length := player.get_animation(player.current_animation).length
		player.seek(fposmod(clock, length) if length > 0.0 else 0.0, true)

func build_stage() -> void:
	var look: Dictionary = looks()[light]
	reach = fit(orbit_vector(angle, tilt))
	if move == "orbit":
		# 环绕时机位绕过各个方位，全程取最远的那个，主体大小才不会忽大忽小。
		for step in 13:
			reach = maxf(reach, fit(orbit_vector(angle + ORBIT_SWEEP * (step / 12.0 - 0.5), tilt)))
	var world := WorldEnvironment.new()
	world.environment = atmosphere(look)
	add_child(world)
	# 三点布光跟着机位：主光在左上并投出阴影，辅光在右侧补亮，轮廓光从背后勾边。
	add_light(angle - 42.0, 50.0, look["key"], look["key_energy"], true)
	add_light(angle + 56.0, 16.0, look["fill"], look["fill_energy"], false)
	add_light(angle + 150.0, 34.0, look["rim"], look["rim_energy"], false)
	build_floor(look)
	add_child(camera)
	camera.fov = FOV
	camera.near = maxf(extent * 0.004, 0.002)
	camera.far = reach + extent * 70.0
	camera.current = true
	print("DIRECTOR meshes=%d skeletons=%d actions=%d bounds=%s extent=%.4f reach=%.4f" % [meshes, skeletons, actions.size(), bounds, extent, reach])

func looks() -> Dictionary:
	return {
		"studio": {
			"zenith": Color("2b313a"), "horizon": Color("0a0c10"), "halo": Color("46505e"), "halo_strength": 0.6,
			"floor": Color("4f565e"), "edge": 0.22, "gloss": 0.3,
			"ambient": Color("93a7c4"), "bounce": 0.5,
			"key": Color("fff3e2"), "key_energy": 1.2, "fill": Color("cfe0ff"), "fill_energy": 0.36,
			"rim": Color("ffffff"), "rim_energy": 1.25, "exposure": 1.0, "glow": 0.3, "saturation": 1.04,
		},
		"warm": {
			"zenith": Color("3d2617"), "horizon": Color("0f0805"), "halo": Color("553a32"), "halo_strength": 0.75,
			"floor": Color("62544f"), "edge": 0.25, "gloss": 0.55,
			"ambient": Color("c08a62"), "bounce": 0.55,
			"key": Color("ffdfcc"), "key_energy": 1.25, "fill": Color("d4ddff"), "fill_energy": 0.4,
			"rim": Color("ffb067"), "rim_energy": 1.3, "exposure": 1.0, "glow": 0.4, "saturation": 1.06,
		},
		"stage": {
			"zenith": Color("15102a"), "horizon": Color("050308"), "halo": Color("3b315d"), "halo_strength": 1.0,
			"floor": Color("26262e"), "edge": 0.2, "gloss": 0.16,
			"ambient": Color("6f6fa8"), "bounce": 0.6,
			"key": Color("ffffff"), "key_energy": 1.25, "fill": Color("8fb0ff"), "fill_energy": 0.42,
			"rim": Color("6ff0ff"), "rim_energy": 1.5, "exposure": 0.95, "glow": 0.6, "saturation": 1.08,
		},
	}

func atmosphere(look: Dictionary) -> Environment:
	var environment := Environment.new()
	# 天空只做上下渐变和主体背后的一团亮斑，亮斑跟着机位，深色主体也能从背景里分出来。
	var heavens := ShaderMaterial.new()
	var shader := Shader.new()
	shader.code = SKY
	heavens.shader = shader
	for tone in ["zenith", "horizon", "halo"]:
		heavens.set_shader_parameter(tone, (look[tone] as Color).srgb_to_linear())
	heavens.set_shader_parameter("halo_strength", look["halo_strength"])
	heavens.set_shader_parameter("facing", -orbit_vector(angle, 0.0))
	var sky := Sky.new()
	sky.sky_material = heavens
	sky.radiance_size = Sky.RADIANCE_SIZE_256
	environment.background_mode = Environment.BG_SKY
	environment.sky = sky
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.ambient_light_color = look["ambient"]
	environment.ambient_light_energy = look["bounce"]
	environment.reflected_light_source = Environment.REFLECTION_SOURCE_SKY
	environment.tonemap_mode = Environment.TONE_MAPPER_ACES
	environment.tonemap_exposure = look["exposure"]
	environment.tonemap_white = 6.0
	environment.ssao_enabled = true
	environment.ssao_radius = extent * 0.16
	environment.ssao_intensity = 1.35
	environment.ssr_enabled = look["gloss"] < 0.7
	environment.ssr_max_steps = 56
	environment.ssr_fade_in = 0.25
	environment.ssr_fade_out = 1.8
	environment.ssr_depth_tolerance = extent * 0.2
	environment.glow_enabled = true
	environment.glow_intensity = look["glow"]
	environment.glow_strength = 0.9
	environment.glow_bloom = 0.02
	environment.glow_blend_mode = Environment.GLOW_BLEND_MODE_SOFTLIGHT
	environment.glow_hdr_threshold = 1.1
	environment.glow_hdr_scale = 2.0
	for level in range(1, 6):
		environment.set_glow_level(level, true)
	# 深度雾从主体身后开始，把远处的地面化成天边的颜色，地面和天空之间不留接缝。
	environment.fog_enabled = true
	environment.fog_mode = Environment.FOG_MODE_DEPTH
	environment.fog_light_color = look["halo"].darkened(0.32)
	environment.fog_density = 1.0
	environment.fog_depth_begin = reach + extent * 0.6
	environment.fog_depth_end = reach + extent * 3.8
	environment.fog_sky_affect = 1.0
	environment.adjustment_enabled = true
	environment.adjustment_saturation = look["saturation"]
	environment.adjustment_contrast = 1.03
	return environment

func add_light(azimuth: float, elevation: float, tone: Color, energy: float, shadows: bool) -> void:
	var lamp := DirectionalLight3D.new()
	lamp.light_color = tone
	lamp.light_energy = energy
	lamp.light_angular_distance = 0.6 if shadows else 2.0
	lamp.shadow_enabled = shadows
	lamp.shadow_bias = extent * 0.02
	lamp.shadow_normal_bias = extent * 0.12
	lamp.shadow_blur = 1.2
	lamp.directional_shadow_mode = DirectionalLight3D.SHADOW_ORTHOGONAL
	lamp.directional_shadow_max_distance = reach + extent * 1.5
	add_child(lamp)
	lamp.look_at(lamp.global_position - orbit_vector(azimuth, elevation))

func build_floor(look: Dictionary) -> void:
	var edge: float = look["edge"]
	var gloss: float = look["gloss"]
	# 一张贴图两个通道：颜色由亮转暗，粗糙度由光滑转哑光。渐变只占贴图中央一成，地面其余部分保持边色。
	var fade := Image.create_empty(512, 512, false, Image.FORMAT_RGBA8)
	for y in 512:
		for x in 512:
			var k := smoothstep(0.0, 1.0, clampf(Vector2(x + 0.5, y + 0.5).distance_to(Vector2(256, 256)) / 51.2, 0.0, 1.0))
			fade.set_pixel(x, y, Color(lerpf(1.0, edge, k), lerpf(1.0, edge, k), lerpf(1.0, edge, k), lerpf(gloss, 1.0, k)))
	fade.generate_mipmaps()
	var ground := MeshInstance3D.new()
	var plane := PlaneMesh.new()
	plane.size = Vector2.ONE * extent * 60.0
	ground.mesh = plane
	var finish := StandardMaterial3D.new()
	finish.albedo_color = look["floor"]
	finish.albedo_texture = ImageTexture.create_from_image(fade)
	finish.roughness_texture = finish.albedo_texture
	finish.roughness_texture_channel = BaseMaterial3D.TEXTURE_CHANNEL_ALPHA
	finish.metallic_specular = 0.6
	ground.material_override = finish
	ground.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	ground.position = Vector3(focus.x, bounds.position.y, focus.z)
	add_child(ground)
	# 脚下的柔影补住方向光阴影离地的缝，主体才像站在地面上。乘法混合按线性强度写，再编成 sRGB。
	var touch := Image.create_empty(128, 128, false, Image.FORMAT_RGBA8)
	for y in 128:
		for x in 128:
			var k := clampf(Vector2(x + 0.5, y + 0.5).distance_to(Vector2(64, 64)) / 64.0, 0.0, 1.0)
			var shade := 1.0 - 0.45 * pow(1.0 - smoothstep(0.0, 1.0, k), 1.5)
			touch.set_pixel(x, y, Color(shade, shade, shade, 1.0).linear_to_srgb())
	touch.generate_mipmaps()
	var contact := MeshInstance3D.new()
	var pad := PlaneMesh.new()
	pad.size = Vector2.ONE * clampf(minf(bounds.size.x, bounds.size.z) * 0.5, extent * 0.06, extent * 0.6) * 2.7
	contact.mesh = pad
	var shadow := StandardMaterial3D.new()
	shadow.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
	shadow.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
	shadow.blend_mode = BaseMaterial3D.BLEND_MODE_MUL
	shadow.albedo_texture = ImageTexture.create_from_image(touch)
	shadow.disable_receive_shadows = true
	contact.material_override = shadow
	contact.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	contact.position = Vector3(focus.x, bounds.position.y + extent * 0.002, focus.z)
	add_child(contact)

## 整幅画面只有一种颜色只可能是读回失败，背景的上下渐变保证了正常画面不会这样。
func blank(image: Image) -> bool:
	var data := image.get_data()
	var stride := data.size() >> 4
	for probe in 16:
		if data[probe * stride] != data[0]:
			return false
	return true

## 连续两次读回的像素相同才算稳定。部分 Vulkan 驱动的首次读回会带上上一帧的首行。
func capture() -> Image:
	var screen := get_viewport().get_texture()
	for attempt in 6:
		var picture := screen.get_image()
		if picture and not picture.is_empty() and not blank(picture) and picture.get_data() == screen.get_image().get_data():
			if picture.get_width() != WIDTH or picture.get_height() != HEIGHT:
				picture.resize(WIDTH, HEIGHT, Image.INTERPOLATE_LANCZOS)
			return picture
		print("READBACK ", attempt)
		await RenderingServer.frame_post_draw
	return null

func render() -> void:
	var frames := work.path_join("frames")
	var count := 1 if mode == "still" else roundi(seconds * FPS)
	if mode == "clip" and DirAccess.make_dir_recursive_absolute(frames) != OK:
		refuse(5, "无法建立 frames 目录")
		return
	for i in count:
		var progress := at if mode == "still" else float(i) / maxf(count - 1, 1)
		place_camera(progress)
		pose(at * seconds if mode == "still" else float(i) / FPS)
		if i == 0:
			# 首帧多等几帧，等着色器编译、贴图上传和骨骼包围盒都已完成再读。
			for warm in 3:
				await RenderingServer.frame_post_draw
		await RenderingServer.frame_post_draw
		var picture := await capture()
		if picture == null:
			refuse(6, "第 %d 帧的画面读回不一致" % i)
			return
		var path := work.path_join("still.png") if mode == "still" else frames.path_join("%06d.jpg" % i)
		var written := picture.save_png(path) if mode == "still" else picture.save_jpg(path, JPEG_QUALITY)
		if written != OK:
			refuse(5, "无法写入 " + path)
			return
		if i % 30 == 0:
			print("DIRECTOR frame %d / %d" % [i, count])
