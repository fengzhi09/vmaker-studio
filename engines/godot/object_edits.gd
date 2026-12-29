extends RefCounted

const Take = preload("res://take.gd")
const Props = preload("res://props.gd")
const Cycling = preload("res://cycling.gd")
const Action = preload("res://action.gd")
const Companions = preload("res://companions.gd")
const Cast = preload("res://cast.gd")
const NAMES := {
	"actor": "人物", "bike": "自行车", "basket": "竹篮", "buns": "包子",
	"ribbon": "红领巾", "boat": "木船", "lantern": "灯笼", "reed": "芦苇",
	"ball": "球体", "box": "方块", "line": "线条", "birds": "飞鸟",
	"leaves": "飘叶", "steam": "蒸汽", "pole": "竹篙", "cord": "缆绳",
	"pet": "小狗", "reptile": "蜥蜴", "car": "汽车"
}
const ALIAS := {"deck":"actor","carry":"basket","scarf":"ribbon"}

# 每个 cut 内的同类指令按出现次序编号。车篮、手提篮和地上的竹篮共享编号，
# 每只篮子都拥有对应编号的包子。hidden 不会改变后面的编号。
class Part:
	var id: String
	var kind: String
	var label: String
	var index: int
	var node: Node3D
	var hidden := false
	var offset := Vector3.ZERO
	var factor := 1.
	var link := "free"
	var target := ""
	var contents: Part
	var action: Action

	func transform(base: Transform3D) -> Transform3D:
		var result := Transform3D(base.basis.scaled(Vector3.ONE*factor),base.origin+offset)
		if action:
			result.origin += action.shift
			result.basis = action.turn*result.basis.scaled(Vector3.ONE*action.size)
		return result

var preview := -1
var parts: Dictionary[String, Part] = {}
var edits: Dictionary = {}
var order: Array[Part] = []
var frames: Array[Take.Frame]

func read(source: Array[Take.Frame]) -> bool:
	frames = source
	var frame_count := source.size()
	if not FileAccess.file_exists("res://edit.json"):
		return true
	var input: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://edit.json"))
	if not input is Dictionary or not input.get("edits") is Array or input.edits.size() > 256:
		return false
	if input.has("previewFrame"):
		var number: Variant = input.previewFrame
		if not _valid_number(number,0,frame_count-1) or int(number) != number:
			return false
		preview = int(number)
	for edit in input.edits:
		if not edit is Dictionary or not _valid_edit(edit) or edits.has(edit.id):
			return false
		edits[edit.id] = edit
	return true

static func _valid_number(value: Variant, low: float, high: float) -> bool:
	return (value is int or value is float) and is_finite(value) and value >= low and value <= high

static func _valid_id(id: Variant) -> bool:
	if not id is String:
		return false
	var key := (id as String).split(":")
	return key.size()==2 and NAMES.has(key[0]) and key[1].length() <= 4 and key[1].is_valid_int() and int(key[1]) > 0 and str(int(key[1])) == key[1]

static func _valid_edit(data: Dictionary) -> bool:
	if not _valid_id(data.get("id")) or not data.get("hidden",false) is bool:
		return false
	for field in data:
		if field not in ["id","hidden","x","y","z","scale","bind","target","added","action"]: return false
	var kind: String = data.id.get_slice(":",0)
	if kind in Action.ADDED:
		if not data.get("added") is bool or not data.added or int(data.id.get_slice(":",1))>4: return false
	elif data.has("added"): return false
	if data.has("action"):
		var action: Variant = data.action
		if not action is Dictionary or action.size()!=4 or not action.get("name") is String: return false
		if not Action.accepts(kind,action.name) or not Action.AXES.has(action.get("direction")): return false
		if not _valid_number(action.get("distance"),0,8) or not _valid_number(action.get("speed"),.25,3): return false
		if data.get("bind") in ["ride","push"] and action.name!="wave": return false
	if not _valid_number(data.get("scale",1),.25,3):
		return false
	for axis in ["x","y","z"]:
		if not _valid_number(data.get(axis,0),-12,12):
			return false
	var link: Variant = data.get("bind","free")
	if link == "free": return not data.has("target")
	if not _valid_id(data.get("target")): return false
	if link == "ride" or link == "push":
		return data.id.begins_with("actor:") and data.target.begins_with("bike:")
	if link == "neck" or link == "handle":
		return data.id.begins_with("ribbon:") and data.target.begins_with("actor:" if link=="neck" else "bike:")
	return false

func enabled() -> bool:
	return preview >= 0 or not edits.is_empty()

func _part(kind: String, i: int, counts: Dictionary, node: Node3D) -> Part:
	var item := Part.new()
	counts[kind] = counts.get(kind,0)+1
	item.id = kind+":"+str(counts[kind])
	item.kind = kind
	item.index = i
	item.label = NAMES[kind]
	item.node = node
	var change: Dictionary = edits.get(item.id,{})
	item.hidden = change.get("hidden",false)
	item.offset = Vector3(change.get("x",0),change.get("y",0),change.get("z",0))
	item.factor = change.get("scale",1)
	item.link = change.get("bind","free")
	item.target = change.get("target","")
	if change.has("action") or kind in Action.ADDED:
		item.action = Action.new(change.get("action",{}),frames.size())
	parts[item.id] = item
	return item

