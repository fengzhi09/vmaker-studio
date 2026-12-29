extends RefCounted

const Town = preload("res://town.gd")
const Take = preload("res://take.gd")
const SCENES := {
	"dock": Town, "river": Town, "lake": Town,
	"city": preload("res://city.gd"),
	"valley": preload("res://valley.gd")
}

var model := ""
var accent := Color.TRANSPARENT

func read() -> bool:
	if not FileAccess.file_exists("res://look.json"):
		return true
	var look: Variant = JSON.parse_string(FileAccess.get_file_as_string("res://look.json"))
	if not look is Dictionary:
		return false
	if not look.has("sceneAsset"):
		return true
	var asset: Variant = look.sceneAsset
	if not asset is Dictionary or asset.get("kind") != "scene" or not SCENES.has(asset.get("model")):
		return false
	var color: Variant = asset.get("color")
	if not color is String or color.length() != 7 or not color.begins_with("#") or not Color.html_is_valid(color):
		return false
	model = asset.model
	accent = Color(color)
	return true

func create_town(paint: Material, take: Take) -> Town:
	if not model:
		return Town.new(paint)
	var scene: Town = SCENES[model].new(paint)
	scene.accent = accent
	if SCENES[model] == Town:
		for frame in take.frames:
			frame.location = model
	return scene
