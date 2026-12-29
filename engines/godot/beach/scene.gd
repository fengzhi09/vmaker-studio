extends Node3D

const Model=preload("res://model.gd")
const Cast=preload("res://cast.gd")
const Rig=preload("res://kinematics.gd")
const X=Vector3.RIGHT
const Y=Vector3.UP
const Z=Vector3.BACK
const G=.48
const FIRE=Vector3(0,G,0)
const STARTS=[0,180,300,405,465,525,615,705,795,900]
const AMBER=Color("ffc750")
const TEAL=Color("20ddf2")
const RED=Color("fa4351")
var mat:=ShaderMaterial.new()
var sky:=ShaderMaterial.new()
var ocean:=ShaderMaterial.new()
var m:Model
var camera:=Camera3D.new()
var mirror:=Camera3D.new()
var focus:=CameraAttributesPractical.new()
var env:=Environment.new()
var sun:=DirectionalLight3D.new()
var rim:=DirectionalLight3D.new()
var fill:=DirectionalLight3D.new()
var flame:=OmniLight3D.new()
var flames:=MeshInstance3D.new()
var fireworks:=MeshInstance3D.new()
var people:Array[Node3D]=[]
var actors:Array[Cast]=[]
var ids:Array[int]=[]
var guitar:MeshInstance3D
var sun_direction:=Vector3(.24,.069,-1.).normalized()

func build():
	mat.shader=preload("res://beach/pigment.gdshader")
	m=Model.new(mat,3912)
	for effect in [flames,fireworks]:
		effect.material_override=mat
		effect.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
		add_child(effect)
	setup()
	beach()
	guests()

func setup():
	env.sky=Sky.new()
	sky.shader=preload("res://beach/sky.gdshader")
	env.sky.sky_material=sky
	env.sky.radiance_size=Sky.RADIANCE_SIZE_32
	env.background_mode=Environment.BG_SKY
	env.ambient_light_source=Environment.AMBIENT_SOURCE_COLOR
	env.reflected_light_source=Environment.REFLECTION_SOURCE_DISABLED
	env.tonemap_mode=Environment.TONE_MAPPER_ACES
	env.tonemap_white=4.5
	env.glow_enabled=true
	env.glow_intensity=1.3
	env.glow_bloom=.047
	env.ssao_enabled=true
	env.ssao_radius=.5
	env.ssao_intensity=1.7
	env.ssao_power=1.4
	env.adjustment_enabled=true
	env.adjustment_contrast=1.06
	env.adjustment_saturation=1.10
	env.fog_enabled=true
	env.fog_sky_affect=0.
	env.fog_density=.006
	env.fog_light_color=Color("a56f92")
	env.fog_light_energy=.21
	var bg=WorldEnvironment.new()
	bg.environment=env
	add_child(bg)
	add_child(camera)
	camera.attributes=focus
	camera.near=.03
	camera.far=225.
	camera.current=true
	var viewport=SubViewport.new()
	viewport.size=Vector2i(768,432)
	viewport.render_target_update_mode=SubViewport.UPDATE_ALWAYS
	add_child(viewport)
	mirror.set_cull_mask_value(2,false)
	mirror.near=.03
	mirror.far=225.
	viewport.add_child(mirror)
	mirror.current=true
	var sea=MeshInstance3D.new()
	var plane=PlaneMesh.new()
	plane.size=Vector2(330,190)
	plane.subdivide_depth=480
	plane.subdivide_width=190
	sea.mesh=plane
	ocean.shader=preload("res://beach/sea.gdshader")
	ocean.set_shader_parameter("mirror",viewport.get_texture())
	sea.material_override=ocean
	sea.layers=2
	sea.position.z=-92.
	sea.cast_shadow=GeometryInstance3D.SHADOW_CASTING_SETTING_OFF
	add_child(sea)
	for l in [sun,fill,rim,flame]:add_child(l)
	sun.shadow_enabled=true
	sun.shadow_opacity=.62
	sun.shadow_bias=.035
	sun.shadow_normal_bias=.72
	sun.directional_shadow_max_distance=29.
	sun.look_at(-Vector3(.38,.47,-1.))
	sun.light_color=Color("ffbc72")
	rim.light_color=Color("ff8736")
	fill.light_color=Color("bcaafa")
	flame.light_color=Color("ff8b30")
	flame.position=FIRE+Y*1.03
	flame.omni_range=7.
	flame.omni_attenuation=.93

