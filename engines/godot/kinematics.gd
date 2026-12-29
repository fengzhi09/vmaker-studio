extends RefCounted

static func put(body: PackedFloat32Array, i: int, p: Vector3) -> void:
	body[i] = p.x
	body[i+1] = p.y
	body[i+2] = p.z

# 两段肢体逆解，由引导向量决定关节弯曲方向。
static func joint(a: Vector3, b: Vector3, guide: Vector3, upper: float, lower: float) -> Vector3:
	var axis := a.direction_to(b)
	var gap := maxf(a.distance_to(b),.001)
	var along := clampf((upper*upper-lower*lower+gap*gap)/(2*gap),0,upper)
	var direction := guide.slide(axis).normalized()
	return a + axis*along + direction*sqrt(maxf(0,upper*upper-along*along))
