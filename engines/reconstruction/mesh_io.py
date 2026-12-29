"""Self-contained GLB generation, validation and transform helpers."""
from __future__ import annotations

import copy
import json
import os
import tempfile
import zlib
from typing import Dict, List, Tuple

import numpy as np

from recon_common import (
    MAX_EXTERNAL_TRIANGLES, MAX_EXTERNAL_VERTICES, MAX_GLB_ALLOCATION, MAX_GLB_IMAGES,
    MAX_GLB_JSON_BYTES, MAX_GLB_TRIANGLES, MAX_MODEL_BYTES, MAX_TEXTURE_PIXELS,
    MAX_TEXTURE_SIDE, ReconError,
)
from texture_projection import build_atlas_png, project_triangle_uvs

_COMPONENT_BYTES = {5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4}
_TYPE_CHANNELS = {
    "SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4,
    "MAT2": 4, "MAT3": 9, "MAT4": 16,
}
_UNSUPPORTED = {
    "EXT_meshopt_compression", "KHR_meshopt_compression", "KHR_draco_mesh_compression",
    "KHR_texture_basisu", "EXT_mesh_gpu_instancing",
}
_FORBIDDEN_KEYS = {"uri", "__proto__", "constructor", "prototype"}
_IMAGE_MIMES = {"image/png", "image/jpeg", "image/webp"}