func glowing(c:Color,power:=1.) ->Color:return m.tint(c,1.,power)
func sand(x:float,z:float)->Vector3:
	var edge=clampf((-z-3.)/4.5,0.,2.)
	return Vector3(x,G-edge*.48+edge*.033*sin(.6*x)+smoothstep(4.,13.,abs(x)+.26*abs(z))*(.062*sin(.72*x+.47*z)+.17*sin(.75*z+.34*x))*minf(1.,(11.+z)/8.),z)

func palm(p:Vector3,s:float):
	var bend=Vector3(m.random(-1.,1.),0,m.random(-.7,.7))
	var prev=p
	for i in 18:
		var h=(i+1)/18.
		var pt=p+s*(Y*(h*5.5)+bend*sin(h*1.7)*1.3)
		m.rod(prev,pt,.158*s*(1.-h*.45),m.tint(Color("684245"),m.random(.8,1.1)),8,.144*s*(1.-h*.46))
		prev=pt
	for i in 14:
		var side=X.rotated(Y,i*2.39)
		var across=side.cross(Y)
		var height=m.random(.24,1.98)
		var length=m.random(1.85,3.36)
		var stem=prev
		for j in 12:
			var t=(j+1)/12.
			var pos=prev+s*(side*t*length+Y*(height*sin(t*1.88)-1.66*t*t))
			m.rod(stem,pos,.022*s,Color("485e39"),5)
			var tip=pos+(pos-stem)*1.42
			var color=m.tint(Color("26856b"),m.random(.46,1.15))
			for k in [-1.,1.]:
				var ply=tip+s*(across*float(k)-Y*.56)*(.14+.23*sin(PI*t))*(1.-t*t)
				m.tri(stem,ply,pos,color)
			stem=pos
	for j in 4:m.orb(prev+Vector3(.18*cos(j*1.6),-.08,.18*sin(j*1.6))*s,Vector3.ONE*s*.15,Color("945433"))

func chain(a:Vector3,b:Vector3,bow:float):
	var prev=a
	var n=int(a.distance_to(b)/.4)
	for i in range(1,n+1):
		var t=float(i)/n
		var sphere=a.lerp(b,t)-Y*4*t*(1.-t)*bow
		m.rod(prev,sphere,.012,Color("2a2530"))
		m.rod(sphere,sphere-Y*.085,.022,Color("41272a"))
		var bulb=glowing(Color("fff2a5") if i%4!=1 else Color("ff803f"))
		m.orb(sphere-Y*.103,Vector3(.046,.065,.046),bulb)
		if i%3==0:
			m.tri(sphere+.096*X,sphere-.21*X-.034*Y,sphere-.42*Y,[RED,TEAL,AMBER][i%7%3])
		prev=sphere

