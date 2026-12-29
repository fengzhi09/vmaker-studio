shader_type spatial;
render_mode unshaded, cull_disabled, shadows_disabled;
uniform float seconds;
varying float phase;

void vertex() {
	phase = MODEL_MATRIX[3].x;
	MODELVIEW_MATRIX = VIEW_MATRIX * mat4(INV_VIEW_MATRIX[0],INV_VIEW_MATRIX[1],INV_VIEW_MATRIX[2],MODEL_MATRIX[3]);
}
void fragment() {
	float h = 1.0-UV.y;
	float t = h*8.0-seconds*1.6+phase;
	float x = UV.x-.50-h*.22-h*.065*sin(t);
	float w = (.038+h*.18)*(.89+.16*sin(t*1.67));
	float opacity = (1.0-smoothstep(.0,w,abs(x)))*(1.0-h)*smoothstep(.0,.08,h);
	ALBEDO = vec3(.91,.68,.56);
	ALPHA = opacity*(.68+.18*cos(t*2.56));
}
