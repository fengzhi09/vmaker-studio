shader_type spatial;

uniform vec3 original;
uniform vec3 chosen : source_color;

void vertex() {
	// GLB 的顶点色是线性的。按色相匹配衣料，保留褶皱处的明暗。
	float strength = dot(COLOR.rgb, original) / dot(original, original);
	vec3 delta = normalize(COLOR.rgb + vec3(0.00001)) - normalize(original);
	float mask = 1.0 - smoothstep(0.045, 0.095, length(delta));
	COLOR.rgb = mix(COLOR.rgb, chosen * strength, mask);
}

void fragment() {
	ALBEDO = COLOR.rgb;
	ROUGHNESS = 0.68;
	SPECULAR = 0.30;
}