def atomic_write_bytes(path: str, data: bytes) -> None:
    parent = os.path.dirname(os.path.abspath(path)) or "."
    if not os.path.isdir(parent):
        raise ReconError("输出目录不存在。")
    fd, tmp = tempfile.mkstemp(prefix=".recon-", suffix=".tmp", dir=parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise ReconError("模型结果写入失败。") from None


def _pad4(data: bytes, fill: bytes = b"\x00") -> bytes:
    rem = len(data) % 4
    return data if rem == 0 else data + fill * (4 - rem)


def pack_glb(doc: dict, bin_chunk: bytes, update_byte_length: bool = False) -> bytes:
    bin_data = _pad4(bin_chunk, b"\x00")
    if update_byte_length:
        doc["buffers"][0]["byteLength"] = len(bin_data)
    payload = json.dumps(doc, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    if len(payload) > MAX_GLB_JSON_BYTES:
        raise ReconError("GLB JSON 块过大。")
    payload = _pad4(payload, b" ")
    total = 12 + 8 + len(payload) + 8 + len(bin_data)
    if total > MAX_MODEL_BYTES:
        raise ReconError("GLB 文件超过大小上限。")
    out = bytearray()
    out += b"glTF" + (2).to_bytes(4, "little") + total.to_bytes(4, "little")
    out += len(payload).to_bytes(4, "little") + b"JSON" + payload
    out += len(bin_data).to_bytes(4, "little") + b"BIN\x00" + bin_data
    return bytes(out)


def _check_json_tree(value, depth: int = 0) -> None:
    if depth > 128:
        raise ReconError("GLB JSON 嵌套过深。")
    if isinstance(value, dict):
        for key, item in value.items():
            if key in _FORBIDDEN_KEYS:
                raise ReconError("GLB 包含禁止的外部链接或保留字段。")
            if key in _UNSUPPORTED:
                raise ReconError("GLB 使用了不受支持的压缩或扩展。")
            _check_json_tree(item, depth + 1)
    elif isinstance(value, list):
        for item in value:
            _check_json_tree(item, depth + 1)
    elif isinstance(value, str):
        if value in _UNSUPPORTED:
            raise ReconError("GLB 使用了不受支持的压缩或扩展。")


def _sniff_image_mime(data: bytes) -> str:
    if len(data) >= 8 and data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if len(data) >= 3 and data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return ""


def _image_size(data: bytes, mime: str) -> Tuple[int, int]:
    if mime == "image/png":
        if len(data) < 24 or data[12:16] != b"IHDR":
            raise ReconError("GLB 内嵌 PNG 纹理无效。")
        return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    if mime == "image/webp":
        if len(data) < 30:
            raise ReconError("GLB 内嵌 WebP 纹理无效。")
        chunk = data[12:16]
        if chunk == b"VP8X":
            return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
        if chunk == b"VP8 ":
            return int.from_bytes(data[26:28], "little") & 0x3FFF, int.from_bytes(data[28:30], "little") & 0x3FFF
        if chunk == b"VP8L":
            bits = int.from_bytes(data[21:25], "little")
            return 1 + (bits & 0x3FFF), 1 + ((bits >> 14) & 0x3FFF)
        raise ReconError("GLB 内嵌 WebP 纹理格式无效。")
    at = 2
    while at + 1 < len(data) and data[at] == 0xFF:
        while at < len(data) and data[at] == 0xFF:
            at += 1
        if at >= len(data):
            break
        marker = data[at]
        at += 1
        if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7 or marker == 0x01:
            continue
        if at + 2 > len(data):
            break
        span = int.from_bytes(data[at:at + 2], "big")
        if span < 2 or at + span > len(data):
            break
        if 0xC0 <= marker <= 0xC3 and span >= 8:
            height = int.from_bytes(data[at + 3:at + 5], "big")
            width = int.from_bytes(data[at + 5:at + 7], "big")
            return width, height
        at += span
    raise ReconError("无法读取 GLB 内嵌 JPEG 纹理尺寸。")


def _is_index(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def check_glb_compatible(data: bytes) -> Tuple[dict, bytes]:
    """Mirror apps/server/src/model-glb.ts constraints without Node."""
    if len(data) < 28 or len(data) > MAX_MODEL_BYTES or len(data) % 4 != 0:
        raise ReconError("GLB 文件结构无效。")
    if data[:4] != b"glTF" or int.from_bytes(data[4:8], "little") != 2:
        raise ReconError("仅支持 GLB 2.0 模型。")
    if int.from_bytes(data[8:12], "little") != len(data):
        raise ReconError("GLB 文件长度不一致。")
    json_len = int.from_bytes(data[12:16], "little")
    end = 20 + json_len
    if json_len % 4 != 0 or json_len > MAX_GLB_JSON_BYTES or end + 8 > len(data):
        raise ReconError("GLB JSON 块无效。")
    if data[16:20] != b"JSON" or data[end + 4:end + 8] != b"BIN\x00":
        raise ReconError("GLB 块类型无效。")
    bin_chunk = data[end + 8:]
    if int.from_bytes(data[end:end + 4], "little") != len(bin_chunk):
        raise ReconError("GLB 二进制块长度不一致。")
    try:
        doc = json.loads(data[20:end].decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ReconError("GLB JSON 无法解析。") from None
    if not isinstance(doc, dict):
        raise ReconError("GLB JSON 结构无效。")
    _check_json_tree(doc)
    asset = doc.get("asset")
    if not isinstance(asset, dict) or asset.get("version") != "2.0":
        raise ReconError("GLB 缺少 glTF 2.0 版本声明。")
    buffers = doc.get("buffers")
    if not isinstance(buffers, list) or len(buffers) != 1 or not isinstance(buffers[0], dict):
        raise ReconError("GLB 必须且只能包含一个内嵌缓冲区。")
    buffer_len = buffers[0].get("byteLength")
    if not _is_index(buffer_len) or buffer_len <= 0:
        raise ReconError("GLB 缓冲区长度无效。")
    pad = len(bin_chunk) - buffer_len
    if pad < 0 or pad > 3:
        raise ReconError("GLB 缓冲区填充无效。")

    views = doc.get("bufferViews")
    accessors = doc.get("accessors")
    meshes = doc.get("meshes")
    scenes = doc.get("scenes")
    nodes = doc.get("nodes")
    if not isinstance(views, list) or len(views) > 8192:
        raise ReconError("GLB bufferViews 无效。")
    for view in views:
        if not isinstance(view, dict) or view.get("buffer") != 0:
            raise ReconError("GLB bufferView 无效。")
        off = view.get("byteOffset", 0)
        length = view.get("byteLength")
        stride = view.get("byteStride")
        if not _is_index(off) or not _is_index(length) or length <= 0 or off + length > buffer_len:
            raise ReconError("GLB bufferView 越界。")
        if stride is not None and (not isinstance(stride, int) or isinstance(stride, bool) or stride < 4 or stride > 252):
            raise ReconError("GLB bufferView 步长无效。")

    if not isinstance(accessors, list) or len(accessors) > 8192:
        raise ReconError("GLB accessors 无效。")
    allocation = 0
    for acc in accessors:
        if not isinstance(acc, dict):
            raise ReconError("GLB accessor 无效。")
        comp = acc.get("componentType")
        typ = acc.get("type")
        count = acc.get("count")
        width = _COMPONENT_BYTES.get(comp)
        channels = _TYPE_CHANNELS.get(typ)
        if width is None or channels is None or not _is_index(count) or count <= 0:
            raise ReconError("GLB accessor 参数无效。")
        row = channels * width
        bv = acc.get("bufferView")
        if bv is not None:
            if not _is_index(bv) or bv >= len(views):
                raise ReconError("GLB accessor bufferView 越界。")
            view = views[bv]
            off = acc.get("byteOffset", 0)
            stride = view.get("byteStride", row)
            if not _is_index(off) or stride < row:
                raise ReconError("GLB accessor 步长无效。")
            if off + stride * (count - 1) + row > view["byteLength"]:
                raise ReconError("GLB accessor 越界。")
        sparse = acc.get("sparse")
        if sparse:
            try:
                scount = int(sparse["count"])
                indices = sparse["indices"]
                values = sparse["values"]
                icomp = indices["componentType"]
                ibv = views[int(indices["bufferView"])]
                vbv = views[int(values["bufferView"])]
                if scount > count or icomp not in (5121, 5123, 5125):
                    raise ValueError
                if int(indices.get("byteOffset", 0)) + scount * _COMPONENT_BYTES[icomp] > ibv["byteLength"]:
                    raise ValueError
                if int(values.get("byteOffset", 0)) + scount * row > vbv["byteLength"]:
                    raise ValueError
            except (KeyError, TypeError, ValueError, IndexError):
                raise ReconError("GLB accessor 稀疏数据无效。") from None
        allocation += count * row
    if allocation > MAX_GLB_ALLOCATION:
        raise ReconError("模型顶点数据超过服务端校验上限。")

    if not isinstance(meshes, list) or not (1 <= len(meshes) <= 4096):
        raise ReconError("GLB meshes 无效。")
    sizes: List[int] = []
    for mesh in meshes:
        if not isinstance(mesh, dict):
            raise ReconError("GLB mesh 无效。")
        prims = mesh.get("primitives")
        if not isinstance(prims, list) or not (1 <= len(prims) <= 512):
            raise ReconError("GLB 图元无效。")
        size = 0
        for prim in prims:
            if not isinstance(prim, dict):
                raise ReconError("GLB 图元无效。")
            attrs = prim.get("attributes")
            if not isinstance(attrs, dict) or not _is_index(attrs.get("POSITION")) or attrs["POSITION"] >= len(accessors):
                raise ReconError("GLB 图元缺少有效 POSITION。")
            pos = accessors[attrs["POSITION"]]
            if pos.get("type") != "VEC3" or not isinstance(pos.get("count"), int) or pos["count"] <= 0:
                raise ReconError("GLB POSITION 无效。")
            idx = prim.get("indices")
            if idx is None:
                size += pos["count"]
            else:
                if not _is_index(idx) or idx >= len(accessors):
                    raise ReconError("GLB 图元索引无效。")
                iacc = accessors[idx]
                if iacc.get("type") != "SCALAR" or iacc.get("componentType") not in (5121, 5123, 5125):
                    raise ReconError("GLB 图元索引类型无效。")
                size += iacc["count"]
        sizes.append(size)

    if not isinstance(scenes, list) or not (1 <= len(scenes) <= 64):
        raise ReconError("GLB scenes 无效。")
    if not isinstance(nodes, list) or not (1 <= len(nodes) <= 4096):
        raise ReconError("GLB nodes 无效。")
    scene_idx = doc.get("scene", 0)
    if not _is_index(scene_idx) or scene_idx >= len(scenes):
        raise ReconError("GLB 默认场景无效。")
    for node in nodes:
        if not isinstance(node, dict):
            raise ReconError("GLB node 无效。")
        if node.get("mesh") is not None:
            if not _is_index(node["mesh"]) or node["mesh"] >= len(meshes):
                raise ReconError("GLB node mesh 越界。")
        kids = node.get("children")
        if kids is not None:
            if not isinstance(kids, list) or len(kids) > 4096 or not all(_is_index(k) and k < len(nodes) for k in kids):
                raise ReconError("GLB node children 无效。")

    def visit(idx: int, depth: int, seen: set, scene_obj: dict) -> int:
        if depth > 64 or idx in seen or idx >= len(nodes):
            raise ReconError("GLB 节点层级无效或存在循环。")
        seen.add(idx)
        node = nodes[idx]
        total = 0
        if node.get("mesh") is not None:
            total += sizes[node["mesh"]]
        for child in node.get("children", []) or []:
            total += visit(child, depth + 1, seen, scene_obj)
        return total

    scene_total = 0
    for si, scene in enumerate(scenes):
        if not isinstance(scene, dict) or not isinstance(scene.get("nodes"), list):
            raise ReconError("GLB scene 节点列表无效。")
        seen: set = set()
        total = 0
        for root in scene["nodes"]:
            if not _is_index(root):
                raise ReconError("GLB scene 根节点无效。")
            total += visit(root, 1, seen, scene)
            if total > MAX_GLB_TRIANGLES:
                raise ReconError("模型过于复杂，超过服务端图元上限。")
        if si == scene_idx:
            if total <= 0:
                raise ReconError("GLB 默认场景没有可见网格。")
            scene_total = total
    if scene_total > MAX_GLB_TRIANGLES:
        raise ReconError("模型过于复杂，超过服务端图元上限。")

    images = doc.get("images", [])
    if not isinstance(images, list) or len(images) > MAX_GLB_IMAGES:
        raise ReconError("GLB images 无效。")
    total_image_bytes = 0
    total_pixels = 0
    for image in images:
        if not isinstance(image, dict):
            raise ReconError("GLB image 无效。")
        bv = image.get("bufferView")
        mime = image.get("mimeType")
        if not _is_index(bv) or bv >= len(views) or mime not in _IMAGE_MIMES:
            raise ReconError("GLB 纹理必须内嵌且格式受支持。")
        view = views[bv]
        raw = bin_chunk[view.get("byteOffset", 0): view.get("byteOffset", 0) + view["byteLength"]]
        if _sniff_image_mime(raw) != mime:
            raise ReconError("GLB 内嵌纹理类型不匹配。")
        w, h = _image_size(raw, mime)
        if not (1 <= w <= MAX_TEXTURE_SIDE and 1 <= h <= MAX_TEXTURE_SIDE):
            raise ReconError("模型纹理单边尺寸超出 8192 像素限制。")
        total_pixels += w * h
        if total_pixels > MAX_TEXTURE_PIXELS:
            raise ReconError("模型纹理总像素超出限制。")
        total_image_bytes += len(raw)
    if total_image_bytes > MAX_MODEL_BYTES:
        raise ReconError("模型纹理总字节超出限制。")
    return doc, bin_chunk


def parse_glb(data: bytes) -> Tuple[dict, bytes]:
    return check_glb_compatible(data)


def _vertex_normals(verts: np.ndarray, faces: np.ndarray) -> np.ndarray:
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    normals = np.zeros_like(verts, dtype=np.float64)
    for corner in range(3):
        np.add.at(normals, faces[:, corner], fn)
    lengths = np.linalg.norm(normals, axis=1, keepdims=True)
    zero = lengths[:, 0] < 1e-12
    normals = np.divide(normals, np.maximum(lengths, 1e-12))
    normals[zero] = (0.0, 1.0, 0.0)
    return normals.astype(np.float32)


def _atlas_png(views, panel_size: int) -> bytes:
    return build_atlas_png(views, panel_size)


def build_textured_glb(verts: np.ndarray, faces: np.ndarray, views, panel_size: int, height_m: float = 1.0) -> bytes:
    """Build a self-contained PBR GLB with three-view projected base-color atlas."""
    if height_m <= 0:
        raise ReconError("目标高度必须为正数。")
    verts = np.asarray(verts, dtype=np.float64)
    faces = np.asarray(faces, dtype=np.int64)
    if len(faces) == 0 or len(verts) == 0:
        raise ReconError("网格为空，无法导出。")
    if len(faces) > 1_000_000:
        raise ReconError("导出网格面数超过本机上限，请降低细节档位。")
    v0, v1, v2 = verts[faces[:, 0]], verts[faces[:, 1]], verts[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    lens = np.linalg.norm(fn, axis=1)
    keep = lens > 1e-12
    faces = faces[keep]
    fn = fn[keep] / lens[keep, None]
    if len(faces) == 0:
        raise ReconError("网格退化，无法导出。")
    verts = np.asarray(verts, dtype=np.float64)
    normals = _vertex_normals(verts, faces)

    uv_faces = project_triangle_uvs(verts, faces, fn, views, panel_size, height_m)
    tri_xyz = verts[faces]
    pos = tri_xyz.reshape(-1, 3).astype(np.float32)
    nrm = normals[faces].reshape(-1, 3).astype(np.float32)
    uv = uv_faces.reshape(-1, 2).astype(np.float32)
    if not (np.isfinite(pos).all() and np.isfinite(nrm).all() and np.isfinite(uv).all()):
        raise ReconError("网格包含非有限坐标。")

    png = _atlas_png(views, panel_size)
    chunks: List[bytes] = []
    views_json: List[dict] = []
    offset = 0
    for arr in (pos, nrm, uv):
        raw = arr.tobytes()
        chunks.append(raw)
        views_json.append({"buffer": 0, "byteOffset": offset, "byteLength": len(raw)})
        offset += len(raw)
    chunks.append(png)
    views_json.append({"buffer": 0, "byteOffset": offset, "byteLength": len(png)})
    offset += len(png)
    bin_payload = b"".join(chunks)
    doc = {
        "asset": {"version": "2.0", "generator": "vmaker-reconstruction"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"name": "prop", "mesh": 0}],
        "meshes": [{
            "name": "prop",
            "primitives": [{
                "attributes": {"POSITION": 0, "NORMAL": 1, "TEXCOORD_0": 2},
                "material": 0,
            }],
        }],
        "materials": [{
            "name": "prop",
            "pbrMetallicRoughness": {
                "baseColorTexture": {"index": 0},
                "metallicFactor": 0.0,
                "roughnessFactor": 0.85,
            },
            "doubleSided": False,
        }],
        "textures": [{"source": 0, "sampler": 0}],
        "samplers": [{"magFilter": 9729, "minFilter": 9987, "wrapS": 33071, "wrapT": 33071}],
        "images": [{"bufferView": 3, "mimeType": "image/png"}],
        "buffers": [{"byteLength": len(bin_payload)}],
        "bufferViews": views_json,
        "accessors": [
            {
                "bufferView": 0, "componentType": 5126, "count": len(pos), "type": "VEC3",
                "min": pos.min(axis=0).tolist(), "max": pos.max(axis=0).tolist(),
            },
            {"bufferView": 1, "componentType": 5126, "count": len(nrm), "type": "VEC3"},
            {"bufferView": 2, "componentType": 5126, "count": len(uv), "type": "VEC2"},
        ],
    }
    packed = pack_glb(doc, bin_payload, update_byte_length=True)
    check_glb_compatible(packed)
    return packed


def _local_matrix(node: dict) -> np.ndarray:
    if "matrix" in node:
        mat = node["matrix"]
        if not isinstance(mat, list) or len(mat) != 16:
            raise ReconError("GLB 节点矩阵无效。")
        return np.asarray(mat, dtype=np.float64).reshape((4, 4), order="F")
    mat = np.eye(4, dtype=np.float64)
    basis = np.eye(3, dtype=np.float64)
    if "rotation" in node:
        q = node["rotation"]
        if not isinstance(q, list) or len(q) != 4:
            raise ReconError("GLB 节点旋转无效。")
        x, y, z, w = [float(val) for val in q]
        norm = (x * x + y * y + z * z + w * w) ** 0.5
        if norm > 0:
            x, y, z, w = x / norm, y / norm, z / norm, w / norm
        basis = np.array([
            [1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
            [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
            [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)],
        ], dtype=np.float64)
    if "scale" in node:
        scale = node["scale"]
        if not isinstance(scale, list) or len(scale) != 3:
            raise ReconError("GLB 节点缩放无效。")
        basis = basis @ np.diag([float(val) for val in scale])
    mat[:3, :3] = basis
    if "translation" in node:
        trans = node["translation"]
        if not isinstance(trans, list) or len(trans) != 3:
            raise ReconError("GLB 节点平移无效。")
        mat[:3, 3] = [float(val) for val in trans]
    return mat


def _read_accessor(doc: dict, bin_chunk: bytes, index: int, expect_type: str, allowed_components) -> np.ndarray:
    accessors = doc["accessors"]
    if index < 0 or index >= len(accessors):
        raise ReconError("GLB accessor 索引无效。")
    acc = accessors[index]
    if acc.get("type") != expect_type or acc.get("componentType") not in allowed_components:
        raise ReconError("GLB accessor 类型不受支持。")
    if acc.get("sparse"):
        raise ReconError("不支持稀疏访问器的模型。")
    bv = acc.get("bufferView")
    if bv is None or not _is_index(bv) or bv >= len(doc["bufferViews"]):
        raise ReconError("GLB accessor 缺少缓冲区。")
    view = doc["bufferViews"][bv]
    comp = acc["componentType"]
    dtype = {5121: "<u1", 5123: "<u2", 5125: "<u4", 5126: "<f4"}[comp]
    width = _COMPONENT_BYTES[comp]
    channels = _TYPE_CHANNELS[expect_type]
    row = channels * width
    stride = view.get("byteStride") or row
    count = acc["count"]
    offset = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    if offset < 0 or offset + stride * (count - 1) + row > len(bin_chunk):
        raise ReconError("GLB accessor 数据越界。")
    arr = np.ndarray(shape=(count, channels), dtype=dtype, buffer=bin_chunk,
                     offset=offset, strides=(stride, width)).copy()
    if channels == 1:
        arr = arr[:, 0]
    return arr


def extract_world_mesh(data: bytes, *, primitive_sink=None) -> Tuple[dict, bytes, np.ndarray, np.ndarray]:
    """Return (doc, bin, world_vertices float64, triangle_faces int64).

    Optional primitive_sink receives one trace per non-empty primitive:
    (node_name, world, vertex_start, vertex_count, face_start, face_count, lineage),
    where lineage is a tuple of (node_index, node_name, world) from root to node.
    """
    doc, bin_chunk = parse_glb(data)
    nodes = doc["nodes"]
    meshes = doc["meshes"]
    scene_idx = doc.get("scene", 0)
    roots = doc["scenes"][scene_idx]["nodes"]
    verts_parts: List[np.ndarray] = []
    faces_parts: List[np.ndarray] = []
    vert_offset = 0
    tri_count = 0

    def read_primitive(prim: dict, world: np.ndarray, node_name: str, lineage) -> None:
        nonlocal vert_offset, tri_count
        mode = prim.get("mode", 4)
        if mode != 4:
            raise ReconError("仅支持三角网格模型。")
        pos_idx = prim["attributes"]["POSITION"]
        pos = _read_accessor(doc, bin_chunk, pos_idx, "VEC3", {5126}).astype(np.float64)
        if len(pos) == 0:
            return
        world_pos = pos @ world[:3, :3].T + world[:3, 3]
        idx_idx = prim.get("indices")
        if idx_idx is None:
            if len(pos) % 3 != 0:
                raise ReconError("非索引网格顶点数不是 3 的倍数。")
            indices = np.arange(len(pos), dtype=np.int64)
        else:
            indices = _read_accessor(doc, bin_chunk, idx_idx, "SCALAR", {5121, 5123, 5125}).astype(np.int64)
            if len(indices) % 3 != 0:
                raise ReconError("索引数量不是 3 的倍数。")
            if len(indices) and (indices.max() >= len(pos) or indices.min() < 0):
                raise ReconError("网格索引越界。")
        tris = len(indices) // 3
        if tri_count + tris > MAX_EXTERNAL_TRIANGLES:
            raise ReconError("模型面数超过本机求解上限。")
        if vert_offset + len(world_pos) > MAX_EXTERNAL_VERTICES:
            raise ReconError("模型顶点数超过本机求解上限。")
        if primitive_sink is not None:
            primitive_sink(node_name, world, vert_offset, len(world_pos), tri_count, tris, lineage)
        verts_parts.append(world_pos.astype(np.float32))
        faces_parts.append(indices.reshape(-1, 3) + vert_offset)
        vert_offset += len(world_pos)
        tri_count += tris

    def walk(node_idx: int, parent: np.ndarray, depth: int, active: set, lineage) -> None:
        if depth > 64 or node_idx in active or node_idx >= len(nodes):
            raise ReconError("GLB 节点层级无效或存在循环。")
        node = nodes[node_idx]
        world = parent @ _local_matrix(node)
        raw_name = node.get("name")
        node_name = raw_name if isinstance(raw_name, str) else ""
        next_lineage = lineage + ((node_idx, node_name, world),) if primitive_sink is not None else lineage
        if node.get("mesh") is not None:
            mesh = meshes[node["mesh"]]
            for prim in mesh["primitives"]:
                read_primitive(prim, world, node_name, next_lineage)
        active.add(node_idx)
        for child in node.get("children", []) or []:
            walk(child, world, depth + 1, active, next_lineage)
        active.remove(node_idx)

    for root in roots:
        walk(root, np.eye(4, dtype=np.float64), 1, set(), ())
    if not verts_parts or tri_count == 0:
        raise ReconError("模型中没有可用的三角网格。")
    verts = np.concatenate(verts_parts, axis=0).astype(np.float64)
    faces = np.concatenate(faces_parts, axis=0).astype(np.int64)
    if not np.isfinite(verts).all():
        raise ReconError("模型包含非有限顶点坐标。")
    return doc, bin_chunk, verts, faces


def wrap_scene_with_matrix(data: bytes, matrix: np.ndarray) -> bytes:
    """Apply a world-space transform by wrapping scene roots; all textures/materials stay untouched."""
    doc, bin_chunk = parse_glb(data)
    out = copy.deepcopy(doc)
    nodes = out["nodes"]
    col_major = np.asarray(matrix, dtype=np.float64).T.reshape(-1).tolist()
    for scene in out["scenes"]:
        roots = scene.get("nodes") or []
        if not roots:
            continue
        if len(nodes) >= 4096:
            raise ReconError("GLB 节点数超过上限，无法应用对齐变换。")
        new_idx = len(nodes)
        nodes.append({"name": "vmaker_canonical", "matrix": col_major, "children": list(roots)})
        scene["nodes"] = [new_idx]
    packed = pack_glb(out, bin_chunk, update_byte_length=False)
    check_glb_compatible(packed)
    return packed
