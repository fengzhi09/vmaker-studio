extends RefCounted

# 合并同组材质的三角面。顶点颜色 alpha 存自发光强度，背景与近景都用同一着色器。
const X := Vector3.RIGHT
const Y := Vector3.UP
const Z := Vector3.BACK
const INK := Color("#253442")
const WOOD := Color("#98543b")
const DARK := Color("#59372e")
const GOLD := Color("#dfac63")
const RED := Color("#d43825")
const PAPER := Color("#fff1cc")
const LEAF := Color("#719853")
var surface := SurfaceTool.new()
var rng := RandomNumberGenerator.new()
var material: Material

func _init(shader: Material, seed_value := 124):
	material = shader
	rng.seed = seed_value
	reset()

func reset() -> void:
	surface.begin(Mesh.PRIMITIVE_TRIANGLES)

func finish(parent: Node3D, label := "") -> MeshInstance3D:
	var node := MeshInstance3D.new()
	if label: node.name = label
	node.material_override = material
	node.mesh = surface.commit()
	parent.add_child(node)
	reset()
	return node

func random(low: float, high: float) -> float:
	return rng.randf_range(low, high)

func tint(col: Color, scale: float, glow := 0.0) -> Color:
	return Color(col.r*scale, col.g*scale, col.b*scale, 1-glow)

func tri(a: Vector3, b: Vector3, c: Vector3, color: Color) -> void:
	surface.set_color(color)
	surface.set_normal((b-a).cross(c-a).normalized())
	surface.add_vertex(a)
	surface.add_vertex(c)
	surface.add_vertex(b)

func quad(a: Vector3, b: Vector3, c: Vector3, d: Vector3, color: Color) -> void:
	surface.set_color(color)
	surface.set_normal((c-a).cross(d-b).normalized())
	surface.add_vertex(a)
	surface.add_vertex(c)
	surface.add_vertex(b)
	surface.add_vertex(c)
	surface.add_vertex(a)
	surface.add_vertex(d)

func box(p: Vector3, size: Vector3, col: Color, axes := Basis.IDENTITY) -> void:
	var x := axes.x * size.x * .5
	var y := axes.y * size.y * .5
	var z := axes.z * size.z * .5
	quad(p-x-y+z, p+x-y+z, p+x+y+z, p-x+y+z, col)
	quad(p+x-y-z, p-x-y-z, p-x+y-z, p+x+y-z, col)
	quad(p+x-y+z, p+x-y-z, p+x+y-z, p+x+y+z, col)
	quad(p-x-y-z, p-x-y+z, p-x+y+z, p-x+y-z, col)
	quad(p-x+y+z, p+x+y+z, p+x+y-z, p-x+y-z, col)
	quad(p-x-y-z, p+x-y-z, p+x-y+z, p-x-y+z, col)

func rod(a: Vector3, b: Vector3, radius: float, col: Color, n := 7, top := -1.0) -> void:
	var axis := a.direction_to(b)
	var u := axis.cross(Y if absf(axis.y) < .9 else X).normalized()
	if top < 0: top = radius
	var r := u
	for i in range(1, n+1):
		var s := u.rotated(axis, i*TAU/n)
		quad(a+r*radius, a+s*radius, b+s*top, b+r*top, col)
		tri(b, b+r*top, b+s*top, col)
		tri(a, a+s*radius, a+r*radius, col)
		r = s

func arc(p: Vector3, u: Vector3, v: Vector3, radius: float, col: Color, n := 16, end := TAU) -> void:
	var a := p+u
	for i in range(1, n+1):
		var b := p+u*cos(end*i/n)+v*sin(end*i/n)
		rod(a,b,radius,col,5)
		a = b

func orb(p: Vector3, size: Vector3, color: Color, n := 10, rings := 6) -> void:
	var last := PackedVector3Array()
	for i in range(rings+1):
		var lat := (float(i)/rings-.5)*PI
		var row := PackedVector3Array()
		for j in range(n+1):
			var a := TAU*j/n
			row.append(p+Vector3(cos(a)*cos(lat),sin(lat),sin(a)*cos(lat))*size)
			if i and j:
				quad(last[j-1], row[j-1], row[j], last[j], color)
		last = row

func lantern(p: Vector3, size: float, detail := true) -> void:
	var center := p - Y*.264*size
	var r := .156*size
	var h := .195*size
	rod(p, p-Y*.58*size, .009*size, GOLD)
	orb(center, Vector3(r,h,r), tint(Color("#ff5629"),1,.9), 16,8)
	for side in [-1,1]:
		var tip: Vector3 = center + Y*h*side
		rod(tip-Y*.024*size, tip+Y*.024*size, r*.49, DARK, 12)
		rod(tip-Y*.005*size, tip+Y*.005*size, r*.51, GOLD, 12)
	if not detail: return
	for j in 8:
		arc(center, Y*h, X.rotated(Y,j*TAU/8)*(r+.002*size), .004*size, Color("#b23729"), 8, PI)
	rod(center-Y*1.28*h, center-Y*1.81*h, .016*size, RED, 7, .034*size)

func grass(p: Vector3, size: float, n := 16) -> void:
	for j in n:
		var d := X.rotated(Y,random(0,TAU))
		var root := p + d*random(0,.14)*size
		var high := Y * random(.33,1.23)*size
		var tip := root + high + d*random(.05,.54)*size
		var middle := root.lerp(tip,.62)+high*.14
		var blade := d.cross(Y)*.028*size
		var green := tint(LEAF,random(.56,1.08))
		quad(root-blade*.56,root+blade*.56,middle+blade,middle-blade,green)
		tri(middle+blade,middle-blade,tip,green)
		if j%5 == 0:
			rod(root,tip,.008*size,tint(LEAF,.83),4)
			rod(tip,tip+high*.18,.02*size,Color("#bf7848"),5,.015*size)

func lamp(parent: Node3D, p: Vector3, strength: float) -> void:
	var glow := OmniLight3D.new()
	glow.position = p
	glow.omni_range = 2.42
	glow.omni_attenuation = 1.44
	glow.light_energy = strength
	glow.light_color = Color("#ff8e3f")
	parent.add_child(glow)
