extends "res://beach/scene.gd"

const Parts = preload("res://beach/parts.gd")
const FULL_SIZE := Vector2i(1280, 720)

var parts: Parts
var materials := {}
var visibility := {}
var overlay := TextureRect.new()
var texture: ImageTexture
var msaa: int

func reset_stage():
	if not parts:
		return
	for part in parts.parts.slice(parts.fixed_count):
		for obj in part.objects:
			obj.free()
	for mesh in materials:
		mesh.material_override = materials[mesh]
	for obj in visibility:
		obj.visible = visibility[obj]
	camera.environment = null
	camera.attributes = focus
	mirror.get_parent().render_target_update_mode = SubViewport.UPDATE_ALWAYS
	sun.shadow_enabled = true
	get_viewport().msaa_3d = msaa
	get_window().size = FULL_SIZE

func configure(job: Dictionary, mask: bool) -> bool:
	reset_stage()
	var wide := int(job.source.first) > STARTS[7]
	paint(768 if wide else 240)
	parts = Parts.new(self, wide)
	if not parts.configure(self, job):
		return false
	if mask:
		parts.prepare_mask(self)
	return true

func update_overlay(size: int) -> bool:
	overlay.visible = size > 0
	if not overlay.visible:
		return true
	var bytes := OS.read_buffer_from_stdin(size)
	var image := Image.new()
	if bytes.size() != size or image.load_png_from_buffer(bytes) != OK or image.get_size() != FULL_SIZE:
		return false
	if not texture:
		texture = ImageTexture.create_from_image(image)
		overlay.texture = texture
	else:
		texture.update(image)
	return true

func render(request: Dictionary) -> PackedByteArray:
	var mask: bool = request.pass == "mask"
	if request.has("job") and not configure(request.job, mask):
		return PackedByteArray()
	if not parts or not update_overlay(int(request.overlay)):
		return PackedByteArray()
	paint(int(request.frame) - 1)
	parts.apply_edits()
	if request.has("job"):
		await RenderingServer.frame_post_draw
	await RenderingServer.frame_post_draw
	var image := get_viewport().get_texture().get_image()
	parts.restore()
	if mask and image.get_size() == Vector2i(320, 180):
		Parts.decode(image)
		return image.save_png_to_buffer()
	if mask or image.get_size() != FULL_SIZE:
		return PackedByteArray()
	return image.save_jpg_to_buffer(0.83 if request.pass == "preview" else 0.96)

func _ready():
	build()
	msaa = get_viewport().msaa_3d
	for mesh in find_children("*", "MeshInstance3D", true, false):
		materials[mesh] = mesh.material_override
	for obj in find_children("*", "Node3D", true, false):
		visibility[obj] = obj.visible
	var blend := CanvasItemMaterial.new()
	blend.blend_mode = CanvasItemMaterial.BLEND_MODE_PREMULT_ALPHA
	overlay.material = blend
	overlay.size = FULL_SIZE
	add_child(overlay)
	# 管道空闲时阻塞等待。父进程退出时读到 EOF，连同虚拟显示一起释放。
	while true:
		var header := OS.read_buffer_from_stdin(4)
		if header.size() != 4:
			get_tree().quit()
			return
		var size := header.decode_u32(0)
		if size < 1 or size > 262144:
			break
		var bytes := OS.read_buffer_from_stdin(size)
		if bytes.size() != size:
			break
		var request: Dictionary = JSON.parse_string(bytes.get_string_from_utf8())
		var frame := await render(request)
		if frame.is_empty():
			break
		print("VFRAME ", Marshalls.raw_to_base64(frame))
	push_error("无法绘制落日海滩，请检查帧号、模型和包装图层。")
	get_tree().quit(1)