func beach():
	for i in range(-96,96):
		var x=i*.48
		for j in range(-26,41):
			var z=j*.48
			var tone=m.tint(Color("e7b78a"),m.random(.962,1.022))
			m.quad(sand(x,z),sand(x,z+.48),sand(x+.48,z+.48),sand(x+.48,z),tone)
	for i in 1200:
		var x=m.random(-10.,10.)
		var z=m.random(-7.,7.)
		var c=[Color("ad8268"),Color("fff0d7"),Color("b5927e")][i%3]
		m.orb(sand(x,z),Vector3(1.,.35,1.)*m.random(.008,.035),c,5,3)
	for i in 50:
		var x=m.random(-44.,44.)
		var z=m.random(9.,17.)
		m.orb(Vector3(x,.8,z),Vector3(5.,m.random(1.,4.),3.3),Color("382f4b"))
		palm(Vector3(x,.15,z-4.),m.random(.55,1.72))
	for i in 24:
		var p=Vector3((1. if i%2 else -1.)*m.random(6.,22.),.25,m.random(-4.8 if i%2 else 2.,7.))
		palm(p,m.random(.65,1.35))
		for j in 4: m.grass(p+Vector3(m.random(-1.,1.),.15,m.random(-.8,.8)),m.random(.46,1.2),12)
	for i in 28:
		var p=Vector3(m.random(-79.,79.),-2.,m.random(-94.,-72.))
		m.orb(p,Vector3(m.random(4.,24.),m.random(2.,10.),m.random(4.,10.)),Color("523556"))
	m.finish(self,"沙滩与椰林")
	for a in [-1.,1.]:
		for b in [-1.,1.]:
			var tip=Vector3(float(a)*4.64,4.5,float(b)*3.7)
			m.rod(tip,tip-4.15*Y,.069,Color("4f2e33"))
			m.lantern(tip-Y*.2,1.25)
			var index=str(1+int(a+1)+int((b+1)*.5))
			m.finish(self,"灯笼"+index)
			m.lamp(self,tip-Y*.67,1.9)
			get_child(-1).name="灯光"+index
		chain(Vector3(float(a)*4.64,4.35,-3.7),Vector3(float(a)*4.64,4.35,3.7),.74)
		chain(Vector3(-4.64,4.26,float(a)*3.7),Vector3(4.64,4.26,float(a)*3.7),1.14)
		chain(Vector3(-4.64,4.15,float(a)*3.7),Vector3(4.64,4.15,-float(a)*3.7),.92)
		m.finish(self,"灯串"+str(int(a)))
	for i in 16:
		var unit=X.rotated(Y,float(i)*TAU/16.)
		m.orb(FIRE+unit*.805,Vector3(.157,.134,.192),m.tint(Color("53404b"),m.random(.8,1.2)))
		var at=FIRE+.58*unit
		m.rod(at,FIRE+Y*m.random(.42,.75)-unit*.22,.102,Color("421c19"),9,.073)
		m.rod(at,at-unit*.02,.103,Color("ae6433"),9)
		m.orb(FIRE+unit*.53+Y*.12,Vector3(.124,.12,.15),glowing(Color("ff5211")))
	m.finish(self,"篝火堆")

var performer:Node3D
var dancer:Node3D
var faces:Array[float]=[]
var handles:Array[MeshInstance3D]=[]
var center_guitar:=Vector3(.247,.986,.115)
var instrument:Basis

func invite(code:String,p:Vector3,yaw:float,s:float,color:Color=Color.BLACK):
	var group=Cast.new()
	group._look_loaded=true
	var costume=Cast.WARDROBE[code]
	group._slot=costume[0]
	group._character=costume[1]
	if color!=Color.BLACK:
		var rgb=Color(costume[2])
		group._dye=ShaderMaterial.new()
		group._dye.shader=preload("res://cast/dye.gdshader")
		group._dye.set_shader_parameter("original",Vector3(pow(rgb.r,2.2),pow(rgb.g,2.2),pow(rgb.b,2.2)))
		group._dye.set_shader_parameter("chosen",color)
	var person=group.make_actor(costume[0])
	assert(person!=null)
	add_child(person)
	person.position=p
	person.scale*=s
	person.rotation.y=yaw
	people.append(person)
	actors.append(group)
	ids.append(costume[0])
	faces.append(yaw)
	return person

