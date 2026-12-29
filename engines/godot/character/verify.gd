extends SceneTree
## 核对本地建模器输出的人物 GLB：可读、有蒙皮骨架、六段动作都能定位并播放。任何一项不符都以非零码退出。
## 用法：godot --headless --script <本文件的绝对路径> -- <character.glb 的绝对路径>

const SEGMENTS := 6 # 六段基础动作
const SEGMENT := 3.0 # 每段 3 秒，共 18 秒
const LENGTH_TOLERANCE := 1.0 # 总时长的允许误差（秒）
const SHORT_LENGTH_TOLERANCE := 0.5 # 约 3 秒短动作的时长允许误差（秒）
const PROBE := 1.0 # 每段开头后 1 秒
const POSE_TOLERANCE := 1e-3 # 骨骼姿态与动画取值的允许误差
const REST_TOLERANCE := 1e-4 # 离开静止姿态的最小变化


func _init() -> void:
	call_deferred("verify")


func reject(code: int, reason: String) -> void:
	printerr("人物验证失败：" + reason)
	quit(code)


func verify() -> void:
	var args := OS.get_cmdline_user_args()
	if args.size() != 1:
		reject(2, "应只传入一个人物 GLB 的路径")
		return
	GLTFDocument.register_gltf_document_extension(GLTFDocumentExtensionConvertImporterMesh.new())
	var document := GLTFDocument.new()
	var state := GLTFState.new()
	if document.append_from_file(args[0], state) != OK:
		reject(3, "人物 GLB 无法读取")
		return
	var scene := document.generate_scene(state, 30.0, false, false)
	if scene == null:
		reject(3, "人物 GLB 无法生成场景")
		return
	root.add_child(scene)
	var problem := examine(scene)
	root.remove_child(scene)
	scene.free()
	if problem.is_empty():
		quit()
	else:
		reject(4, problem)


func examine(scene: Node) -> String:
	var bones := 0
	var skinned := 0
	for node in scene.find_children("*", "Skeleton3D", true, false):
		bones += (node as Skeleton3D).get_bone_count()
	for node in scene.find_children("*", "MeshInstance3D", true, false):
		var mesh := node as MeshInstance3D
		if mesh.skin and mesh.get_node_or_null(mesh.skeleton) is Skeleton3D:
			skinned += 1
	if bones == 0:
		return "没有骨架"
	if skinned == 0:
		return "没有绑定骨架的蒙皮网格"
	var clips := []
	var shorts := []
	for node in scene.find_children("*", "AnimationPlayer", true, false):
		var player := node as AnimationPlayer
		for clip in player.get_animation_list():
			var anim := player.get_animation(clip)
			if absf(anim.length - SEGMENTS * SEGMENT) <= LENGTH_TOLERANCE:
				clips.append(clip)
				var problem := play(player, clip, anim)
				if not problem.is_empty():
					return problem
			else:
				var problem := check_short(player, clip, anim)
				if not problem.is_empty():
					return problem
				shorts.append(clip)
	if clips.is_empty():
		return "没有约 %d 秒的动作" % roundi(SEGMENTS * SEGMENT)
	print("人物验证通过：骨骼 %d，蒙皮网格 %d，动作 %s，短动作 %s" % [bones, skinned, clips, shorts])
	return ""


## 逐段定位后比对骨架与动画取值，返回空串表示六段都能真实播放。
func play(player: AnimationPlayer, clip: String, anim: Animation) -> String:
	var base := player.get_node_or_null(player.root_node)
	if base == null:
		return "动作「%s」找不到根节点" % clip
	var kinds := []
	var targets := []
	var indices := []
	for track in anim.get_track_count():
		var path := anim.track_get_path(track)
		var node := base.get_node_or_null(path)
		var kind := anim.track_get_type(track)
		var index := -1
		match kind:
			Animation.TYPE_POSITION_3D, Animation.TYPE_ROTATION_3D, Animation.TYPE_SCALE_3D:
				if node is Skeleton3D:
					index = (node as Skeleton3D).find_bone(path.get_subname(0))
				if index < 0:
					return "动作「%s」的轨道未绑定骨骼：%s" % [clip, path]
			Animation.TYPE_BLEND_SHAPE:
				if node is MeshInstance3D:
					index = (node as MeshInstance3D).find_blend_shape_by_name(path.get_subname(0))
				if index < 0:
					return "动作「%s」的轨道未绑定形态键：%s" % [clip, path]
			_:
				if node == null:
					return "动作「%s」的轨道未绑定节点：%s" % [clip, path]
		kinds.append(kind)
		targets.append(node)
		indices.append(index)
	if indices.is_empty():
		return "动作「%s」没有轨道" % clip
	player.play(clip)
	var moved := false
	for segment in SEGMENTS:
		var at := segment * SEGMENT + PROBE
		player.seek(at, true)
		if not is_finite(player.current_animation_position) or absf(player.current_animation_position - at) > POSE_TOLERANCE:
			player.stop()
			return "动作「%s」无法定位到第 %d 段开头后 1 秒" % [clip, segment + 1]
		for track in anim.get_track_count():
			var node: Node = targets[track]
			var diff := gap(kinds[track], node, indices[track], anim, track, at)
			if not is_finite(diff) or diff > POSE_TOLERANCE:
				player.stop()
				return "动作「%s」在第 %d 段定位后骨骼与动画取值不符" % [clip, segment + 1]
			moved = moved or rest_gap(kinds[track], node, indices[track]) > REST_TOLERANCE
	player.stop()
	if not moved:
		return "动作「%s」播放后骨架没有离开静止姿态" % clip
	return ""


