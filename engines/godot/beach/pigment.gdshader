shader_type spatial;
render_mode cull_disabled, diffuse_burley, specular_schlick_ggx;
uniform vec4 tint : source_color = vec4(0.0);
varying vec3 local;

float hash(vec3 p) {
	p = fract(p * 0.1031);
	p += dot(p, p.yzx + 33.33);
	return fract((p.x + p.y) * p.z);
}

float noise(vec3 p) {
	vec3 f = fract(p);
	f = f*f*(3.0-2.0*f);
	vec3 b = floor(p);
	return mix(mix(mix(hash(b),hash(b+vec3(1,0,0)),f.x),
	               mix(hash(b+vec3(0,1,0)),hash(b+vec3(1,1,0)),f.x),f.y),
	           mix(mix(hash(b+vec3(0,0,1)),hash(b+vec3(1,0,1)),f.x),
	               mix(hash(b+vec3(0,1,1)),hash(b+vec3(1)),f.x),f.y),f.z);
}
void vertex() {
	local = VERTEX;
}
void fragment() {
	if (!FRONT_FACING) { NORMAL = -NORMAL; }
	float age = noise(local*vec3(3.8,6.4,4.1));
	float grain = noise(local*vec3(9.0,96.0,13.0)+age*4.0);
	float shading = 0.78 + age*0.23 + grain*0.21;
	ALBEDO = mix(pow(COLOR.rgb,vec3(2.2)), tint.rgb, tint.a)*shading;
	EMISSION = ALBEDO * (1.0-COLOR.a) * 4.25;
	ROUGHNESS = 0.68;
	SPECULAR = 0.22;
}