func arrange(f: Take.Frame, props: Props, cast: Cast, parent: Node3D, frame: int) -> void:
	parts.clear()
	order.clear()
	var counts := {}
	for i in f.cues.size():
		var cue := f.cues[i]
		if cue.op == "ripple":
			order.append(null)
			continue
		var kind: String = ALIAS.get(cue.op,cue.op)
		var item := _part(kind,i,counts,cue.node)
		order.append(item)
		if kind == "actor":
			item.label = cast.display_name(int(cue.v[0]))
		if kind == "bike" or kind == "basket":
			var basket := item
			if kind == "bike":
				basket = _part("basket",i,counts,cue.node.get_node("BasketRoot"))
				basket.label = "车篮"
				item.contents = basket
			basket.contents = _part("buns",i,counts,basket.node.get_node("Buns"))
			if basket.contents.hidden or basket.contents.offset != Vector3.ZERO or basket.contents.factor != 1 or basket.contents.action:
				props.open_basket(basket.node)
	var builder: Companions
	for change: Dictionary in edits.values():
		if not change.has("added"): continue
		if not builder: builder = Companions.new(props.material)
		var kind: String = change.id.get_slice(":",0)
		var node := Node3D.new()
		parent.add_child(node)
		builder.build(node,kind)
		counts[kind] = int(change.id.get_slice(":",1))-1
		_part(kind,-1,counts,node)
	var start := frame
	while start > 0 and frames[start-1].cut == f.cut: start -= 1
	for item: Part in parts.values():
		if item.action and (item.index<0 or item.kind=="bike" or item.action.name in ["walk","run"]):
			item.action.plan(frames,start,item.kind,item.index,int(item.id.get_slice(":",1)))
		if item.link == "ride" and parts.has(item.target):
			Cycling.add_pedals(parts[item.target].node,props)

# 先解算车辆和船，再解算人物。红领巾用最终骨点定位，不依赖动作程序的声明顺序。
func prepare(f: Take.Frame, frame: int) -> void:
	for item: Part in parts.values():
		if item.action: item.action.seek(frame)
	for item: Part in parts.values():
		if item.index<0:
			item.node.visible = not item.hidden
			item.node.transform = item.transform(Transform3D.IDENTITY)
			Companions.animate(item.node,item.kind,item.action,item.factor)
			continue
		var cue := f.cues[item.index]
		if item.kind == "bike":
			if item.action:
				cue.body[0] = 0
				cue.body[2] = -item.action.meters/(.339*item.factor)
			var axes := Basis(Vector3.UP,cue.body[0])*Basis(Vector3.BACK,cue.body[1])
			cue.transform = item.transform(Transform3D(axes,Take.Frame.point(cue.v)))
			item.node.transform = cue.transform
			item.node.visible = not item.hidden
			Cycling.turn(item.node,cue.body[2])
			var basket := item.contents
			place_basket(basket,Transform3D(Basis.IDENTITY.scaled(Vector3.ONE*.827), Vector3(.665,.73,0)))
		if item.kind == "boat":
			item.node.transform = item.transform(cue.transform)
			item.node.visible = not item.hidden
	var boat: Part
	var framed := false
	for item in order:
		if not item: continue
		if item.kind == "boat":
			boat = item
		if item.kind != "actor": continue
		var cue := f.cues[item.index]
		var base := cue.transform
		var bike := parts.get(item.target) as Part
		var visible := not item.hidden
		if bike:
			var vehicle := f.cues[bike.index]
			var ride := item.link == "ride"
			var height: float = Take.HEIGHTS[int(cue.v[0])] * item.factor
			var origin := Cycling.pose(cue.body,height,vehicle.body[2],ride)
			if not framed and visible:
				_follow(f,base.origin,vehicle.transform,origin,ride)
				framed = true
			base = vehicle.transform * Transform3D(Basis.IDENTITY.scaled(Vector3.ONE*Take.HEIGHTS[int(cue.v[0])]),origin)
			var offset := 3 if cue.op=="deck" else 4
			cue.v[offset+5] = 0
			cue.v[offset+8] = 0
		elif cue.op == "deck":
			base = boat.node.transform * f.cues[boat.index].transform.affine_inverse() * base
			visible = visible and not boat.hidden
		if item.action:
			if item.action.name in ["walk","run"]:
				base.basis = Basis.IDENTITY.scaled(base.basis.get_scale())
			item.action.actor(cue,item.factor)
		cue.transform = item.transform(base)
		item.node.visible = visible

