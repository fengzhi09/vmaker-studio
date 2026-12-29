extends "res://model.gd"

const STONE := Color("#807d76")
const WHITE := Color("#f5dfbb")
const TILE := Color("#354458")
const PINE := Color("#316058")
const COURT := Color("#71412f")
const SHUTTER := Color("#5c2e1e")

func roof(p: Vector3, w: float, d: float, h: float, tiled: bool) -> void:
	var n := 26 if tiled else 8
	for side: float in [-1.,1.]:
		for j in n:
			var a := (j*2./n-1)*w
			var b := a+2*w/n
			var corner_a := pow(absf(a/w),6)*.22
			var corner_b := pow(absf(b/w),6)*.22
			var eave_a := p+Vector3(a,corner_a,d*side)
			var eave_b := p+Vector3(b,corner_b,d*side)
			var mid_a := p+Vector3(a,h*.28+corner_a*.6,d*side*.51)
			var mid_b := p+Vector3(b,h*.28+corner_b*.6,d*side*.51)
			var ridge_a := p+Vector3(a,h+corner_a*.44,0)
			var ridge_b := p+Vector3(b,h+corner_b*.44,0)
			var shade := tint(TILE,random(.79,1.15))
			quad(eave_a,eave_b,mid_b,mid_a,shade)
			quad(mid_a,mid_b,ridge_b,ridge_a,shade)
			quad(eave_a,eave_b,eave_b-Y*.15,eave_a-Y*.15,INK)
			if tiled:
				rod(eave_a,mid_a,.054,TILE,6)
				rod(mid_a,ridge_a,.054,TILE,6)
				rod(eave_a-Y*.13,eave_b-Y*.13,.035,COURT,4)
		rod(p-X*w+Y*h,p+X*w+Y*h,.135,INK)
		var end := p+X*side*w+Y*h
		rod(end,end+X*side*.23+Y*.27,.14,INK,6,.055)
		var wall := p+X*(w-.34)*side-Y*.08
		tri(wall+Z*d,wall-Z*d,wall+Y*(h+.12),WHITE)

func house(p: Vector3, width: float, floors: int, front: int, detailed: bool) -> void:
	var height := floors*2.72
	var depth := 3.86
	box(p+Y*(height*.5-.12),Vector3(width,height+.24,depth),tint(WHITE,random(.88,1.03)))
	box(p-Y*.13,Vector3(width+.12,.82,depth+.12),STONE)
	roof(p+Y*height,width*.5+.34,depth*.5+.63,1.06,detailed)
	for floor_index in floors:
		var base := p+Y*2.72*floor_index
		if detailed:
			var wall_end := base+X*(width*.5)+Y*1.58
			var frame_axis := Basis(X,PI/4)
			box(wall_end,Vector3(.094,.99,.99),DARK,frame_axis)
			box(wall_end+X*.049,Vector3(.021,.83,.83),Color("#33454b"),frame_axis)
			for j in range(-2,3):
				var lattice := wall_end+X*.067+Z*(j*.17)
				box(lattice,Vector3(.032,1.18-absf(j)*.34,.037),WOOD)
			box(wall_end+X*.06,Vector3(.039,.04,1.18),WOOD)
		box(base+Y*2.54,Vector3(width+.16,.18,depth+.22),COURT)
		if floor_index:
			box(base,Vector3(width+.4,.13,depth+.96),TILE)
		for s: int in [-1,1]:
			var wall: Vector3 = base+Z*s*depth*.51
			var glow := tint(Color("#ffb353"),1,.66)
			var dark_pane := Color("#38444a")
			var glass := glow if random(0,1)>.44 else dark_pane
			for column: int in [-1,0,1]:
				var opening: Vector3 = wall+X*column*width*.305
				var door := not floor_index and not column
				var h := 2.26 if door else 1.27
				var y := 1.13 if door else 1.55
				var center := opening+Y*y
				box(center,Vector3(width*.26,h,.16),SHUTTER)
				box(opening+Y*1.56+Z*.079*s,Vector3(width*.224,1.09,.03),glass)
				for k: float in [-1.,0.,1.]:
					box(opening+Y*1.56+Z*.1*s+X*k*.207,Vector3(.039,1.16,.042),COURT)
				box(opening+Y*1.8+Z*.11*s,Vector3(width*.224,.046,.04),COURT)
				if detailed:
					box(opening+Y*.895+Z*.1*s,Vector3(width*.27,.09,.13),WOOD)
					for k: float in [-1.,1.]:
						box(opening+Y*1.56+Z*.105*s+X*k*.4,Vector3(.039,1.16,.042),COURT)
						box(opening+Y*(1.55+k*.33)+Z*.101*s,Vector3(width*.224,.035,.045),COURT)
					if door:
						box(center+Z*.1*s,Vector3(.037,2.26,.08),COURT)
						for k: float in [-1.,1.]:
							orb(opening+Y*.875+Z*.167*s+X*k*.11,Vector3.ONE*.043,GOLD,8,4)
			if not detailed: continue
			for k: float in [-1.,1.]:
				var post := wall+X*k*(width*.5-.13)
				rod(post,post+Y*2.67,.099,COURT,8)
				if floor_index == 0 and s == front:
					rod(post+Y*2.53,post+Y*2.53+Z*.54*s,.051,WOOD)
					lantern(post+Y*2.51+Z*.47*s,1.32)
			if floor_index > 0:
				for k in 14:
					var ray := wall+X*(k-6.5)*(width/14.)+Z*s*.4
					box(ray+Y*.4,Vector3(.04,.8,.041),COURT)
				box(wall+Y*.78+Z*s*.4,Vector3(width,.089,.08),WOOD)

