shader_type sky;
uniform vec3 sun;
uniform float seconds;
uniform float warmth;
uniform bool night;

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
void sky() {
	vec3 ray = EYEDIR;
	float y = max(0.,ray.y);
	vec2 p = ray.xz / (.2+y) * vec2(2.8,4.2) + seconds * vec2(.012,.003);
	float cloud = noise(p)*.56+noise(p*2.27)*.25+noise(p*5.8)*.13+noise(p*15.)*.06;
	float band = smoothstep(.44,.73,cloud)*smoothstep(.03,.28,y);
	float d = max(0.,dot(sun,ray));
	vec3 horizon = mix(vec3(1.48,.69,.43),vec3(1.59,.4,.26),warmth);
	vec3 zenith = vec3(.039,.162,.37);
	vec3 disc = vec3(6.,3.5,1.2);
	if (night) {
		horizon = vec3(.25,.066,.45);
		zenith = vec3(.003,.007,.051);
		disc = vec3(1.1,2.5,4.);
	}
	vec3 base = mix(horizon,zenith,smoothstep(.06,.53,y));
	base += band * (night ? vec3(.045,.06,.23) : vec3(.68,.23,.12));
	base += disc * (pow(d,38.)*.08 + pow(d,370.)*.11 + smoothstep(.99908,.99925,d));
	if (night) {
		vec2 uv = (ray.xz/(1.+y))*195.;
		float star = smoothstep(.982,1.,hash(floor(uv)));
		base += vec3(star*(1.-smoothstep(.04,.24,length(fract(uv)-.5))))*smoothstep(.14,.48,y);
	}
	COLOR = base;
}