func acoustic():
	var wood=Color("c36729")
	var ivory=Color("ffe1a1")
	var edge=Color("672e26")
	var dark=Color("321f28")
	var contour=[]
	for i in 96:
		var a=i*TAU/96.
		var u=cos(a)
		var expand=(1.-.312*exp(-pow((u+.123)/.39,2.)))*(1.+.165*u)
		contour.append(Vector3(0,.207*sin(a)*expand,.261*u))
	for i in 96:
		var p=contour[i]
		var q=contour[(i+1)%96]
		m.quad(p,q,q-X*.109,p-X*.109,edge)
		m.tri(Vector3.ZERO,p,q,wood)
		m.tri(-X*.109,p-X*.109,q-X*.109,edge)
		m.rod(p,q,.0041,ivory,6)
	m.box(Vector3(-.033,.0,-.51),Vector3(.049,.048,.589),edge)
	m.box(Vector3(-.004,.0,-.514),Vector3(.018,.057,.612),dark)
	m.box(Vector3(-.024,.0,-.876),Vector3(.027,.085,.159),edge,Basis(Y,.17))
	var sound=-Z*.077
	m.rod(sound,sound+.003*X,.066,ivory,32)
	m.rod(sound,sound+.004*X,.061,dark,32)
	m.rod(sound,sound+.005*X,.058,Color("120d14"),32)
	m.arc(sound+.006*X,Y*.054,Z*.054,.0023,ivory,32)
	m.box(Z*.151+X*.006,Vector3(.015,.12,.024),dark)
	m.box(Z*.154+X*.012,Vector3(.009,.073,.004),ivory)
	for j in 17:
		var fr=Z*(-.217-.568*pow(.922,j))
		m.rod(fr-Y*.028+X*.005,fr+Y*.028+X*.005,.0014,Color("d6bd83"))
		if j==2 or j==5 or j==7 or j==10:m.orb(fr-Z*.014+X*.006,Vector3.ONE*.004,ivory)
	for i in 6:
		var p=Y*.008*(i-2.5)
		m.rod(p+Z*.161+X*.018,p-Z*.806+X*.012,.00074,Color("f0e7c5"),6)
		var pin=Z*(-.842-.04*(i%3))+Y*(.051 if i%2>0 else -.051)-X*.023
		m.rod(pin,pin*.95,.013,Color("d3b66d"),8)
	guitar=m.finish(performer,"六弦琴")

func set_decoration():
	m.box(Vector3(0,G+.075,-2.5),Vector3(5.34,.15,1.6),Color("623332"))
	for i in 24:
		m.box(Vector3(-2.55+i*.22,G+.156,-2.5),Vector3(.213,.025,1.57),m.tint(Color("ae7255"),m.random(.8,1.2)))
	m.box(Vector3(0,G+.11,-1.69),Vector3(5.33,.019,.019),glowing(AMBER))
	m.finish(self,"木舞台")
	for s in [-1.,1.]:
		var a=Vector3(1.89*s,G+.17,-2.48)
		m.box(a+Y*.40,Vector3(.48,.80,.43),Color("171729"))
		for h in [.22,.57]:
			var b=a+Y*h+Z*.217
			m.rod(b,b+Z*.024,.158,Color("484056"),22)
			m.rod(b,b+Z*.029,.141,Color("151122"),22)
			m.arc(b+Z*.026,X*.151,Y*.151,.007,glowing(TEAL),30)
			m.orb(b+Z*.034,Vector3(.062,.062,.028),Color("302632"))
		m.finish(self,"音箱"+str(int(s)))
		m.lamp(self,a+Z*.88+Y*.57,1.25)
		get_child(-1).name="舞台灯"+str(int(s))
	for i in 5:
		var a=Vector3(2.36-.12*i,G+.06,-1.85)
		m.orb(a,Vector3(.042,.041,.042),glowing(AMBER))
		m.orb(a-4.23*X,Vector3(.042,.041,.042),glowing(AMBER))
	m.finish(self,"脚灯")
	for i in 9:
		var a=Vector3(m.random(-8.,8.),G,m.random(4.,7.))
		var c=[TEAL,AMBER,RED][i%3]
		m.rod(a,a+1.81*Y,.036,Color("613441"))
		for j in 12:
			var u=X.rotated(Y,j*TAU/12.)
			var v=X.rotated(Y,(j+1)*TAU/12.)
			m.tri(a+Y*2.22,a+Y*1.84+u*1.02,a+Y*1.84+v*1.02,c if j%2 else Color("fbd9ac"))
			m.quad(a+Y*1.84+u*1.02,a+Y*1.84+v*1.02,a+Y*1.75+v*1.02,a+Y*1.75+u*1.02,c if j%2 else Color("fbd9ac"))
		m.finish(self,"阳伞"+str(i))