## 校验一条约 3 秒的附加短动作：时长、骨骼轨道、数据、播放取值和至少两帧姿态变化。
func check_short(player: AnimationPlayer, clip: String, anim: Animation) -> String:
	if anim.get_track_count() == 0:
		return "短动作「%s」没有轨道" % clip
	if not is_finite(anim.length) or absf(anim.length - SEGMENT) > SHORT_LENGTH_TOLERANCE:
		return "短动作「%s」时长 %.3f 秒，不是约 %d 秒" % [clip, anim.length, roundi(SEGMENT)]
	var base := player.get_node_or_null(player.root_node)
	if base == null:
		return "短动作「%s」找不到根节点" % clip
	var kinds: Array[int] = []
	var targets: Array[Node] = []
	var indices: Array[int] = []
	var bone_tracks := 0
	for track in anim.get_track_count():
		var path: NodePath = anim.track_get_path(track)
		var node: Node = base.get_node_or_null(path)
		var kind: int = anim.track_get_type(track)
		var index := -1
		match kind:
			Animation.TYPE_POSITION_3D, Animation.TYPE_ROTATION_3D, Animation.TYPE_SCALE_3D:
				if node is Skeleton3D:
					index = (node as Skeleton3D).find_bone(path.get_subname(0))
					if index >= 0:
						bone_tracks += 1
				if index < 0:
					return "短动作「%s」的轨道未绑定骨骼：%s" % [clip, path]
			Animation.TYPE_BLEND_SHAPE:
				if node is MeshInstance3D:
					index = (node as MeshInstance3D).find_blend_shape_by_name(path.get_subname(0))
				if index < 0:
					return "短动作「%s」的轨道未绑定形态键：%s" % [clip, path]
			_:
				if node == null:
					return "短动作「%s」的轨道未绑定节点：%s" % [clip, path]
		if not track_valid(anim, track, kind):
			return "短动作「%s」的轨道数据无效：%s" % [clip, path]
		kinds.append(kind)
		targets.append(node)
		indices.append(index)
	if bone_tracks == 0:
		return "短动作「%s」没有骨骼轨道" % clip
	var base_pos: Array[Vector3] = []
	var base_rot: Array[Quaternion] = []
	var base_shape: Array[float] = []
	var slots: Array[int] = []
	for track in anim.get_track_count():
		match kinds[track]:
			Animation.TYPE_POSITION_3D:
				slots.append(base_pos.size())
				base_pos.append(Vector3.ZERO)
			Animation.TYPE_ROTATION_3D:
				slots.append(base_rot.size())
				base_rot.append(Quaternion.IDENTITY)
			Animation.TYPE_BLEND_SHAPE:
				slots.append(base_shape.size())
				base_shape.append(0.0)
			_:
				slots.append(-1)
	var probes: Array[float] = [0.0, 0.25, 0.5, 0.75, 1.0, 1.5, 2.0, 2.25, 2.5, 3.0]
	player.play(clip)
	var frames := 0
	var moved := false
	for at in probes:
		if at > anim.length + 1e-6:
			continue
		player.seek(at, true)
		var position := player.current_animation_position
		if not is_finite(position) or absf(position - at) > POSE_TOLERANCE:
			player.stop()
			return "短动作「%s」无法定位到 %.3f 秒" % [clip, at]
		for track in anim.get_track_count():
			var kind: int = kinds[track]
			var node: Node = targets[track]
			var index: int = indices[track]
			var diff := gap(kind, node, index, anim, track, at)
			if not is_finite(diff) or diff > POSE_TOLERANCE:
				player.stop()
				return "短动作「%s」在 %.3f 秒处骨骼与动画取值不符" % [clip, at]
			var slot: int = slots[track]
			match kind:
				Animation.TYPE_POSITION_3D:
					var current_pos: Vector3 = (node as Skeleton3D).get_bone_pose_position(index)
					if not finite_vec3(current_pos):
						player.stop()
						return "短动作「%s」在 %.3f 秒处出现无效姿态" % [clip, at]
					if frames == 0:
						base_pos[slot] = current_pos
					elif current_pos.distance_to(base_pos[slot]) > REST_TOLERANCE:
						moved = true
				Animation.TYPE_ROTATION_3D:
					var current_rot: Quaternion = (node as Skeleton3D).get_bone_pose_rotation(index)
					if not finite_quat(current_rot) or current_rot.length_squared() <= 0.0:
						player.stop()
						return "短动作「%s」在 %.3f 秒处出现无效姿态" % [clip, at]
					current_rot = current_rot.normalized()
					if frames == 0:
						base_rot[slot] = current_rot
					elif quat_angle(current_rot, base_rot[slot]) > REST_TOLERANCE:
						moved = true
				Animation.TYPE_BLEND_SHAPE:
					var current_shape: float = (node as MeshInstance3D).get_blend_shape_value(index)
					if not is_finite(current_shape):
						player.stop()
						return "短动作「%s」在 %.3f 秒处出现无效形态键" % [clip, at]
					if frames == 0:
						base_shape[slot] = current_shape
					elif absf(current_shape - base_shape[slot]) > REST_TOLERANCE:
						moved = true
		frames += 1
	player.stop()
	if frames < 2:
		return "短动作「%s」采样帧不足，无法比较不同帧姿态" % clip
	if not moved:
		return "短动作「%s」任意两帧姿态都相同" % clip
	return ""


