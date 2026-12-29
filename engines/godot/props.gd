extends "res://model.gd"

const Take = preload("res://take.gd")
const WICKER := Color("#b27642")
const CHROME := Color("#acb6bf")
const BIKE_SADDLE := Vector3(-.225,.892,0)
const BIKE_AXLE := Vector3(-.048,.303,0)
const BIKE_GRIP := Vector3(.33,1.066,0)

func boat(parent: Node3D) -> void:
	for j in 36:
		var a := j/18.-1.
		var b := a+1./18
		for s in [-1.,1.]:
			for k in 6:
				var h := k/6.
				var color := tint(WOOD, .47+k*.08)
				if k == 4: color = Color("#9c3e24")
				quad(edge(a,h,s), edge(b,h,s), edge(b,h+1./6,s), edge(a,h+1./6,s), color)
				rod(edge(a,h,s),edge(b,h,s),.011,DARK,4)
			rod(edge(a,1,s),edge(b,1,s),.048,DARK,8)
			rod(edge(a,.84,s),edge(b,.84,s),.012,GOLD,5)
			if j%3 == 0:
				rod(edge(a,.42,s),edge(a,1,s),.032,DARK,6)
				orb(edge(a,.76,s),Vector3.ONE*.023,GOLD,6,3)
		var x := 3.37*(a+b)*.5
		var y := Take.Frame.deck_height(x)
		var axis := Basis(Z,atan((Take.Frame.deck_height(x+.095)-Take.Frame.deck_height(x-.095))/.19))
		box(Vector3(x,y-.033,0),Vector3(.185,.066,2*edge(a,.71,1).z),tint(WOOD,random(.76,1.02)),axis)
	for s in [-1.,1.]:
		quad(edge(s,0,-1),edge(s,0,1),edge(s,1,1),edge(s,1,-1),DARK)
		rod(edge(s,1,-1),edge(s,1,1),.064,WOOD)
	for x in [-2.34,-1.55,-.72]:
		box(Vector3(x,.607,0),Vector3(.3,.085,1.36),WOOD)
	rod(Vector3(2.58,.55,0),Vector3(2.58,1.82,0),.038,DARK)
	rod(Vector3(2.4,1.7,0),Vector3(3.11,1.7,0),.025,WOOD)
	for i in 4:
		rod(Vector3(2.58,1.61+i*.023,0),Vector3(2.58,1.63+i*.023,0),.044,GOLD)
	lantern(Vector3(3.025,1.68,0),.94)
	finish(parent,"Hull")
	lamp(parent,Vector3(3.025,1.4,0),1.32)
	for x in [-2.27,-.49]:
		for s in [-1.,1.]:
			rod(Vector3(x,.5,.67*s),Vector3(x,1.64,.67*s),.043,DARK)
	for j in 34:
		var a := Vector3(0,1.34+sin(j*PI/34)*.65,cos(j*PI/34)*.79)
		var b := Vector3(0,1.34+sin((j+1)*PI/34)*.65,cos((j+1)*PI/34)*.79)
		quad(a-X*2.49,b-X*2.49,b-X*.27,a-X*.27,tint(WICKER,random(.71,.95)))
		rod(a-X*2.49,a-X*.27,.011,tint(GOLD,.88),5)
	for x in [-2.49,-2.26,-1.36,-.46,-.27]:
		arc(Vector3(x,1.34,0),Z*.81,Y*.68,.035,DARK,30,PI)
		arc(Vector3(x+.033,1.34,0),Z*.81,Y*.68,.012,GOLD,30,PI)
	finish(parent,"Awning")
	lantern(Vector3.ZERO,.81)
	lamp(finish(parent,"Lamp"),-Y*.23,1.14)

func edge(t: float, h: float, side: float) -> Vector3:
	return Vector3((3+.57*h)*t,-.1+.62*h+.42*pow(absf(t),3),(.57+.24*h)*(1-.67*pow(t,4))*side)

func basket(p: Vector3, s: float, filled := true, hollow := false) -> void:
	if hollow:
		# 取出包子后要露出篮底，不能留下原来挡住馅料的整块封盖。
		rod(p,p+Y*.018*s,.196*s,tint(WICKER,.63),24,.201*s)
		for i in 24:
			var a := X.rotated(Y,i*TAU/24)
			var b := X.rotated(Y,(i+1)*TAU/24)
			quad(p+a*.196*s,p+(a*.263+Y*.245)*s,p+(b*.263+Y*.245)*s,p+b*.196*s,tint(WICKER,.9))
		for i in 6:
			var r := (.023+.031*i)*s
			arc(p+Y*.02*s,X*r,Z*r,.004*s,tint(WICKER,.77),20)
	else:
		rod(p,p+Y*.245*s,.196*s,WICKER,24,.263*s)
	for i in 11:
		var r := (.2+.007*i)*s
		arc(p+Y*.025*i*s,X*r,Z*r,.009*s,GOLD if i%2 else tint(WICKER,.73),22)
	for i in 26:
		var d := X.rotated(Y,i*TAU/26)
		rod(p+d*.198*s,p+(d*.271+Y*.25)*s,.008*s,tint(WICKER,.87),5)
	if filled:
		buns(p,s)
	arc(p+Y*.22*s,X*.266*s,Y*.299*s,.018*s,WICKER,24,PI)

func buns(p: Vector3, s: float) -> void:
	for i in 8:
		var center := p + (X.rotated(Y,i*TAU/7)*.171+Y*.25)*s if i else p+Y*.27*s
		orb(center,Vector3(.08,.062,.08)*s,PAPER,12)
		for k in 6:
			rod(center+X.rotated(Y,k*TAU/6)*.043*s+Y*.04*s,center+Y*.07*s,.018*s,Color("#efd4a1"),6,.011*s)