func guests():
	set_decoration()
	performer=invite("rock",Vector3(0,G+.169,-2.32),-PI/2,1.)
	dancer=invite("folk",Vector3(1.96,G,.38),-1.83,.952,Color("2cbab2"))
	invite("man",Vector3(-1.88,G,.27),-.76,1.03,Color("eb5345"))
	invite("girl",Vector3(-1.41,G,-1.23),-.97,.90)
	invite("young",Vector3(1.20,G,-1.37),-1.99,.968,Color("1779ae"))
	invite("girl",Vector3(.83,G,1.65),1.79,.939,Color("db3c5d"))
	invite("young",Vector3(-.77,G,1.61),.97,1.09)
	invite("folk",Vector3(3.42,G,-1.54),-2.56,.91,Color("d977e3"))
	invite("man",Vector3(-3.3,G,-1.65),-.61,.971,Color("1691b8"))
	acoustic()
	for i in range(1,people.size()):
		var c=[AMBER,TEAL,RED][i%3]
		m.rod(Vector3.ZERO,Y*.084,.017,Color("332635"))
		m.rod(Y*.081,Y*.374,.018,glowing(c),12)
		m.orb(Y*.374,Vector3.ONE*.018,glowing(c))
		handles.append(m.finish(people[i],"荧光棒"))

func perform(t:float):
	for j in people.size():
		var joints=PackedFloat32Array()
		joints.resize(48)
		var a=TAU*(t-j*.031)
		var p=TAU*(j*.317+t*.5)
		var playing=j==0
		var cheer=clampf((t-14.)/3.,0.,1.)
		var jump=0.
		if j>0:jump=maxf(0.,sin(a*2.-PI*.13))*.129*cheer
		var pelvis=Vector3(.012,.764+.026*sin(a*2.)+jump,.041*sin(a))
		var torso=pelvis+Vector3(.058+.024*cos(a),.48,.04*sin(a-.31))
		var neck=torso+Vector3(.036,.13,0.)
		Rig.put(joints,0,pelvis)
		Rig.put(joints,3,torso)
		Rig.put(joints,6,neck)
		var pose=PackedFloat32Array()
		pose.resize(13)
		pose[2]=.58+.15*cos(a*.5)
		pose[3]=4.*sin(a)-7. if playing else 6.+6.*cos(a+.44)
		pose[4]=14.*cos(p)
		pose[7]=.85 if playing else .29+.21*cheer
		if playing:
			instrument=Basis(X,.23+.043*sin(a))*Basis(Y,-.084)
			center_guitar=pelvis+Vector3(.296,.228,.106)
			guitar.transform=Transform3D(instrument,center_guitar)
		else:
			var turn=0.
			if t>=23.5:turn=PI/2-faces[j]
			people[j].rotation.y=faces[j]+.14*sin(p)+turn
			pose[5]=.15
		for side in 2:
			var signz=-1. if side==0 else 1.
			var idx=9+side*19
			var hip=pelvis+.098*signz*Z
			var ankle=Vector3(.081*signz,.103+jump,.212*signz)
			var knee=Rig.joint(hip,ankle,Vector3(1.,0.,.18*signz),.386,.381)
			var shoulder=torso+.20*signz*Z
			var wrist:Vector3
			if playing:
				if side==0:wrist=center_guitar+instrument*Vector3(.035,-.006,-.534+.07*sin(a*.5))
				else:wrist=center_guitar+instrument*Vector3(.093,.038+.105*sin(a*2),-.038+.03*cos(a*2))
			else:
				var swing=sin(p+signz*.8)
				var height=.245+.17*cos(a+signz)+.073*cheer
				if j==1:height=.327+.103*cos(a+signz)
				wrist=shoulder+Vector3(.156+.10*cos(a+signz),height,signz*(.18+.145*swing)+.062*cos(a))
				if side==0 and j%2==1:
					wrist=shoulder+Vector3(.28+.175*cos(a),-.233+.257*sin(a),-.275)
			var elbow=Rig.joint(shoulder,wrist,Vector3(-.42,-1.,signz*.58),.319,.326)
			Rig.put(joints,idx,hip)
			Rig.put(joints,idx+3,knee)
			Rig.put(joints,idx+6,ankle)
			Rig.put(joints,idx+9,shoulder)
			Rig.put(joints,idx+12,elbow)
			Rig.put(joints,idx+15,wrist)
		var hands=actors[j].pose_actor(people[j],ids[j],joints,pose,t+j*.09)
		if not playing:
			handles[j-1].position=hands[1]
			handles[j-1].rotation=Vector3(.61*sin(a+.43),0,.26*sin(a+.15))

