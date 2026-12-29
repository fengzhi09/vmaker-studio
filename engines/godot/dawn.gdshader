shader_type sky;
uniform vec3 sun;
uniform float warmth;
uniform float seconds;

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
float mist(vec2 p) {
	return noise(p)*.55 + noise(p*2.3)*.26 + noise(p*5.5)*.13 + noise(p*13.2)*.06;
}
float ridge(vec3 ray, float seed) {
	vec2 p = ray.xz * vec2(13.8,14.0) + seed;
	return .03 + .34*pow(mist(p),1.62) + .025*noise(p*16.) + .011*noise(p*36.);
}
void sky() {
	vec3 ray = EYEDIR;
	float y = max(.0, ray.y);
	float az = dot(normalize(ray.xz), normalize(sun.xz));
	float d = max(.0,dot(ray,sun));
	float haze = pow(max(.0,az),4.);
	float moving = seconds*.005;
	float dusk = smoothstep(.51,.94,warmth);
	float clouds = mist(vec2(ray.x+ray.z + moving, y*2.85+ray.z*.25)*6.2);
	vec3 peach = mix(vec3(1.24,.82,.51), vec3(1.62,.39,.14), dusk);
	vec3 horizon = mix(mix(vec3(.58,.8,.9),vec3(.55,.32,.43),dusk),peach,.09+.9*haze);
	vec3 high = mix(vec3(.03,.29,.58), vec3(.042,.04,.182), dusk);
	vec3 sky_color = mix(horizon, high, smoothstep(.04,.46-dusk*.15,y+clouds*.067));
	sky_color = mix(sky_color, horizon*1.42, smoothstep(.42,.79,clouds)*.54);
	vec3 glow = mix(vec3(1.,.7,.4),vec3(1.,.33,.09),dusk) * (pow(d,19.)*.44 + pow(d,130.)*.65 + pow(d,875.)*1.5);
	sky_color += glow;
	vec3 range = ray;
	range.xz = normalize(ray.xz);
	for (int i=0; i<4; ++i) {
		float f = float(i)/3.;
		float height = ridge(range, 92.54*f+7.)*(1.38-f*.94);
		height *= 1.-.68*dusk*pow(max(.0,az),44.);
		float fog = smoothstep(.0,.11,height-y);
		vec3 ink = mix(vec3(.023,.175,.23), vec3(.065,.036,.115), dusk);
		vec3 hill = mix(horizon,ink, .34+f*.58);
		hill += glow*.12 + vec3(.17,.075,.035)*haze;
		float grain = mist(ray.xz*125.+y*16.);
		hill *= .91+.13*grain+.07*clouds;
		hill = mix(hill,horizon, .37*fog + .29*(1.-smoothstep(.0,.05,y)));
		sky_color = mix(sky_color,hill,1.-smoothstep(height-.001,height+.001,y));
	}
	float disc = smoothstep(.99915,.99929,d);
	vec3 sunlight = mix(vec3(4.,4.,3.),vec3(6.,3.5,1.2),dusk);
	COLOR = sky_color + sunlight*disc*smoothstep(.035,.09,ray.y);
}
