extends "res://village.gd"

const Take = preload("res://take.gd")
var accent := Color.TRANSPARENT
var bank := Node3D.new()
var dock := Node3D.new()
var buildings: Dictionary[Node3D,AABB] = {}

func build(parent: Node3D, take: Take) -> void:
	parent.add_child(bank)
	parent.add_child(dock)
	if take.frames.any(func(f): return f.location != "lake"):
		far_bank()
	if take.frames.any(func(f): return f.location == "dock"):
		pier()
		street()

func frame(f: Take.Frame) -> void:
	bank.visible = f.location != "lake"
	dock.visible = f.location == "dock"
	if not dock.visible: return
	for node in buildings:
		node.visible = not f.cut.obstructs(buildings[node])

func animate(_seconds: float) -> void:
	pass

func far_bank() -> void:
	rng.seed = 316
	for side: float in [-1.,1.]:
		for i in 24:
			var x := -65.+i*5.9
			var center := Vector3(x,0,side*(42+5*cos(x*.17)+random(-1,2)))
			if side < 0 and absf(x-7) < 8: continue
			orb(center, Vector3(7,random(.78,1.51),5.4),PINE,9,5)
			if i%3:
				house(center+Y*1.,random(3.8,5.7),1+i%2, -int(side),false)
			grove(center+X*2.7,random(.71,1.86))
			grove(center-X*1.24+Z*3.6*side,random(1.25,2.68))
		for i in 5:
			var center := Vector3(42+4*cos(i),0,side*i*6)
			orb(center,Vector3(5,.94,4.4),PINE,9,5)
			grove(center,random(.87,2.18))
	pagoda(Vector3(-10,.1,-36))
	bridge(Vector3(7,0,-33))
	for side: float in [-1.,1.]:
		var end := Vector3(7+10.5*side,0,-33)
		orb(end, Vector3(6,1.43,5), PINE,10,5)
		grove(end+X*side*2.,1.24)
		house(end+X*side*3.4+Y*1.18,4,1,1,false)
	finish(bank,"FarBank")

func elevation(x: float) -> float:
	return .54+maxf(0,(-x-4)*.118)

func street() -> void:
	rng.seed = 176
	var slope := Basis(Z,-atan(.118))
	for i in 73:
		var x := -4.2-i*.4
		var y := elevation(x)
		box(Vector3(x,y-1.85,2),Vector3(.407,3.62,50),tint(STONE,.76),slope)
		for j in 9:
			var z := 2.+(j-4)*.93+(i%2)*.38
			box(Vector3(x,y-.051,z),Vector3(.395,.099,.92),tint(STONE,random(.83,1.24)),slope)
	for j in 46:
		for k in 3:
			var z := j-21.+k%2*.43
			var p := Vector3(-4.1,.105+k*.17,z)
			box(p,Vector3(.28,.161,.99),tint(STONE,random(.57,1.15)))
		if absf(j-23.) > 2:
			grass(Vector3(-3.81,.02,j-21.),random(.42,1.26))
	finish(dock,"Quay")
	for i in 6:
		var x := -7.35-4.89*i
		for side: int in [-1,1]:
			var p := Vector3(x,elevation(x),2+side*4.68)
			if (i == 0 and side == 1) or (i == 1 and side == -1):
				willow(p+Z*(-.65*side),1.34)
			else:
				house(p,4.65,1+(i+int(side>0))%2,-side,i < 4)
			var node := finish(dock)
			if i == 0 and side == -1:
				lamp(node,p+Vector3(1.98,2.16,2.67),1.24)
			buildings[node] = AABB(p-Vector3(2.83,.1,2.99),Vector3(5.66,7.2,5.98))
	for side: int in [-1,1]:
		for i in 4:
			var p := Vector3(-7.1,.71,2+side*(9.4+i*4.72))
			if i%2: house(p,4.87,1,1,false)
			else: willow(p,1.52)
			var node := finish(dock)
			buildings[node] = AABB(p-Vector3(3,0,3),Vector3(6,7,6))
	for i in 8:
		var x := -5.64-i*2.51
		for z: float in [-.17,4.14]:
			var p := Vector3(x,elevation(x),z)
			rod(p,p+Y*.32,.144,WOOD,10,.207)
			rod(p+Y*.28,p+Y*.35,.22,DARK,10)
			grass(p+Y*.31,.63)
			var node := finish(dock)
			buildings[node] = AABB(p-Vector3(.48,.04,.48),Vector3(.96,1.22,.96))

func pier() -> void:
	var planks := WOOD.lerp(accent,accent.a*.38)
	rng.seed = 974
	for i in 30:
		var x := -3.935+.209*i
		box(Vector3(x,.474,2),Vector3(.202,.132,random(1.89,2.04)),tint(planks,random(.68,1.02)))
		for z: float in [1.18,2.82]:
			rod(Vector3(x,.536,z),Vector3(x,.546,z),.015,INK)
		for j in 6:
			var start := Vector3(x+random(-.093,.093),.541,random(1.11,2.36))
			var end := start+Z*random(.06,.43)
			tri(start-X*.004,start+X*.003,end,tint(DARK,random(.86,1.4)))
	for z: float in [1.16,2.82]:
		box(Vector3(-.96,.32,z),Vector3(6.34,.2,.13),DARK)
		for x: float in [-3.7,-1.12,2.12]:
			var p := Vector3(x,0,z)
			rod(p-Y*.32,p+Y*.922,.11,DARK,12)
			rod(p+Y*.911,p+Y*.926,.095,WOOD,12)
			for i in 5:
				arc(p+Y*(.69+i*.036),X*.113,Z*.113,.021,tint(GOLD,.73),12)
			for i in 3:
				arc(p+Y*.928,X*(.024+i*.021),Z*(.026+i*.019),.003,DARK,12)
	finish(dock,"Pier")
