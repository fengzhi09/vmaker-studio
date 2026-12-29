extends Node3D

const Take = preload("res://take.gd")
const Props = preload("res://props.gd")
const River = preload("res://river.gd")
const Town = preload("res://town.gd")
const Cast = preload("res://cast.gd")
const SceneLook = preload("res://scene_look.gd")
const ObjectEdits = preload("res://object_edits.gd")

var look := SceneLook.new()
var edit := ObjectEdits.new()
var paint := ShaderMaterial.new()
var river: River
var town: Town
var cast := Cast.new()
var props := Props.new(paint)
var dynamic: Node3D
var actors: Node3D
var previous: Take.Frame

func _ready() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 2 or not DirAccess.dir_exists_absolute(args[1]):
		fail("需要指定帧数据路径和输出目录")
		return
	var take := Take.new()
	if not take.read(args[0]):
		fail("帧数据第 %d 行无效" % take.line_number)
		return
	if not look.read():
		fail("look.json 场景或颜色无效")
		return
	if not edit.read(take.frames):
		fail("edit.json 对象或帧号无效")
		return
	paint.shader = preload("res://pigment.gdshader")
	river = River.new(look)
	town = look.create_town(paint,take)
	actors = Node3D.new()
	dynamic = Node3D.new()
	add_child(river)
	add_child(actors)
	add_child(dynamic)
	town.build(self,take)
	for i in take.frames.size():
		if edit.preview >= 0 and i != edit.preview:
			continue
		var frame := take.frames[i]
		if not previous or previous.cut != frame.cut:
			if not arrange(frame,i):
				fail("第 %d 帧无法装配场景" % i)
				return
		if not perform(frame,i):
			fail("第 %d 帧指令与切镜开头不一致或角色姿势无效" % i)
			return
		town.animate(frame.time)
		river.frame(frame)
		previous = frame
		await RenderingServer.frame_post_draw
		var picture := get_viewport().get_texture().get_image()
		var output := args[1].path_join("%06d.jpg" % (0 if edit.preview >= 0 else i))
		if not picture or picture.is_empty() or picture.save_jpg(output,.97) != OK:
			fail("无法写入 " + output)
			return
		if edit.preview >= 0 and not edit.report(river.camera):
			fail("无法写入 objects.json")
			return
	get_tree().quit(0)

func fail(message: String) -> void:
	push_error(message)
	get_tree().quit(6)

func arrange(f: Take.Frame, frame: int) -> bool:
	for child in actors.get_children():
		child.free()
	town.frame(f)
	for cue in f.cues:
		var node: Node3D
		match cue.op:
			"actor","deck":
				node = cast.make_actor(int(cue.v[0]))
				if not node: return false
				for part: MeshInstance3D in node.find_children("*","MeshInstance3D",true,false):
					part.set_layer_mask_value(3,true)
			"boat":
				node = Node3D.new()
				props.boat(node)
			"bike":
				node = Node3D.new()
				props.bike(node,edit.enabled())
			"basket","carry":
				node = Node3D.new()
				if edit.enabled():
					props.split_basket(node)
				else:
					props.basket(Vector3.ZERO,1)
					props.finish(node)
			"reed":
				node = Node3D.new()
				props.grass(Vector3.ZERO,1)
				props.finish(node)
			"lantern":
				node = Node3D.new()
				props.lantern(Vector3.ZERO,1)
				props.lamp(node,-Vector3.UP*.26,1.56)
				props.finish(node)
			_:
				continue
		actors.add_child(node)
		cue.node = node
	if edit.enabled():
		edit.arrange(f,props,cast,actors,frame)
	previous = f
	return true

