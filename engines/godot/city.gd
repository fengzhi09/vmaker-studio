extends "res://town.gd"

const ICE := Color("#66e5ff")
const STEEL := Color("#293559")
const VIOLET := Color("#a785ff")

func build(parent: Node3D, _take: Take) -> void:
	parent.add_child(bank)
	parent.add_child(dock)
	rng.seed = 543
	for side: float in [-1.,1.]:
		for i in range(-14,15):
			var x := i*5.6
			tower(Vector3(x,0,side*random(66,74)),random(9,24),5.8)
			if i%4 != 2:
				tower(Vector3(x,0,side*random(44,49)),random(4,14),random(3.7,5.4))
		for j in range(-8,9):
			tower(Vector3(random(62,68)*side,0,5.3*j),random(8,22),random(4.1,5.4))
		box(Vector3(0,.27,side*45),Vector3(161,1,11),STEEL)
		box(Vector3(0,.67,side*39.45),Vector3(161,.093,.13),tint(ICE,1,.82))
	viaduct()
	finish(bank,"Skyline")
	road()
	finish(dock,"Overpass")

func frame(f: Take.Frame) -> void:
	dock.visible = f.location != "lake"

func tower(p: Vector3, height: float, width: float) -> void:
	var base := tint(Color("#263563"),random(.58,1.1))
	var strip: Color = [ICE,VIOLET,accent,Color("#ffcc8a")][rng.randi_range(0,3)]
	var peak := p+Y*height
	box(p+Y*height*.5,Vector3(width,height,width),base)
	box(peak,Vector3(width*.72,random(.42,1.8),width*.72),base)
	box(peak-Y*.22,Vector3(width+.03,.11,width+.03),tint(strip,1,.92))
	if height > 16:
		rod(peak,peak+Y*3,.081,STEEL,5,.04)
		orb(peak+Y*3,Vector3.ONE*.137,tint(accent,1,.99),6,3)
	var n := rng.randi_range(4,8)
	var module := width/n
	for normal: Vector3 in [Z*signf(-p.z),X*signf(-p.x)]:
		if normal == Vector3.ZERO: continue
		var right := normal.cross(Y)
		var wall := p+normal*(width*.5+.022)
		if rng.randf() < .45:
			var line := wall+right*width*.47
			quad(line,line+right*.103,line+right*.103+Y*height,line+Y*height,tint(strip,1,.96))
		for floor_index in range(2,int((height-.32)/.64)):
			var row := wall+Y*.64*floor_index
			for j in n:
				if rng.randf() < .48: continue
				var pane := row+right*((j+.13)*module-width*.5)
				var end := pane+right*module*.72
				var light := ICE.lerp(strip,random(.26,.97))
				quad(pane,end,end+Y*.265,pane+Y*.265,tint(light,random(.37,1),.9))

func viaduct() -> void:
	var rail := Vector3(0,2.8,-30)
	box(rail,Vector3(127,.52,2.6),STEEL)
	for h: float in [-.2,.23]:
		box(rail+Z*1.32+Y*h,Vector3(127,.056,.12),tint(ICE if h < 0 else accent,1,.97))
	for i in range(-3,4):
		var p := rail+X*(i*20.+6.)
		box(p-Y*1.78,Vector3(1.2,3.4,1.66),STEEL)
		for side: float in [-1.,1.]:
			var foot := p+Z*side*1.28
			var tip := p+Y*7.8+Z*side*.19
			rod(foot,tip,.293,STEEL,6,.097)
			rod(foot+Z*side*.31,tip+Z*side*.095,.05,tint(accent,1,.96))
			for j in range(1,6):
				rod(tip-Y*j*.47,p+X*1.83*side*j,.028,tint(ICE,.85,.85),4)
		orb(p+Y*7.85,Vector3.ONE*.165,tint(accent,1,.99),7,4)

func road() -> void:
	box(Y*.499,Vector3(58,.606,4),Color("#454957"))
	for i in range(-2,3):
		box(X*i*12.,Vector3(.88,.81,2.98),STEEL)
	for side: float in [-1.,1.]:
		var curb := Z*side*1.964
		box(curb+Y*.798,Vector3(58,.155,.132),STEEL)
		box(Z*side*2.053+Y*.733,Vector3(58,.087,.05),tint(accent,1,.99))
		box(Z*side*2.053+Y*.528,Vector3(58,.04,.05),tint(ICE,1,.92))
		box(Z*side*1.75+Y*.807,Vector3(58,.006,.05),tint(PAPER,.84,.32))
		for j in range(-28,29):
			var p := X*j+Y*.884+curb
			box(p,Vector3(.78,.025,.086),tint(ICE if j%4 else accent,1,.95))
			if j%4: continue
			var lamp := OmniLight3D.new()
			lamp.position = p+Y*.26-Z*side*.18
			lamp.light_color = accent if side < 0 else ICE
			lamp.light_energy = 1.54
			lamp.omni_range = 1.86
			dock.add_child(lamp)
	for j in range(-14,15):
		box(X*j*2.+Y*.808,Vector3(.76,.006,.057),tint(PAPER,.9,.18))
		box(X*(j*2.+.69)+Y*.805,Vector3(.02,.003,3.85),Color("#1c2434"))
