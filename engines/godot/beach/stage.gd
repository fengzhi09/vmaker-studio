extends "res://beach/scene.gd"

const Parts = preload("res://beach/parts.gd")

func capture(parts: Parts, out: String, first: int, count: int, mask: bool) -> bool:
	if DirAccess.make_dir_recursive_absolute(out) != OK:
		return false
	if mask:
		parts.prepare_mask(self)
	for frame in range(first, first + count):
		paint(frame-1)
		parts.apply_edits()
		if frame == first:
			await RenderingServer.frame_post_draw
		await RenderingServer.frame_post_draw
		var image := get_viewport().get_texture().get_image()
		if mask:
			Parts.decode(image)
		if image.save_png(out.path_join("%04d.png" % frame)) != OK:
			return false
		parts.restore()
	return true

func _ready():
	var file := OS.get_cmdline_user_args()[0]
	var job: Dictionary = JSON.parse_string(FileAccess.get_file_as_string(file))
	var first := int(job.source.first)
	var count := int(job.frames)
	var wide := first > STARTS[7]
	build()
	paint(768 if wide else 240)
	var parts := Parts.new(self, wide)
	if not parts.configure(self, job):
		push_error("镜头部件与落日海滩源工程不符。")
		get_tree().quit(1)
		return
	var work := file.get_base_dir()
	if not await capture(parts,work.path_join("image"),first,count,false):
		get_tree().quit(1)
		return
	var success := await capture(parts,work.path_join("mask"),first,count,true)
	get_tree().quit(0 if success else 1)