func willow(p: Vector3, s: float) -> void:
	var trunk := p+Vector3(.18,2.25,0)*s
	rod(p-Y*s,trunk,.27*s,DARK,9,.15*s)
	for j in 9:
		var u := X.rotated(Y,j*TAU/9)
		var b := trunk+u*random(.57,1.24)*s+Y*random(.5,1.1)*s
		var tip := b+u*random(.48,1.28)*s+Y*random(-.19,.75)*s
		rod(trunk-Y*random(.1,.73)*s,b,.13*s,DARK,8,.079*s)
		rod(b,tip,.082*s,WOOD,8,.044*s)
		var palette := Color("#598846").lerp(Color("#aeb44c"),random(.0,.72))
		for k in 3:
			var c := b.lerp(tip,k*.46)+Y*.25*s
			orb(c,Vector3(.79,random(.3,.61),.76)*s,tint(palette,random(.59,.98)),8,5)
		for k in 12:
			var start := tip+X.rotated(Y,k*2.399)*random(.08,.86)*s
			var down := Y*random(1.,2.41)*s
			var a := start
			var bend := X.rotated(Y,random(0,TAU))
			for index in range(1,12):
				var t := index/11.
				var end := start-down*t+bend*sin(t*PI)*.15*s
				var width := u.cross(Y)*.011*s
				quad(a-width,a+width,end+width,end-width,tint(LEAF,.61))
				var blade: Vector3 = X.rotated(Y,index*2.4)*.13*s
				var leaf_tip := a+blade-Y*.29*s
				var ribs := blade.cross(Y)*.22
				quad(a,a.lerp(leaf_tip,.4)+ribs,leaf_tip,a.lerp(leaf_tip,.4)-ribs,tint(palette,random(.66,1.23)))
				a = end

func grove(p: Vector3, s: float) -> void:
	rod(p,p+Y*2.4*s,.16*s,DARK,6,.078*s)
	var green := PINE.lerp(LEAF,random(0,.63))
	for j in 5:
		var d := X.rotated(Y,j*2.4)*random(.3,1.32)*s
		var b := p+Y*random(1.83,3.4)*s+d
		rod(p+Y*1.4*s,b,.09*s,DARK,5,.053*s)
		orb(b, Vector3(1.14,random(.62,1),1.2)*s,tint(green,random(.67,1.04)),8,4)

func pagoda(p: Vector3) -> void:
	rod(p,p+Y*1.3,2.8,STONE,8,2.63)
	for floor_index in 6:
		var center := p+Y*(1.3+floor_index*1.98)
		var r := 2.2-floor_index*.215
		rod(center,center+Y*2.1,r,DARK,8,r-.12)
		for j in 8:
			var a := j*TAU/8
			var axis := Z.rotated(Y,a)
			var front := Z.rotated(Y,a+PI/8)
			var b := center+front*r*.93
			box(b+Y*1.02,Vector3(.59,.81,.1),tint(GOLD,1,.5),Basis(Y,a+PI/8))
			rod(center+axis*r,center+axis*r+Y*1.68,.089,RED)
			var next := axis.rotated(Y,PI/4)
			var end := center+Y*1.54+axis*(r+.96)
			var near := center+Y*1.54+next*(r+.96)
			var tip := center+Y*2.74
			quad(end,near,near-Y*.15,end-Y*.15,INK)
			tri(end,near,tip,TILE)
			rod(end,tip,.065,TILE)
			rod(end,end+axis*.31+Y*.25,.11,TILE,6,.04)
	var spire := p+Y*13.42
	rod(spire,spire+Y*3,.139,INK,8,.038)
	for i in 5:
		orb(spire+Y*(.5+i*.31),Vector3(.37-i*.047,.098,.37-i*.047),GOLD,8,4)

func bridge(p: Vector3) -> void:
	for j in 42:
		var x := j*.5-10.5
		var b := x+.5
		var top_a := p+Vector3(x,4.32-.03*x*x,0)
		var top_b := p+Vector3(b,4.32-.03*b*b,0)
		var arch_a := p+Vector3(x,sqrt(maxf(0,1.-x*x/22.56))*3.37-.12,0)
		var arch_b := p+Vector3(b,sqrt(maxf(0,1.-b*b/22.56))*3.37-.12,0)
		var color := tint(STONE,random(.83,1.13))
		quad(arch_a-Z,arch_b-Z,arch_b+Z,arch_a+Z,DARK)
		quad(top_a-Z,top_b-Z,top_b+Z,top_a+Z,WHITE)
		for s in [-1.,1.]:
			var dir: Vector3 = Z*s
			quad(arch_a+dir,arch_b+dir,top_b+dir,top_a+dir,color)
			rod(arch_a+dir,arch_b+dir,.13,WHITE,5)
			rod(top_a+dir,top_b+dir,.068,INK,5)
			rod(top_a+dir+Y*.62,top_b+dir+Y*.62,.072,WHITE,5)
			if j%2 == 0:
				box(top_a+dir+Y*.36,Vector3(.16,.8,.16),WHITE)
				orb(top_a+dir+Y*.82,Vector3.ONE*.123,WHITE,6,4)