func alive(t:float):
	for i in 21:
		var wave=i*2.39+t*6.
		var unit=X.rotated(Y,i*2.39)
		var h=(1.13-i*.035)*(.89+.22*sin(wave)+.09*cos(2.8*wave))
		var base=FIRE+unit*(i*.023)+Y*.18
		var tip=base+Y*h+X*(.133*sin(wave)+.056)-unit*.16
		var belly=base.lerp(tip,.58)+X*.052*cos(1.84*wave)
		var c=Color("ff4204") if i%4 else Color("ff920c")
		m.rod(base,belly,.154,glowing(Color("ff8609"),.54),6,.099)
		m.rod(belly,tip,.099,glowing(c,.76),6,.001)
		if i%2:
			m.rod(base+unit*.13,belly+unit*.087,.078,glowing(Color("ffcf31"),.88),6,.001)
	for i in (0 if t>=10. and t<15.5 else 74):
		var u=fposmod(i*.614+t*(.39+.036*(i%5)),1.)
		var unit=X.rotated(Y,i*2.39+u)
		var root=FIRE+unit*(.38+u*.20)+Y*(.59+u*(1.75+.25*(i%3)))+X*(.09*cos(i+u*7.)+.46*u*u)
		var r=(1.-u*u)*(.009+.004*(i%3))
		m.rod(root,root+.038*Y,r,glowing(AMBER if i%3 else RED),4,.001)
	flames.mesh=m.surface.commit()
	m.reset()
	if t>23.4:
		shell(t-24.94,Vector3(5.,13.,-24.),7.9,Color("ff3270"),AMBER)
		shell(t-25.66,Vector3(-8.,9.,-28.),5.,TEAL,AMBER)
		shell(t-26.26,Vector3(13.,11.,-31.),6.,AMBER,RED)
		shell(t-27.12,Vector3(1.,10.,-32.),5.,Color("c166ff"),TEAL)
		shell(t-28.06,Vector3(-14.,12.,-26.),6.7,RED,AMBER)
		shell(t-28.58,Vector3(12.,10.,-29.),6.8,TEAL,Color("b784ff"))
		shell(t-29.17,Vector3(-1.,14.,-27.),7.9,AMBER,Color("ff3972"))
		fireworks.mesh=m.surface.commit()
		m.reset()
	else:
		fireworks.mesh = null

func shell(age:float,o:Vector3,r:float,color:Color,core:Color):
	if age< -1.25 or age>2.02:return
	if age<0.:
		var u=1.+age/1.25
		var a=o-Y*o.y*pow(1.-u,1.45)+X*(cos(u*19.)*.062+.4*u-.4)
		m.rod(a-Y*2.,a,.002,glowing(AMBER),6,.042)
		m.orb(a,Vector3.ONE*.115,glowing(Color.WHITE),6,4)
		return
	var fade=clampf(2.02-age,0.,1.)
	for i in 131:
		var y=fposmod(i*.716,2.)-1.
		var unit=X.rotated(Y,i*2.39996)*sqrt(1.-y*y)+Y*y
		var velocity=unit*r*(.51 if i%4==0 else .887+.125*cos(i*12.))
		var c=core if i%4==0 else color
		if i%9==0:c=Color("fff1cd")
		var root=o+velocity*(1.-exp(-age*3.2))-Y*age*age*1.52
		var width=fade*(.069+.016*cos(18.*age+i))
		if i%3:m.orb(root,Vector3.ONE*width*1.54,glowing(c.lerp(Color.WHITE,.33)),4,3)
		for j in 6:
			var a=maxf(0.,age-(j+1)*minf(.096,age*.163))
			var pos=o+velocity*(1.-exp(-a*3.2))-Y*a*a*1.52
			var off=(root-pos).cross(Z).normalized()*width
			var col=glowing(c,fade*(1.-j*.153))
			m.quad(root-off,root+off,pos+off*.79,pos-off*.79,col)
			root=pos
			width*=.79
	var flash=maxf(0.,1.-age*3.)
	if flash>0.:m.orb(o,Vector3.ONE*flash*.54,glowing(Color("fffbe5")))
	rim.light_energy+=.812*flash

