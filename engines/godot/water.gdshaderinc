uniform sampler2D mirror : source_color, filter_linear, repeat_disable;
uniform vec3 sun;
uniform float seconds;
uniform float warmth;
uniform vec4 wake[4];
uniform vec3 ring[4];
#ifdef SCENE_ACCENT
uniform vec4 accent : source_color = vec4(0.0);
uniform bool night = false;
#endif

varying vec3 world;
void vertex() {
	world = (MODEL_MATRIX * vec4(VERTEX,1.)).xyz;
}
float hash(vec2 p) {
	vec3 q = fract(p.xyx*vec3(.1031,.11369,.13787));
	q += dot(q,q.yzx + 19.19);
	return fract((q.x+q.y)*q.z);
}
float noise(vec2 p) {
	vec2 f = fract(p);
	f *= f*(3.0-2.0*f);
	vec2 b = floor(p);
	return mix(mix(hash(b),hash(b+vec2(1,0)),f.x),mix(hash(b+vec2(0,1)),hash(b+vec2(1)),f.x),f.y);
}
void fragment() {
	vec2 p = world.xz;
	float t = seconds;
	vec3 ray = normalize(CAMERA_POSITION_WORLD - world);
	float distance_to_eye = length(CAMERA_POSITION_WORLD-world);
	float close = exp(-distance_to_eye*.043);
	float coarse = noise(p*vec2(.8,3.2)+vec2(.33,-.41)*t);
	float fine = noise(p*vec2(3.,12.)+vec2(-.16,.82)*t+coarse);
	float wave = (.5-coarse)*.77 + (.5-fine)*.44;
	float foam = 0.;
	for (int i=0; i<4; i++) {
		if (wake[i].z > 0.) {
			vec2 q = p - wake[i].xy;
			float a = wake[i].w;
			vec2 b = vec2(cos(a),sin(a));
			q = vec2(-dot(q,b),abs(dot(q,vec2(-b.y,b.x))));
			float trail = abs(q.y-.74-q.x*.21-.24*coarse);
			float cut = smoothstep(-2.6,.5,q.x)*(1.-smoothstep(.5,11.,q.x))*wake[i].z;
			foam += cut*(1.-smoothstep(.0,.72,trail))*smoothstep(.42,.88,fine);
			wave += sin(trail*21.+t*4.)*cut*.36;
		}
		if (ring[i].z >= 0.) {
			float r = length(ring[i].xy-p);
			float phase = r-ring[i].z*.84;
			float strength = exp(-abs(phase)*4.-r*.52);
			wave += cos(phase*36.)*strength*.86;
			foam += smoothstep(.83,1.,sin(phase*36.))*strength;
		}
	}
	vec2 uv = vec2(SCREEN_UV.x, 1.-SCREEN_UV.y);
	uv += vec2((fine-.5)*.011,wave*.053)*(.4+close);
	vec3 reflect_color = texture(mirror,uv).rgb*vec3(.68,.81,.84);
	float dusk = smoothstep(.51,.94,warmth);
	vec3 base = mix(vec3(.008,.098,.12),vec3(.032,.027,.102),dusk);
#ifdef SCENE_ACCENT
	if (night) {
		base = vec3(.003,.009,.047);
		reflect_color *= vec3(1.34,1.27,1.3);
	} else {
		base = mix(base,accent.rgb*.46,.51*accent.a);
	}
#endif
	float fresnel = pow(clamp(1.-ray.y,0.,1.),3.);
	vec3 color = mix(base,reflect_color, .36+.34*fresnel);
	vec3 n = normalize(vec3(.022*sin(p.x*8.+t),1.,wave*.14));
	float dazzle = max(.0,dot(reflect(-ray,n),sun));
	float streak = pow(dazzle,325.)*1.74 + pow(dazzle,44.)*.44;
#ifdef SCENE_ACCENT
	vec3 gleam = night ? vec3(.15,.36,.66) : mix(vec3(1.,.66,.28),vec3(1.36,.44,.1),dusk);
	color += gleam*streak*(.5+fine);
#else
	color += mix(vec3(1.,.66,.28),vec3(1.36,.44,.1),dusk)*streak*(.5+fine);
#endif
	color += vec3(.52,.76,.68)*(foam*.56+.04*close*wave);
	ALBEDO = color;
}
