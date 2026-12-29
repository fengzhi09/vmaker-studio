extends "res://town.gd"

const ROCK := Color("#655975")
const BARK := Color("#613934")
const GLAZE := Color("#ffbd68")
const PETALS := [Color("#ed6777"),Color("#fff1c9"),Color("#ffba3e"),Color("#ec9be8")]

var smoke := ShaderMaterial.new()

func build(parent: Node3D, take: Take) -> void:
	smoke.shader = preload("res://smoke.gdshader")
	super.build(parent,take)
	rng.seed = 874
	for i in 32:
		var angle := i*TAU/32
		var center := Z.rotated(Y,angle)*random(72,99)
		var height := random(14,32)+5.*sin(angle*7.)
		mountain(center,height)
	finish(parent,"Alps")

func animate(seconds: float) -> void:
	smoke.set_shader_parameter("seconds",seconds)

func mountain(p: Vector3, height: float) -> void:
	var peak := p+Vector3(random(-4,4),height,random(-4,4))
	var width := random(16,26)
	var snow := tint(Color("#ffe1d9"),random(.76,.99))
	var base := ROCK.lerp(Color("#637599"),random(.1,.94))
	var last: Vector3
	var last_ridge: Vector3
	var last_cap: Vector3
	for i in 17:
		var a := i*TAU/16
		var foot := p+X.rotated(Y,a)*width-Y*2.
		var ridge := peak.lerp(foot,.52)+Y*height*(.10*sin(a*5.+height)+.11*cos(a*3.))
		var cap := peak.lerp(ridge,.45+.19*sin(a*7.+height))
		if i:
			tri(peak,cap,last_cap,tint(snow,random(.82,1.01)))
			quad(cap,ridge,last_ridge,last_cap,tint(base,random(.84,1.43)))
			quad(ridge,foot,last,last_ridge,tint(base,random(.65,1.04)))
		last = foot
		last_ridge = ridge
		last_cap = cap

func fir(p: Vector3, h: float) -> void:
	var color := PINE.lerp(accent,random(.14,.65))
	rod(p,p+Y*h*.8,.037*h,BARK,6,.009*h)
	for tier in 4:
		var base := p+Y*h*(.15+.17*tier)
		var radius := (.215-.033*tier)*h
		var peak := base+Y*h*(.46-.033*tier)
		var ring := X.rotated(Y,tier)
		var start := base+ring*radius
		var green := tint(color,.82+.113*tier,.09)
		for i in range(1,13):
			var edge := base+ring.rotated(Y,i*TAU/12)*radius
			if i%2: edge += Y*radius*.31
			tri(start,edge,peak,tint(green,random(.84,1.1)))
			start = edge

func cottage(p: Vector3, size: float, roof_color: Color) -> Vector3:
	var center := p+Y*size*1.21
	box(center,Vector3(3.52,2.62,3.28)*size,Color("#ac633e"))
	box(p,Vector3(3.64,.66,3.4)*size,STONE)
	var ridge := p+Y*4.35*size
	for side: float in [-1.,1.]:
		var slope := Basis(Z,-side*atan(.98))
		var panel := ridge+(X*side-Y*.98)*1.066*size
		box(panel,Vector3(3.12,.175,4.42)*size,roof_color,slope)
		for j in 11:
			box(panel+Z*(j*.415-2.07)*size+slope.y*.092*size,Vector3(3.1,.053,.054)*size,BARK,slope)
		var wall := p+Z*side*1.65*size
		var gable := wall+Y*2.51*size
		tri(gable-X*1.78*size,gable+X*1.78*size,gable+Y*1.84*size,Color("#d09b66"))
		box(gable,Vector3(3.63,.14,.14)*size,BARK)
		box(gable+Y*.73*size,Vector3(.128,1.7,.148)*size,BARK)
		for j in 7:
			box(wall+Y*(.43+.301*j)*size,Vector3(3.57,.037,.08)*size,BARK)
		box(wall+Y*1.01*size,Vector3(.84,2.02,.126)*size,BARK)
		for offset: float in [-1.,1.]:
			box(wall+(X*offset*1.71+Y*1.3)*size,Vector3(.134,2.6,.22)*size,DARK)
			var window := wall+(X*offset*1.09+Y*1.43+Z*.094*side)*size
			box(window,Vector3(.89,1.09,.12)*size,BARK)
			box(window+Z*.066*side*size,Vector3(.78,.95,.08)*size,tint(GLAZE,1,.88))
			box(window+Z*.116*side*size,Vector3(.048,.98,.065)*size,DARK)
			box(window+Z*.116*side*size,Vector3(.82,.052,.065)*size,DARK)
			box(window-Y*.56*size,Vector3(1.04,.092,.39)*size,DARK)
		var end := center+X*1.76*side*size
		box(end,Vector3(.14,1.31,1.06)*size,BARK)
		box(end+X*.084*side*size,Vector3(.053,1.17,.93)*size,tint(GLAZE,1,.85))
		box(end+X*.12*side*size,Vector3(.041,1.19,.068)*size,DARK)
		box(end+X*.12*side*size,Vector3(.041,.067,.95)*size,DARK)
	var chimney := ridge+Vector3(.96,.07,-.48)*size
	box(chimney-Y*.56*size,Vector3(.44,1.43,.41)*size,ROCK)
	box(chimney+Y*.09*size,Vector3(.57,.14,.54)*size,BARK)
	return chimney