func camera_pose(eye:Vector3,target:Vector3,angle:float,blur:=.0):
	camera.position=eye
	camera.look_at(target)
	camera.fov=angle
	var ref=Vector3(1,-1,1)
	mirror.position=eye*ref
	mirror.look_at(target*ref)
	mirror.fov=angle
	rim.look_at((eye-target).normalized()+Vector3(.092,-.16,.24))
	fill.look_at((target-eye).normalized()-Vector3(.25,.52,.08))
	var distance=eye.distance_to(target)
	focus.dof_blur_far_enabled=blur>0.
	focus.dof_blur_far_distance=distance*1.26
	focus.dof_blur_far_transition=2.+distance*.43
	focus.dof_blur_near_enabled=blur>0.
	focus.dof_blur_near_distance=distance*.49
	focus.dof_blur_near_transition=distance*.44
	focus.dof_blur_amount=blur

func paint(f:int):
	var t=f/30.
	var dusk=smoothstep(4.,25.,t)
	env.ambient_light_color=Color("ba9bff")
	env.ambient_light_energy=lerp(.51,.25,dusk)
	env.tonemap_exposure=lerp(.74,.64,dusk)
	flame.light_energy=(2.75+.4*sin(23.*t))*(.65+dusk)
	sun.light_energy=lerp(2.,.33,dusk)
	fill.light_energy=.38
	rim.light_energy=1.58
	for shader in [sky,ocean]:
		shader.set_shader_parameter("seconds",t)
		shader.set_shader_parameter("dusk",dusk)
		shader.set_shader_parameter("sun",sun_direction)
	alive(t)
	perform(t)
	var shot=0
	while f>=STARTS[shot+1]:shot+=1
	var u=(f-STARTS[shot])/float(STARTS[shot+1]-STARTS[shot])
	var a=0.
	match shot:
		0:
			camera_pose(Vector3(-27.+23.*u,.71+3.33*u,-11.+3.*u),Vector3(-6.+6*u,1.49,0.),45.)
		1:
			camera_pose(Vector3(3.46-2.14*u,2.04-.21*u,2.63-.28*u),dancer.position+Y*1.395,34.-6.*u,.22)
		2:
			camera_pose(Vector3(-.79+1.09*u,1.61+.49*u,-.405-.09*u),performer.position+Y*1.31,43.-3.*u,.18)
		3:
			var target=performer.global_transform*center_guitar
			camera_pose(target+Vector3(.34+.352*u,.19+.089*u,.842),target+Vector3(.012+.354*u,.055,.0),32.,.20)
		4:
			camera_pose(Vector3(-.82+1.61*u,4.84+2.16*u,1.81-.62*u),FIRE+Y*.6,56.-6.*u,.0)
		5:
			a=-1.14+.99*u
			camera_pose(Vector3(4.63*sin(a),1.13+.823*u,4.66*cos(a)),Vector3(0,1.7,0.),42.+2.*u,.06)
		6:
			camera_pose(Vector3(.86+1.64*u,1.53+.44*u,3.14-1.14*u),dancer.position+Y*1.21,38.,.16)
		7:
			camera_pose(Vector3(-.507-.08*u,1.55+1.17*u,-.76),Vector3(1.,2.43+u*3.71,-7.),55.,.0)
		8:
			camera_pose(Vector3(-1.+1.12*u,2.8+u*.45,5.25+u*1.45),Vector3(0,4.15,-5.24),49.,.0)