func perform(f: Take.Frame, frame: int) -> bool:
	if previous.cues.size() != f.cues.size() or previous.location != f.location:
		return false
	for child in dynamic.get_children():
		child.free()
	if edit.enabled():
		edit.prepare(f,frame)
	var hands: Array[Vector3] = []
	var owner_visible := true
	var drawn := false
	for i in f.cues.size():
		var cue := f.cues[i]
		var last := previous.cues[i]
		if last.op != cue.op: return false
		var node := last.node
		cue.node = node
		var item := edit.order[i] if edit.enabled() else null
		var v := cue.v
		var p := Take.Frame.point(v) if v.size() >= 3 else Vector3.ZERO
		var s := clampf(v[3],.001,12) if v.size() > 3 else 1.
		match cue.op:
			"boat":
				if not item: node.transform = cue.transform
				var cover := .47 if f.cut.lower_canopy.has(i) else 1.
				var awning := node.get_node("Awning") as Node3D
				awning.visible = v[3] >= .5
				awning.scale.y = cover
				awning.position.y = .52*(1-cover)
				var lamp := node.get_node("Lamp") as Node3D
				lamp.visible = awning.visible
				lamp.position = Vector3(-.44,.52+.92*cover,.66)
			"actor","deck":
				if v[0] != last.v[0]: return false
				node.transform = cue.transform
				owner_visible = node.visible
				var pose := v.slice(3 if cue.op=="deck" else 4)
				var carry_scale := 0.0
				if i+1 < f.cues.size() and f.cues[i+1].op == "carry":
					carry_scale = f.cues[i+1].v[0]
				hands = cast.pose_actor(node,int(v[0]),cue.body,pose,f.time,carry_scale)
				if hands.size() != 2: return false
				for j in hands.size():
					hands[j] = node.transform * hands[j]
			"carry":
				s = clampf(v[0],.001,12)
				node.position = hands[0] - Vector3.UP*.519*s
				node.scale = Vector3.ONE*s
				node.rotation.y = .24*sin(f.time*2.3)
				if item: edit.place_basket(item,node.transform)
				node.visible = owner_visible and v[0] > 0 and not (item and item.hidden)
			"scarf","cord","pole":
				if item:
					attachment(item, f, cue, hands[1],owner_visible)
					continue
				props.attachment(cue.op,hands[1],v,f.time)
				drawn = true
			"reed","basket","lantern":
				node.transform = Transform3D(Basis.IDENTITY.scaled(Vector3.ONE*s),p)
				if item and cue.op == "basket":
					edit.place_basket(item,node.transform)
				elif item:
					node.transform = item.transform(node.transform)
					node.visible = not item.hidden
			"bike":
				if not item:
					node.transform = Transform3D(Basis(Vector3.UP,cue.body[0])*Basis(Vector3.BACK,cue.body[1]),p)
				for wheel in 2:
					node.get_child(wheel).rotation.z = cue.body[2]
			"ripple":
				continue
			_:
				if item:
					if item.kind == "ribbon" and edit.parts.has(item.target):
						attachment(item,f,cue,p,true)
					else:
						draw(cue,p,s,f.time)
						place_shape(item,p)
					continue
				draw(cue,p,s,f.time)
				drawn = true
	if drawn: props.finish(dynamic)
	return true

func attachment(item: ObjectEdits.Part, f: Take.Frame, cue: Take.Cue, hand: Vector3, owner_visible: bool) -> void:
	if edit.parts.has(item.target):
		var color := rgb(cue.v[4]) if cue.op == "ribbon" else Color("#f02b26")
		var placement := edit.tie(item,f,props,color)
		item.node = props.finish(dynamic)
		item.node.transform = placement
		item.node.visible = not item.hidden and edit.parts[item.target].node.visible
	else:
		props.attachment(cue.op,hand,cue.v,f.time)
		place_shape(item,hand)
		if not owner_visible: item.node.visible = false

func place_shape(item: ObjectEdits.Part, pivot: Vector3) -> void:
	item.node = props.finish(dynamic)
	item.node.visible = not item.hidden
	item.node.transform = item.transform(Transform3D.IDENTITY)
	item.node.position += pivot-item.node.basis*pivot

func draw(cue: Take.Cue, p: Vector3, s: float, time: float) -> void:
	var v := cue.v
	match cue.op:
		"box":
			props.box(p,Take.Frame.point(v,3),rgb(v[6]),Basis(Vector3.UP,-deg_to_rad(v[7])))
		"line":
			props.rod(p,Take.Frame.point(v,3),maxf(v[6],.001),rgb(v[7]),12)
		"ball":
			props.orb(p,Vector3.ONE*s,rgb(v[4]),22,14)
		"ribbon":
			props.scarf(p,s,rgb(v[4]),time)
		"steam","birds","leaves":
			props.motion(cue.op,p,s,time)

func rgb(value: float) -> Color:
	var color := Color.hex((int(value)<<8)|255)
	if look.model == "city" and color.v > .78:
		color.a = .34
	return color