func split_basket(parent: Node3D) -> void:
	basket(Vector3.ZERO,1,false)
	finish(parent,"Basket")
	buns(Vector3.ZERO,1)
	finish(parent,"Buns")

func open_basket(parent: Node3D) -> void:
	parent.get_node("Basket").free()
	basket(Vector3.ZERO,1,false,true)
	finish(parent,"Basket")

func bike(parent: Node3D, split := false) -> void:
	var rear := Vector3(-.56,.339,0)
	var front := Vector3(.56,.339,0)
	var saddle := BIKE_SADDLE
	var pedal := BIKE_AXLE
	var fork := Vector3(.427,.81,0)
	var handle := BIKE_GRIP
	for center in [rear,front]:
		arc(Vector3.ZERO,X*.315,Y*.315,.024,INK,48)
		arc(Vector3.ZERO,X*.294,Y*.294,.009,CHROME,48)
		for k in 18:
			rod(Vector3.ZERO,X.rotated(Z,k*TAU/18)*.296,.003,CHROME,4)
		orb(X*.25,Vector3.ONE*.022,GOLD,8,4)
		rod(-Z*.04,Z*.04,.034,CHROME,8)
		finish(parent).position = center
	for pair in [[rear,saddle],[rear,pedal],[pedal,saddle],[pedal,fork],[saddle,fork],[front,fork],[fork,handle]]:
		rod(pair[0],pair[1],.023,Color("#235959"),10)
	arc(pedal+Z*.045,X*.084,Y*.084,.01,CHROME)
	rod(handle-Z*.28,handle+Z*.28,.016,CHROME)
	for side in [-1,1]:
		rod(handle+Z*side*.2,handle+Z*side*.32,.025,INK)
	orb(saddle+Y*.044,Vector3(.123,.036,.08),DARK)
	orb(handle+Z*.164+Y*.044,Vector3(.046,.029,.046),GOLD)
	if not split:
		basket(Vector3(.665,.73,0),.827)
	finish(parent)
	if split:
		var basket_root := Node3D.new()
		basket_root.name = "BasketRoot"
		parent.add_child(basket_root)
		split_basket(basket_root)

func scarf(root: Vector3, s: float, col: Color, time: float, breeze := Vector3.ZERO) -> void:
	for k in 2:
		var p := root
		var d := Vector3(0,.044,.02)*s
		for i in range(1,21):
			var u := i*.05
			var wave := 9*u-7*time+k
			var q := root+Vector3(-u*(1.-.33*k),u*(.16*sin(wave)-.25*k),u*(.12*cos(wave)+.16*k))*s
			q += breeze*u*u
			var e := Vector3(0,.091*cos(wave*.6),.087*sin(wave*.6))*s*(1.-smoothstep(.82,1.,u))
			quad(p+d,p-d,q-e,q+e,col)
			p = q
			d = e

func attachment(op: String, hand: Vector3, v: PackedFloat32Array, time: float) -> void:
	if op == "scarf":
		scarf(hand,clampf(v[0],0,12),Color("#f02b26"),time)
		return
	var a := Take.Frame.point(v)
	if op == "cord":
		var p := hand
		for i in range(1,25):
			var t := i/24.
			var q := hand.lerp(a,t)-Y*(4*v[3]*t*(1-t))
			rod(p,q,.019,tint(GOLD,.84 if i%2 else .94))
			p = q
	else:
		var axis := a.direction_to(hand)
		var top := hand+axis*.79
		rod(a,top,.026,Color("#b58b42"),10,.023)
		for j in 9:
			var joint := a.lerp(top,j/9.)
			rod(joint,joint+axis*.02,.03,DARK,10)
			rod(joint+axis*.02,joint+axis*.035,.028,GOLD,10)

func motion(op: String, p: Vector3, s: float, time: float) -> void:
	for i in (8 if op=="birds" else 22):
		var a := float(i)
		if op == "birds":
			var b := p+Vector3(sin(a*81)*3,sin(a*6.8)+.24*sin(time+a),cos(a*91)*3)*s
			var k := (.19+.05*cos(a))*s
			var angle := sin(time*7+a*1.6)*.87-.2
			tri(b-X*k,b+X*k*.54+Z*.16*k,b+X*k*.54-Z*.16*k,INK)
			for side in [-1,1]:
				var wing := b+Vector3(.06,sin(angle)*.68,side*cos(angle)*.78)*k
				var tip := wing+Vector3(-.57,sin(angle-.3)*.61,side*cos(angle-.3)*.72)*k
				quad(b-X*.43*k,b+X*.35*k,wing+X*.34*k,wing-X*.22*k,INK)
				tri(wing+X*.34*k,wing-X*.22*k,tip,INK)
		elif op == "leaves":
			var loc := p+Vector3(2*sin(a*5+time*.44),fposmod(a*7-time*.7,4)-2,cos(a+time*.45)*1.7)*s
			var axis := X.rotated(Y,time*3+a)*.068*s
			var width := Z.rotated(X,time*4+a)*.028*s
			quad(loc-axis,loc+width,loc+axis,loc-width,GOLD if i%2 else LEAF)
		elif op == "steam":
			var t := fposmod(time*.56+a/22,1)
			var center := p+Vector3(sin(a+time)*.06,t*.7,sin(a*5)*.09)*s
			orb(center,Vector3.ONE*.03*s*sin(t*PI),tint(PAPER,1,.2),6,4)