func plume(parent: Node3D, p: Vector3) -> void:
	var mesh := QuadMesh.new()
	mesh.size = Vector2(3.5,3.8)
	var wisp := MeshInstance3D.new()
	wisp.mesh = mesh
	wisp.position = p+Y*1.95
	wisp.material_override = smoke
	wisp.cast_shadow = GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	parent.add_child(wisp)

func far_bank() -> void:
	rng.seed = 385
	for side: float in [-1.,1.]:
		for i in range(-10,11):
			var p := Vector3(i*5.7,0,(36+sin(i*.65)*4.)*side)
			orb(p,Vector3(7.,1.44,5.6),tint(accent,.67),9,4)
			if posmod(i,3) != 1:
				var roof_color := accent if i%2 else Color("#bd5337")
				var top := cottage(p+Y*1.28,random(.74,1.12),roof_color)
				if i%2: plume(bank,top)
			for j in 5:
				var spot := p+Vector3(random(-2.4,2.4),.18,side*random(1.9,4.2))
				fir(spot,random(3.,8.5))
			fir(p+X*2.58-Z*side*1.53+Y*1.,random(3.1,6.7))
	finish(bank,"Lakeside")

func flowers(p: Vector3, s: float) -> void:
	grass(p,s*.55,8)
	for i in 7:
		var foot := p+X.rotated(Y,random(0,TAU))*s*random(.05,.29)
		var tip := foot+Vector3(random(-.08,.08),random(.38,.78),random(-.08,.08))*s
		var color: Color = PETALS[rng.randi_range(0,3)]
		rod(foot,tip,.008*s,LEAF,3)
		for k in 5:
			var edge := X.rotated(Y,TAU*k/5)*.071*s
			var cross_axis := edge.cross(Y)*.54
			quad(tip,tip+edge*.56+cross_axis,tip+edge+Y*.05*s,tip+edge*.56-cross_axis,tint(color,1,.36))
		orb(tip+Y*.021*s,Vector3.ONE*.028*s,tint(GOLD,1,.44),5,3)

func street() -> void:
	rng.seed = 317
	var slope := Basis(Z,-atan(.118))
	for i in 58:
		var x := -4.25-.5*i
		var p := Vector3(x,elevation(x),2)
		box(p-Y*2.,Vector3(.516,3.95,44),tint(accent,.82),slope)
		for j in 4:
			var center := p+Z*(j-1.5)*.79
			box(center-Y*.046,Vector3(.488,.093,.772),tint(Color("#b89c78"),random(.72,1.16)),slope)
		for side: float in [-1.,1.]:
			flowers(p+Z*side*random(1.62,2.44),random(.42,.91))
	for i in range(-22,23):
		if abs(i) < 2: continue
		var rock := Vector3(-4.,.1,2+i*.82)
		orb(rock,Vector3(.39,.43,.54),tint(STONE,random(.7,1.12)),7,4)
		flowers(rock+Y*.4,random(.56,.89))
	finish(dock,"Meadow")
	for i in 5:
		var x := -8.5-5.3*i
		for side: float in [-1.,1.]:
			var p := Vector3(x,elevation(x),2.+side*5.44)
			var top := cottage(p,1.03,accent if i%2 == 0 else Color("#d06739"))
			var cabin := finish(dock)
			plume(cabin,top)
			buildings[cabin] = cabin.get_aabb()
			for j in 3:
				fir(p+Vector3(2.42,-.35,side*(j*1.92-1.61)),random(2.43,5.6))
			var copse := finish(dock)
			buildings[copse] = copse.get_aabb()
	for i in range(-5,6):
		if abs(i) < 2: continue
		fir(Vector3(-6.3,.53,2.+i*3.9),random(3.1,6.7))
		var tree := finish(dock)
		buildings[tree] = tree.get_aabb()