# 人物特写原本跟随人物轨迹。改为骑车后同步平移机位与焦点，车篮、脚步特写保持原位。
# 仅在人物与车同框的中景留出头顶和车轮边距，连续权重避免推拉镜头突变。
static func _follow(f: Take.Frame, foot: Vector3, bike: Transform3D, origin: Vector3, riding: bool) -> void:
	var height := 2*f.eye.distance_to(f.target)*tan(deg_to_rad(f.fov)*.5)
	var offset := f.target-foot
	var target_distance := Vector2(offset.x,offset.z).length()
	var portrait := (1.-smoothstep(.33,.9,target_distance))*smoothstep(.85,1.24,offset.y)
	portrait *= 1.-smoothstep(2.05,2.5,height)
	var shift := bike*(origin+Vector3(0,.149 if riding else 0,0)) - foot
	f.eye += shift*portrait
	f.target += shift*portrait
	var room := smoothstep(2.08,2.42,height)*(1.-smoothstep(2.8,3.3,height))
	if room > 0:
		f.fov = rad_to_deg(2.*atan(tan(deg_to_rad(f.fov)*.5)*(1.+(.153 if riding else .328)*room)))

func place_basket(item: Part, base: Transform3D) -> void:
	var parent := item.node.get_parent() as Node3D
	var world := parent.global_transform*base
	item.node.global_transform = item.transform(world)
	item.node.visible = not item.hidden
	var buns := item.contents
	var pivot := item.node.global_basis*Vector3.UP*.25
	var t := buns.transform(item.node.global_transform)
	t.origin += pivot-t.basis*Vector3.UP*.25
	buns.node.global_transform = t
	buns.node.visible = not buns.hidden

func tie(item: Part, f: Take.Frame, props: Props, color: Color) -> Transform3D:
	var target := parts[item.target]
	var cue := f.cues[target.index]
	var frame := cue.transform
	var neck := item.link == "neck"
	var anchor := Props.BIKE_GRIP + Vector3(0,.01,.119)
	if neck:
		anchor = Take.Frame.point(cue.body,6)-Vector3.UP*.087
		props.arc(Vector3.ZERO,Vector3.RIGHT*.123,Vector3.BACK*.128,.031,color,28)
		props.arc(Vector3.DOWN*.038,Vector3.RIGHT*.126,Vector3.BACK*.141,.022,color,28)
	var knot := Vector3(-.081,0,.106) if neck else Vector3.ZERO
	props.orb(knot,Vector3(.062,.052,.058),color,16)
	# 已系住的丝带随风弯曲，结点仍固定在目标上。
	var wind := item.action.shift if item.action else Vector3.ZERO
	var time := item.action.time if item.action else f.time
	props.scarf(knot,.91 if neck else .69,color,time,frame.basis.inverse()*wind)
	frame.origin = frame * anchor
	var tied := item.transform(frame)
	tied.origin -= wind
	return tied

func report(camera: Camera3D) -> bool:
	var objects := []
	for item: Part in parts.values():
		var data := { "id":item.id, "kind":item.kind, "label":item.label }
		if item.node and item.node.is_visible_in_tree():
			_project(data,item,camera)
		objects.append(data)
	var file := FileAccess.open("res://objects.json",FileAccess.WRITE)
	if not file: return false
	file.store_string(JSON.stringify({ "objects":objects }))
	file.close()
	return true

# 逐个部件投影，避开整个人物的世界轴向大包围盒在转身、俯仰时虚增的空白。
static func _project(data: Dictionary, item: Part, camera: Camera3D) -> void:
	var node := item.node
	var meshes := node.find_children("*","MeshInstance3D",true,false)
	if node is MeshInstance3D: meshes.append(node)
	var min_uv := Vector2.INF
	var max_uv := -Vector2.INF
	var depth := INF
	for mesh: MeshInstance3D in meshes:
		if not mesh.is_visible_in_tree(): continue
		if item.contents and (mesh == item.contents.node or item.contents.node.is_ancestor_of(mesh)):
			continue
		var bounds := mesh.get_aabb()
		var world := mesh.global_transform
		for i in 8:
			var p := world * bounds.get_endpoint(i)
			var z := -camera.global_basis.z.dot(p-camera.global_position)
			if z < camera.near or z > camera.far: continue
			var uv := camera.unproject_position(p)
			min_uv = min_uv.min(uv)
			max_uv = max_uv.max(uv)
			depth = minf(depth,z)
			# 桥面、长杆等可能横穿近平面。将入镜边裁至相机前方，避免只拿到远端四角。
			for bit in [1,2,4]:
				var other := world * bounds.get_endpoint(i ^ bit)
				var at := -camera.global_basis.z.dot(other-camera.global_position)
				if at >= camera.near: continue
				var t := (z-camera.near)/(z-at)
				var clipped := camera.unproject_position(p.lerp(other,t))
				min_uv = min_uv.min(clipped)
				max_uv = max_uv.max(clipped)
	var size := camera.get_viewport().get_visible_rect().size
	var origin := min_uv.max(Vector2.ZERO)
	var end := max_uv.min(size)
	if end.x <= origin.x or end.y <= origin.y: return
	var scale := Vector2(1280,720)/size
	var rect := Rect2(origin*scale,(end-origin)*scale)
	data.bounds = [rect.position.x,rect.position.y,rect.size.x,rect.size.y]
	data.depth = depth