## 轨道关键帧数量与取值是否有效。
func track_valid(anim: Animation, track: int, kind: int) -> bool:
	var keys := anim.track_get_key_count(track)
	if keys <= 0:
		return false
	for key in keys:
		var value: Variant = anim.track_get_key_value(track, key)
		match kind:
			Animation.TYPE_POSITION_3D, Animation.TYPE_SCALE_3D:
				if typeof(value) != TYPE_VECTOR3:
					return false
				var vector: Vector3 = value
				if not finite_vec3(vector):
					return false
			Animation.TYPE_ROTATION_3D:
				if typeof(value) != TYPE_QUATERNION:
					return false
				var rotation: Quaternion = value
				if not finite_quat(rotation) or rotation.length_squared() <= 0.0:
					return false
			Animation.TYPE_BLEND_SHAPE:
				if typeof(value) != TYPE_FLOAT:
					return false
				var amount: float = value
				if not is_finite(amount):
					return false
	return true


func finite_vec3(v: Vector3) -> bool:
	return is_finite(v.x) and is_finite(v.y) and is_finite(v.z)


func finite_quat(q: Quaternion) -> bool:
	return is_finite(q.x) and is_finite(q.y) and is_finite(q.z) and is_finite(q.w)


## 稳定的四元数夹角：归一并对齐符号后取差值范数，避免 acos 在接近 1 时的精度塌陷。
func quat_angle(a: Quaternion, b: Quaternion) -> float:
	if not finite_quat(a) or not finite_quat(b):
		return INF
	if a.length_squared() <= 0.0 or b.length_squared() <= 0.0:
		return INF
	var qa := a.normalized()
	var qb := b.normalized()
	var s := 1.0 if qa.dot(qb) >= 0.0 else -1.0
	var diff := (qa - qb * s).length()
	return 2.0 * asin(minf(1.0, diff * 0.5))


## 当前姿态与动画在 at 时刻取值的差。
func gap(kind: int, node: Node, index: int, anim: Animation, track: int, at: float) -> float:
	match kind:
		Animation.TYPE_POSITION_3D:
			var pose_pos: Vector3 = (node as Skeleton3D).get_bone_pose_position(index)
			var target_pos: Vector3 = anim.position_track_interpolate(track, at)
			if not finite_vec3(pose_pos) or not finite_vec3(target_pos):
				return INF
			return pose_pos.distance_to(target_pos)
		Animation.TYPE_ROTATION_3D:
			return quat_angle((node as Skeleton3D).get_bone_pose_rotation(index),
				anim.rotation_track_interpolate(track, at))
		Animation.TYPE_SCALE_3D:
			var pose_scale: Vector3 = (node as Skeleton3D).get_bone_pose_scale(index)
			var target_scale: Vector3 = anim.scale_track_interpolate(track, at)
			if not finite_vec3(pose_scale) or not finite_vec3(target_scale):
				return INF
			return pose_scale.distance_to(target_scale)
		Animation.TYPE_BLEND_SHAPE:
			var shape_value: float = (node as MeshInstance3D).get_blend_shape_value(index)
			var target_shape: float = anim.blend_shape_track_interpolate(track, at)
			if not is_finite(shape_value) or not is_finite(target_shape):
				return INF
			return absf(shape_value - target_shape)
	return 0.0


## 当前姿态离开静止姿态的程度，缩放轨道不计。
func rest_gap(kind: int, node: Node, index: int) -> float:
	var skeleton := node as Skeleton3D
	match kind:
		Animation.TYPE_POSITION_3D:
			return (skeleton.get_bone_pose_position(index) - skeleton.get_bone_rest(index).origin).length()
		Animation.TYPE_ROTATION_3D:
			return quat_angle(skeleton.get_bone_pose_rotation(index),
				skeleton.get_bone_rest(index).basis.get_rotation_quaternion())
		Animation.TYPE_BLEND_SHAPE:
			return absf((node as MeshInstance3D).get_blend_shape_value(index))
	return 0.0
