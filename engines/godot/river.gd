extends Node3D

const Take = preload("res://take.gd")
const SceneLook = preload("res://scene_look.gd")
var camera := Camera3D.new()
var reflection := Camera3D.new()
var mirror := SubViewport.new()
var focus := CameraAttributesPractical.new()
var sky_material := ShaderMaterial.new()
var water := ShaderMaterial.new()
var environment := Environment.new()
var sun := DirectionalLight3D.new()
var fill := DirectionalLight3D.new()
var rim := DirectionalLight3D.new()
var portrait := DirectionalLight3D.new()
var night := false
var alpine := false

func _init(look: SceneLook) -> void:
	night = look.model == "city"
	alpine = look.model == "valley"
	if look.model:
		water.shader = preload("res://tinted_water.gdshader")
		water.set_shader_parameter("accent",look.accent)
		water.set_shader_parameter("night",night)
	else:
		water.shader = preload("res://water.gdshader")
	if night or alpine:
		sky_material.shader = preload("res://twilight.gdshader")
		sky_material.set_shader_parameter("night",night)
	else:
		sky_material.shader = preload("res://dawn.gdshader")

func neon_lights() -> void:
	sun.light_color = Color("#89ccff")
	sun.light_energy = 2.2
	fill.light_color = Color("#82bcff")
	fill.light_energy = .47
	portrait.light_color = Color("#ffcfad")
	portrait.light_energy = .9
	rim.light_color = Color("#ff5a8a")
	rim.light_energy = 1.83
	environment.tonemap_exposure = .69
	environment.ambient_light_color = Color("#9e8ee9")
	environment.ambient_light_energy = .34
	environment.fog_light_color = Color("#633ac4")
	environment.fog_light_energy = .19
	environment.fog_density = minf(.009,.002+environment.fog_density*.55)

func _ready() -> void:
	environment.sky = Sky.new()
	environment.sky.sky_material = sky_material
	environment.sky.radiance_size = Sky.RADIANCE_SIZE_32
	environment.background_mode = Environment.BG_SKY
	environment.ambient_light_source = Environment.AMBIENT_SOURCE_COLOR
	environment.reflected_light_source = Environment.REFLECTION_SOURCE_DISABLED
	environment.tonemap_mode = Environment.TONE_MAPPER_ACES
	environment.tonemap_white = 3.95
	environment.glow_enabled = true
	environment.glow_intensity = 1.05 if night else .74
	environment.glow_bloom = .065 if night else .042
	environment.ssao_enabled = true
	environment.ssao_radius = .47
	environment.ssao_intensity = 2.
	environment.ssao_power = 1.4
	environment.adjustment_enabled = true
	environment.adjustment_contrast = 1.065
	environment.adjustment_saturation = 1.055
	environment.fog_enabled = true
	environment.fog_sky_affect = 0.0
	environment.fog_aerial_perspective = .035 if night else .1
	environment.fog_sun_scatter = .025 if night else .13
	var background := WorldEnvironment.new()
	background.environment = environment
	add_child(background)
	for lamp: DirectionalLight3D in [sun,fill,rim,portrait]:
		add_child(lamp)
	portrait.light_cull_mask = 4
	sun.shadow_enabled = true
	sun.shadow_opacity = .87
	sun.directional_shadow_max_distance = 32
	sun.shadow_bias = .035
	sun.shadow_normal_bias = .65
	sun.light_angular_distance = 1.1

	camera.attributes = focus
	camera.near = .035
	camera.far = 220
	add_child(camera)
	camera.current = true
	mirror.size = Vector2i(get_viewport().get_visible_rect().size*.5)
	mirror.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	add_child(mirror)
	reflection.near = camera.near
	reflection.far = camera.far
	reflection.set_cull_mask_value(2,false)
	mirror.add_child(reflection)
	reflection.current = true
	water.set_shader_parameter("mirror",mirror.get_texture())
	var river := MeshInstance3D.new()
	var plane := PlaneMesh.new()
	plane.size = Vector2(460,460)
	river.mesh = plane
	river.material_override = water
	river.layers = 2
	river.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(river)

func frame(f: Take.Frame) -> void:
	camera.position = f.eye
	camera.look_at(f.target)
	camera.fov = f.fov
	var distance := f.eye.distance_to(f.target)
	focus.dof_blur_far_enabled = f.aperture > 0
	focus.dof_blur_far_distance = distance*1.27 + .35
	focus.dof_blur_far_transition = 4+distance*.67
	focus.dof_blur_near_enabled = f.aperture > 0
	focus.dof_blur_near_distance = distance*.45
	focus.dof_blur_near_transition = distance*.39
	focus.dof_blur_amount = minf(.48,f.aperture*.045)
	var reflected := Vector3(1,-1,1)
	reflection.position = f.eye*reflected
	reflection.look_at(f.target*reflected)
	reflection.fov = f.fov
	var v := f.light
	var warmth := clampf(v[0],0,1)
	if alpine: warmth = .61 + warmth*.28
	var direction := Vector3(v[1],maxf(.01,v[2]),v[3])
	if absf(direction.x)+absf(direction.z) < .001: direction.z = -.01
	direction = direction.normalized()
	var view := (f.eye-f.target).normalized()
	var dusk := smoothstep(.51,.94,warmth)
	var key := direction
	key.y = maxf(key.y,.42)
	sun.look_at(-key)
	sun.light_color = Color("#ffdfa8").lerp(Color("#ff8a3e"),dusk)
	sun.light_energy = 1.92-dusk*.17
	fill.look_at(-view-Vector3.UP*.26)
	fill.light_color = Color("#eaf6ff").lerp(Color("#dac8ff"),dusk)
	fill.light_energy = .41-dusk*.13
	portrait.look_at(-view-camera.global_basis.x*.26-Vector3.UP*.33)
	portrait.light_color = Color("#ffe7cd")
	portrait.light_energy = .12+dusk*.65
	rim.look_at(view-Vector3.UP*.28+camera.global_basis.x*.49)
	rim.light_color = Color("#ffdcb5").lerp(Color("#ffa354"),dusk)
	rim.light_energy = 1.16+dusk*.48
	environment.tonemap_exposure = .81-.22*dusk
	environment.ambient_light_color = Color("#a8cdf3").lerp(Color("#8985d3"),dusk)
	environment.ambient_light_energy = .41-dusk*.04
	environment.fog_light_color = Color("#b5d7eb").lerp(Color("#af8fbd"),dusk)
	environment.fog_light_energy = .49-dusk*.22
	environment.fog_density = clampf(v[4],0,.25)*.195
	if night: neon_lights()
	if alpine: environment.fog_density *= .62
	for material: ShaderMaterial in [sky_material,water]:
		material.set_shader_parameter("warmth",warmth)
		material.set_shader_parameter("sun",direction)
		material.set_shader_parameter("seconds",f.time)
	var wakes := PackedVector4Array()
	var rings := PackedVector3Array()
	for cue in f.cues:
		var a := cue.v
		if cue.op == "boat" and wakes.size() < 4:
			wakes.append(Vector4(a[0],a[1],a[4],deg_to_rad(a[2])))
		if cue.op == "ripple" and rings.size() < 4:
			rings.append(Vector3(a[0],a[1],a[2]))
	wakes.resize(4)
	while rings.size() < 4: rings.append(Vector3(0,0,-1))
	water.set_shader_parameter("wake",wakes)
	water.set_shader_parameter("ring",rings)
