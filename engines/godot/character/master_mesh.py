"""ADR-006 人物母版自适应网格：真实拓扑细分、服装低档减面、发型去冗余与如实验收记录。

所有修改保持 UV 角点接缝、骨骼索引、归一化权重、形态键、法线与原有六段动作轨道。
控制顶点（原始顶点）位置固定，细分只插入按 Loop 边点规则生成的真实曲面顶点，
避免共面复制和单图拟合结果漂移。
"""

from __future__ import annotations

import heapq
import math
from collections import defaultdict

import numpy as np
from scipy.sparse import coo_matrix
from scipy.sparse.csgraph import connected_components

BANDS = {
    "low": (0, 9999),
    "medium": (10000, 19999),
    "high": (20000, 39999),
    "ultra": (40000, None),
}
HAIR_MATERIALS = {"Hair", "Hair strands", "Hair highlights", "Temple wisps"}
HAIR_KEEP = {"low": 0.30, "medium": 0.50, "high": 0.72, "ultra": 0.88}
# ADR-006 面部有效纹理参考与当前拟合管线源分辨率（face.png 固定 1024）。
FACE_TEXTURE_SOURCE = 1024
HAIR_SMALL_MAX = 400
ZERO_AREA = 1e-14


def normalize_skin(joints, weights):
    """每行权重归一化；空权重回退到关节 0。"""
    joints = np.asarray(joints, dtype=np.int64)
    weights = np.maximum(np.asarray(weights, dtype=np.float64), 0.0)
    out_j = np.zeros_like(joints)
    out_w = np.zeros_like(weights)
    for i in range(len(weights)):
        row = weights[i]
        total = float(row.sum())
        if not np.isfinite(total) or total <= 1e-12:
            out_j[i, 0] = joints[i, 0] if np.isfinite(joints[i, 0]) else 0
            out_w[i, 0] = 1.0
            continue
        keep = row > 1e-9
        idx = np.nonzero(keep)[0]
        vals = row[idx] / total
        order = np.argsort(-vals, kind="stable")[:4]
        idx = idx[order]
        vals = vals[order] / vals[order].sum()
        out_j[i, : len(idx)] = joints[i, idx]
        out_w[i, : len(vals)] = vals
    return out_j, out_w


def blend_skin(entries):
    """按细分模板系数混合多行蒙皮并保留影响最大的 4 个关节、归一化。"""
    acc = {}
    for joints, weights, coeff in entries:
        if coeff <= 0:
            continue
        for j, w in zip(joints, weights):
            w = float(w)
            if w > 1e-9:
                key = int(j)
                acc[key] = acc.get(key, 0.0) + w * float(coeff)
    if not acc:
        return (0, 0, 0, 0), (1.0, 0.0, 0.0, 0.0)
    items = sorted(acc.items(), key=lambda kv: (-kv[1], kv[0]))[:4]
    total = sum(v for _, v in items)
    js = [j for j, _ in items] + [0] * (4 - len(items))
    ws = [v / total for _, v in items] + [0.0] * (4 - len(items))
    return tuple(js), tuple(ws)


class Prim:
    """单个图元的焊接拓扑表示；uv 保存在角点上以保留接缝。"""

    def __init__(self, mesh_i, prim_i, material, prim, mesh_name, target_names):
        self.mesh_i = mesh_i
        self.prim_i = prim_i
        self.material = material
        self.prim = prim
        self.mesh_name = mesh_name
        self.target_names = target_names
        self.dirty = False

    def load(self, doc, base, read):
        prim = self.prim
        pos = read(doc, base, prim["attributes"]["POSITION"]).astype(np.float64)
        uv = read(doc, base, prim["attributes"]["TEXCOORD_0"]).astype(np.float64)
        joints = read(doc, base, prim["attributes"]["JOINTS_0"]).astype(np.int64)
        weights = read(doc, base, prim["attributes"]["WEIGHTS_0"]).astype(np.float64)
        if "indices" in prim:
            tris = read(doc, base, prim["indices"])[:, 0].astype(np.int64).reshape(-1, 3)
        else:
            tris = np.arange(len(pos), dtype=np.int64).reshape(-1, 3)
        key = np.rint(pos * 1e6).astype(np.int64)
        _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
        counts = np.bincount(inv, minlength=len(first)).astype(np.float64)
        welded = np.zeros((len(first), 3), dtype=np.float64)
        np.add.at(welded, inv, pos)
        welded /= counts[:, None]
        self.pos = welded
        self.joints = joints[first].copy()
        self.weights = weights[first].copy()
        self.joints, self.weights = normalize_skin(self.joints, self.weights)
        self.tris = inv[tris]
        self.uv = uv[tris].copy()
        self.morphs = []
        for target in prim.get("targets", []):
            m = read(doc, base, target["POSITION"]).astype(np.float64)
            self.morphs.append(m[first].copy())
        self.gvid = None
        self.tri_comp = None

    def drop_degenerate(self):
        if len(self.tris) == 0:
            return 0
        a = self.pos[self.tris[:, 0]]
        b = self.pos[self.tris[:, 1]]
        c = self.pos[self.tris[:, 2]]
        area = np.linalg.norm(np.cross(b - a, c - a), axis=1) * 0.5
        dist = (
            (self.tris[:, 0] != self.tris[:, 1])
            & (self.tris[:, 1] != self.tris[:, 2])
            & (self.tris[:, 2] != self.tris[:, 0])
        )
        keep = dist & (area > ZERO_AREA)
        removed = int((~keep).sum())
        if removed:
            self.tris = self.tris[keep]
            self.uv = self.uv[keep]
            if self.tri_comp is not None:
                self.tri_comp = self.tri_comp[keep]
        return removed

    def compact(self):
        used = np.unique(self.tris.reshape(-1)) if len(self.tris) else np.zeros(0, dtype=np.int64)
        if len(used) == len(self.pos):
            return
        remap = np.full(len(self.pos), -1, dtype=np.int64)
        remap[used] = np.arange(len(used), dtype=np.int64)
        self.pos = self.pos[used]
        self.joints = self.joints[used]
        self.weights = self.weights[used]
        self.morphs = [m[used] for m in self.morphs]
        self.tris = remap[self.tris]
        had = self.gvid is not None and len(self.gvid) == len(remap)
        self.gvid = self.gvid[used] if had else None

    def normals(self):
        face = np.cross(
            self.pos[self.tris[:, 1]] - self.pos[self.tris[:, 0]],
            self.pos[self.tris[:, 2]] - self.pos[self.tris[:, 0]],
        )
        norm = np.zeros_like(self.pos)
        for k in range(3):
            np.add.at(norm, self.tris[:, k], face)
        length = np.linalg.norm(norm, axis=1)
        ok = np.isfinite(length) & (length > 1e-18)
        norm[ok] /= length[ok, None]
        norm[~ok] = (0.0, 0.0, 1.0)
        return norm


class MeshModel:
    """一个蒙皮网格内的全部图元与跨材质连通分量。"""

    def __init__(self, doc, base, mesh_i, read, materials):
        self.mesh_i = mesh_i
        self.mesh = doc["meshes"][mesh_i]
        self.name = self.mesh.get("name") or f"mesh{mesh_i}"
        names = self.mesh.get("extras", {}).get("targetNames") or []
        self.prims = []
        for pi, prim in enumerate(self.mesh["primitives"]):
            if "POSITION" not in prim.get("attributes", {}):
                continue
            material = materials[prim.get("material", 0)] if prim.get("material") is not None else "?"
            p = Prim(mesh_i, pi, material, prim, self.name, names)
            p.load(doc, base, read)
            self.prims.append(p)
        self.comps = {}
        self.analyze()

    def analyze(self):
        """跨图元按位置焊接求连通分量，统计真实源顶点/边/面/面积。"""
        prims = self.prims
        if not prims:
            return
        allkeys = np.concatenate(
            [np.rint(p.pos * 1e6).astype(np.int64) for p in prims], axis=0
        )
        gu, inv = np.unique(allkeys, axis=0, return_inverse=True)
        off = 0
        for p in prims:
            n = len(p.pos)
            p.gvid = inv[off : off + n].astype(np.int64)
            off += n
        G = len(gu)
        gpos = np.zeros((G, 3), dtype=np.float64)
        counts = np.bincount(np.concatenate([p.gvid for p in prims]), minlength=G)
        off = 0
        for p in prims:
            np.add.at(gpos, p.gvid, p.pos)
            off += len(p.pos)
        gpos /= np.maximum(counts, 1)[:, None]
        edge_parts = []
        for p in prims:
            tg = p.gvid[p.tris]
            for a, b in ((0, 1), (1, 2), (2, 0)):
                u, v = tg[:, a], tg[:, b]
                ok = u != v
                if ok.any():
                    lo = np.minimum(u[ok], v[ok])
                    hi = np.maximum(u[ok], v[ok])
                    edge_parts.append(lo.astype(np.int64) * G + hi.astype(np.int64))
        if edge_parts:
            edges = np.unique(np.concatenate(edge_parts))
            eu = edges // G
            ev = edges % G
            rows = np.concatenate([eu, ev])
            cols = np.concatenate([ev, eu])
            graph = coo_matrix((np.ones(len(rows), dtype=np.int8), (rows, cols)), shape=(G, G))
            _, labels = connected_components(graph, directed=False)
        else:
            labels = np.arange(G, dtype=np.int64)
        # 稳定重编号：按最小全局顶点序。
        roots = np.full(G, -1, dtype=np.int64)
        root_ids = {}
        for i, lab in enumerate(labels):
            if root_ids.get(lab) is None:
                root_ids[lab] = len(root_ids)
            roots[i] = root_ids[lab]
        C = len(root_ids)
        self.gpos = gpos
        self.gverts = np.bincount(roots, minlength=C)
        self.area = np.zeros(C)
        self.tri_count = np.zeros(C, dtype=np.int64)
        self.edge_count = np.zeros(C, dtype=np.int64)
        if edge_parts:
            comp_edges = roots[eu]
            self.edge_count = np.bincount(comp_edges, minlength=C).astype(np.int64)
        mats = defaultdict(set)
        for p in prims:
            tg = p.gvid[p.tris]
            p.tri_comp = roots[tg[:, 0]]
            tri = p.pos[p.tris]
            n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
            ar = np.linalg.norm(n, axis=1) * 0.5
            bc = np.bincount(p.tri_comp, weights=ar, minlength=C)
            self.area += bc
            self.tri_count += np.bincount(p.tri_comp, minlength=C)
            for c in np.unique(p.tri_comp):
                mats[int(c)].add(p.material)
        self.comps = {}
        for c in range(C):
            mask = roots == c
            pts = gpos[mask]
            self.comps[c] = {
                "mesh_i": self.mesh_i,
                "mesh": self.name,
                "comp": c,
                "V": int(self.gverts[c]),
                "E": int(self.edge_count[c]),
                "T": int(self.tri_count[c]),
                "area": float(self.area[c]),
                "materials": sorted(mats.get(c, set())),
                "centroid": pts.mean(axis=0).tolist() if len(pts) else [0, 0, 0],
                "min": pts.min(axis=0).tolist() if len(pts) else [0, 0, 0],
                "max": pts.max(axis=0).tolist() if len(pts) else [0, 0, 0],
                "prims": [p.prim_i for p in prims if c in set(p.tri_comp.tolist())],
            }

    @property
    def name(self):
        return self._name

    @name.setter
    def name(self, value):
        self._name = value


def region_of(mesh_name, material):
    if mesh_name == "Character_Phoenix":
        # 长袍造型的凤纹首饰/装饰配件不属于服装主体分档，单列为配件统计。
        return "accessory"
    if mesh_name == "Character_Coiffure":
        return "hair" if material in HAIR_MATERIALS else "head"
    if mesh_name == "Character_Face":
        return "head"
    if material in ("Skin", "RoseNail"):
        return "body"
    return "clothing"


def refine_component(model, comp_id, metrics):
    """对网格内指定连通分量做保持控制点的 Loop 边点插值细分。"""
    touch = [p for p in model.prims if p.tri_comp is not None and np.any(p.tri_comp == comp_id)]
    nonplanar = 0
    max_offset = 0.0
    added_total = 0
    for p in touch:
        mask = p.tri_comp == comp_id
        if not mask.any():
            continue
        tris_sel = p.tris[mask]
        uv_sel = p.uv[mask]
        label_sel = p.tri_comp[mask]
        verts_local, local = np.unique(tris_sel.reshape(-1), return_inverse=True)
        tris_local = local.reshape(-1, 3)
        n = len(verts_local)
        # 边 -> 对顶点列表
        edges = {}
        for a, b, c in tris_local:
            for u, v, w in ((a, b, c), (b, c, a), (c, a, b)):
                key = (u, v) if u < v else (v, u)
                edges.setdefault(key, []).append(int(w))
        edge_list = sorted(edges)
        edge_index = {key: i for i, key in enumerate(edge_list)}
        new_pos = []
        new_joints = []
        new_weights = []
        new_morphs = [[] for _ in p.morphs]
        old_ids = verts_local
        old_pos = p.pos[old_ids]
        old_j = p.joints[old_ids]
        old_w = p.weights[old_ids]
        old_m = [m[old_ids] for m in p.morphs]
        for key in edge_list:
            a, b = key
            opp = edges[key]
            pa, pb = old_pos[a], old_pos[b]
            if len(opp) == 1:
                coeff = ((a, 0.5), (b, 0.5))
                point = 0.5 * (pa + pb)
            elif len(opp) == 2 and opp[0] != opp[1]:
                c, d = opp
                corner = 0.375 * (pa + pb) + 0.125 * (old_pos[c] + old_pos[d])
                edge_len = float(np.linalg.norm(pa - pb))
                if float(np.linalg.norm(corner - 0.5 * (pa + pb))) > 0.75 * max(edge_len, 1e-9):
                    # 跨片共位非流形边退化为中点，避免尖锐跳变。
                    coeff = ((a, 0.5), (b, 0.5))
                    point = 0.5 * (pa + pb)
                else:
                    coeff = ((a, 0.375), (b, 0.375), (c, 0.125), (d, 0.125))
                    point = corner
            elif len(opp) == 2:
                c = opp[0]
                coeff = ((a, 0.375), (b, 0.375), (c, 0.25))
                point = 0.375 * (pa + pb) + 0.25 * old_pos[c]
            else:
                coeff = ((a, 0.5), (b, 0.5))
                point = 0.5 * (pa + pb)
            offset = float(np.linalg.norm(point - 0.5 * (pa + pb)))
            if offset > 1e-8:
                nonplanar += 1
                max_offset = max(max_offset, offset)
            new_pos.append(point)
            entries = [(old_j[i], old_w[i], w) for i, w in coeff]
            jj, ww = blend_skin(entries)
            new_joints.append(jj)
            new_weights.append(ww)
            for k in range(len(p.morphs)):
                delta = np.zeros(3)
                for i, w in coeff:
                    delta += old_m[k][i] * w
                new_morphs[k].append(delta)
        base_index = len(p.pos)
        if new_pos:
            p.pos = np.vstack([p.pos, np.asarray(new_pos)])
            p.joints = np.vstack([p.joints, np.asarray(new_joints, dtype=np.int64)])
            p.weights = np.vstack([p.weights, np.asarray(new_weights, dtype=np.float64)])
            p.morphs = [
                np.vstack([m, np.asarray(new_morphs[k])]) for k, m in enumerate(p.morphs)
            ]
        child_tris = []
        child_uv = []
        child_labels = []
        for t_i in range(len(tris_local)):
            a, b, c = tris_local[t_i]
            ua, ub, uc = uv_sel[t_i]
            ab = edge_index[(a, b) if a < b else (b, a)]
            bc = edge_index[(b, c) if b < c else (c, b)]
            ca = edge_index[(c, a) if c < a else (a, c)]
            ga, gb, gc = verts_local[a], verts_local[b], verts_local[c]
            gab, gbc, gca = base_index + ab, base_index + bc, base_index + ca
            mid = lambda x, y: 0.5 * (x + y)
            child_tris.extend(
                [
                    (ga, gab, gca),
                    (gab, gb, gbc),
                    (gca, gbc, gc),
                    (gab, gbc, gca),
                ]
            )
            child_uv.extend(
                [
                    (ua, mid(ua, ub), mid(ua, uc)),
                    (mid(ua, ub), ub, mid(ub, uc)),
                    (mid(ua, uc), mid(ub, uc), uc),
                    (mid(ua, ub), mid(ub, uc), mid(ua, uc)),
                ]
            )
            child_labels.extend([label_sel[t_i]] * 4)
        keep = ~mask
        p.tris = np.vstack([p.tris[keep], np.asarray(child_tris, dtype=np.int64)])
        p.uv = np.vstack([p.uv[keep], np.asarray(child_uv, dtype=np.float64)])
        p.tri_comp = np.concatenate([p.tri_comp[keep], np.asarray(child_labels, dtype=np.int64)])
        p.gvid = None
        p.dirty = True
        added_total += len(new_pos)
    metrics["refinedComponents"] += 1
    metrics["addedVertices"] += added_total
    metrics["nonPlanarVertices"] += nonplanar
    metrics["maxCurvatureOffsetM"] = max(metrics["maxCurvatureOffsetM"], max_offset)
    return added_total


def decimate_interior(p, collapses, metrics):
    """QEM 边折叠只收缩图元内部顶点，边界顶点固定以保持 UV/材质接缝。"""
    if collapses <= 0 or len(p.tris) == 0:
        return 0
    pos = p.pos.copy()
    joints = p.joints.copy()
    weights = p.weights.copy()
    morphs = [m.copy() for m in p.morphs]
    tris = p.tris.copy()
    corner_uv = p.uv.copy()
    T = len(tris)
    N = len(pos)
    alive_tri = np.ones(T, dtype=bool)
    v_tris = [set() for _ in range(N)]
    for t in range(T):
        for v in tris[t]:
            v_tris[int(v)].add(t)

    def tri_norm(t):
        a, b, c = tris[t]
        n = np.cross(pos[b] - pos[a], pos[c] - pos[a])
        l = float(np.linalg.norm(n))
        return n / l if l > 1e-18 else np.zeros(3)

    # 边界保护：只拥有唯一一条三角形边的顶点属于边界/接缝。
    edge_count = defaultdict(int)
    for t in range(T):
        a, b, c = (int(v) for v in tris[t])
        for x, y in ((a, b), (b, c), (c, a)):
            if x == y:
                continue
            edge_count[(x, y) if x < y else (y, x)] += 1
    boundary = set()
    for (a, b), cnt in edge_count.items():
        if cnt == 1:
            boundary.update((a, b))
    protected = np.zeros(N, dtype=bool)
    protected[list(boundary)] = True

    quadrics = np.zeros((N, 4, 4), dtype=np.float64)
    for t in range(T):
        a, b, c = tris[t]
        n = np.cross(pos[b] - pos[a], pos[c] - pos[a])
        area = float(np.linalg.norm(n)) * 0.5
        if area <= ZERO_AREA:
            continue
        n = n / (2.0 * area)
        d = -float(np.dot(n, pos[a]))
        plane = np.array([n[0], n[1], n[2], d])
        q = np.outer(plane, plane) * area
        for v in (a, b, c):
            quadrics[int(v)] += q
    alive_v = np.ones(N, dtype=bool)
    ver = np.zeros(N, dtype=np.int64)

    def neighbors(v):
        out = set()
        for t in v_tris[v]:
            for w in tris[t]:
                w = int(w)
                if w != v and alive_v[w]:
                    out.add(w)
        return out

    def edge_cost_quick(u, v):
        if not alive_v[u] or not alive_v[v] or protected[u] or protected[v]:
            return None
        q = quadrics[u] + quadrics[v]
        p = 0.5 * (pos[u] + pos[v])
        return float(p @ q[:3, :3] @ p + 2 * q[:3, 3] @ p + q[3, 3])

    def try_collapse(u, v):
        if not alive_v[u] or not alive_v[v] or protected[u] or protected[v]:
            return None
        q = quadrics[u] + quadrics[v]
        A = q[:3, :3]
        b = q[:3, 3]
        p = 0.5 * (pos[u] + pos[v])
        try:
            x = np.linalg.solve(A + np.eye(3) * 1e-9, -b)
            if np.isfinite(x).all() and np.linalg.norm(x - p) < 2.0 * max(
                np.linalg.norm(pos[u] - pos[v]), 1e-4
            ):
                p = x
        except np.linalg.LinAlgError:
            pass
        # 防止法线翻转
        common = neighbors(u) & neighbors(v)
        if len(common) > 2:
            return None
        for t in v_tris[u] | v_tris[v]:
            if not alive_tri[t]:
                continue
            a, b, c = (int(w) for w in tris[t])
            if (u in (a, b, c)) and (v in (a, b, c)):
                continue
            old = np.cross(pos[b] - pos[a], pos[c] - pos[a])
            p0, p1, p2 = pos[a].copy(), pos[b].copy(), pos[c].copy()
            if a == u or a == v:
                p0 = p
            if b == u or b == v:
                p1 = p
            if c == u or c == v:
                p2 = p
            new = np.cross(p1 - p0, p2 - p0)
            ln, lo = np.linalg.norm(new), np.linalg.norm(old)
            if ln <= 1e-14:
                return None
            if lo > 1e-14 and float(np.dot(new, old) / (ln * lo)) < 0.15:
                return None
        return p

    heap = []
    counter = 0
    for (a, b) in edge_count:
        c0 = edge_cost_quick(a, b)
        if c0 is not None:
            heapq.heappush(heap, (c0, counter, a, b, int(ver[a]), int(ver[b])))
            counter += 1
    collapsed = 0
    while heap and collapsed < collapses:
        cost, _, u, v, vu, vv = heapq.heappop(heap)
        if not alive_v[u] or not alive_v[v] or ver[u] != vu or ver[v] != vv:
            continue
        p_new = try_collapse(u, v)
        if p_new is None:
            continue
        # 合并 v -> u
        pos[u] = p_new
        quadrics[u] = quadrics[u] + quadrics[v]
        entries = [
            (joints[u], weights[u], 0.5),
            (joints[v], weights[v], 0.5),
        ]
        jj, ww = blend_skin(entries)
        joints[u] = jj
        weights[u] = ww
        for m in morphs:
            m[u] = 0.5 * (m[u] + m[v])
        alive_v[v] = False
        for t in list(v_tris[v]):
            if not alive_tri[t]:
                v_tris[v].discard(t)
                continue
            tri = tris[t]
            a, b, c = int(tri[0]), int(tri[1]), int(tri[2])
            if u in (a, b, c) and v in (a, b, c):
                alive_tri[t] = False
                for w in (a, b, c):
                    v_tris[w].discard(t)
                continue
            for k in range(3):
                if int(tris[t, k]) == v:
                    tris[t, k] = u
            v_tris[v].discard(t)
            v_tris[u].add(t)
        ver[u] += 1
        new_ver = int(ver[u])
        for w in neighbors(u):
            c2 = edge_cost_quick(u, w)
            if c2 is not None:
                heapq.heappush(heap, (c2, counter, u, w, new_ver, int(ver[w])))
                counter += 1
        collapsed += 1
    if collapsed:
        keep = alive_tri
        dead_v = ~alive_v
        # 删除死顶点并重编号
        used = np.unique(tris[keep].reshape(-1))
        remap = np.full(N, -1, dtype=np.int64)
        remap[used] = np.arange(len(used), dtype=np.int64)
        p.pos = pos[used]
        p.joints = joints[used]
        p.weights = weights[used]
        p.morphs = [m[used] for m in morphs]
        p.tris = remap[tris[keep]]
        p.uv = corner_uv[keep]
        p.tri_comp = p.tri_comp[keep]
        p.gvid = None
        p.dirty = True
        metrics["decimatedVertices"] += collapsed
        metrics["decimatedTriangles"] += int(T - int(keep.sum()))
    return collapsed


def prune_hair(model, tier, metrics):
    """裁除过密小发束组件，保留主发壳与全部 UV/骨骼，按档位比例均匀抽样。"""
    frac = HAIR_KEEP[tier]
    removed_v = 0
    removed_c = 0
    kept_c = 0
    for p in model.prims:
        if p.material not in HAIR_MATERIALS:
            continue
        n = len(p.pos)
        parent = list(range(n))

        def find(x):
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        for a, b, c in p.tris:
            ra, rb, rc = find(int(a)), find(int(b)), find(int(c))
            if rb != ra:
                parent[rb] = ra
            if rc != ra:
                parent[find(int(rc))] = find(int(ra))
        groups = defaultdict(list)
        for t_i, (a, _, _) in enumerate(p.tris):
            groups[find(int(a))].append(t_i)
        small = []
        large = []
        for root, tris_idx in groups.items():
            verts = np.unique(p.tris[tris_idx].reshape(-1))
            if len(verts) >= HAIR_SMALL_MAX:
                large.append(tris_idx)
            else:
                centroid = p.pos[verts].mean(axis=0)
                angle = math.atan2(float(centroid[0]), float(centroid[2]))
                small.append((angle, float(centroid[1]), float(centroid[2]), len(verts), tris_idx))
        small.sort(key=lambda it: (round(it[0], 4), round(it[1], 4), round(it[2], 4), it[3]))
        if frac < 1.0 and small:
            keep_n = max(1, int(round(len(small) * frac)))
            if keep_n >= len(small):
                picked = list(range(len(small)))
            else:
                picked = [int(round(k * (len(small) - 1) / max(keep_n - 1, 1))) for k in range(keep_n)]
                picked = sorted(set(picked))
        else:
            picked = list(range(len(small)))
        keep_set = set()
        for idx in picked:
            keep_set.update(small[idx][4])
        for group in large:
            keep_set.update(group)
        mask = np.zeros(len(p.tris), dtype=bool)
        if keep_set:
            mask[list(keep_set)] = True
        removed = int((~mask).sum())
        if removed:
            p.tris = p.tris[mask]
            p.uv = p.uv[mask]
            p.tri_comp = p.tri_comp[mask]
            p.drop_degenerate()
            p.compact()
            p.dirty = True
            removed_v += int(n - len(p.pos))
            removed_c += len(small) - len(picked)
        kept_c += len(picked) + len(large)
    metrics["hairRemovedVertices"] += removed_v
    metrics["hairRemovedComponents"] += removed_c
    metrics["hairKeptComponents"] += kept_c


def load_models(doc, base, read):
    materials = [m.get("name", "?") for m in doc.get("materials", [])]
    models = []
    for mi, mesh in enumerate(doc.get("meshes", [])):
        if not mesh.get("primitives"):
            continue
        models.append(MeshModel(doc, base, mi, read, materials))
    return models


def component_region(model, comp):
    counts = defaultdict(int)
    for p in model.prims:
        if p.tri_comp is None:
            continue
        hits = p.tri_comp == comp["comp"]
        counts[region_of(model.name, p.material)] += int(hits.sum())
    if not counts:
        return "clothing"
    return max(counts.items(), key=lambda kv: kv[1])[0]


def priority_key(model, comp, tier):
    mats = set(comp["materials"])
    mesh = model.name
    c = comp["centroid"]
    if mesh == "Character_Face":
        if "FaceUV" in mats:
            rank = 0
        else:
            rank = 4
    elif mesh == "Character_Coiffure":
        if "Skin" in mats:
            rank = 1
        elif "Concha" in mats:
            rank = 2
        elif "Eyeliner" in mats:
            rank = 3
        else:
            rank = 4
    elif mesh == "Character_Sleeves" and ("Skin" in mats or "RoseNail" in mats):
        rank = 0 if "Skin" in mats else 1
    elif "Skin" in mats:
        rank = 2
    else:
        rank = 0
    return (rank, -round(comp["area"], 6), -comp["T"], round(c[0], 4), round(c[1], 4), round(c[2], 4))


def plan_and_refine(models, tier, metrics):
    """按 ADR-006 分档规划每个头部/身体/服装分区的细分并执行。"""
    if tier == "low":
        aims = {"head": (9999, 9600), "body": (9999, 9600), "clothing": (9999, 9300)}
    elif tier == "medium":
        aims = {"head": (19999, 15000), "body": (19999, 14500), "clothing": (19999, 15000)}
    elif tier == "high":
        aims = {"head": (39999, 28000), "body": (39999, 27000), "clothing": (39999, 29000)}
    else:
        aims = {"head": (40000, 42500), "body": (40000, 42500), "clothing": (40000, 42500)}
    summary = {}
    for region in ("head", "body", "clothing"):
        items = []
        for model in models:
            for cid, comp in model.comps.items():
                if component_region(model, comp) != region:
                    continue
                items.append((model, cid, dict(comp)))
        items.sort(key=lambda it: priority_key(it[0], it[2], tier))
        bonuses = []
        for model, cid, comp in items:
            mats = set(comp["materials"])
            bonus = 0.0
            if model.name == "Character_Face" and "FaceUV" in mats:
                bonus = 1.05
            elif model.name == "Character_Coiffure" and "Skin" in mats:
                bonus = 0.5
            elif model.name == "Character_Coiffure" and "Concha" in mats:
                bonus = 0.35
            elif model.name == "Character_Coiffure" and "Eyeliner" in mats:
                bonus = 0.2
            elif model.name == "Character_Sleeves" and "Skin" in mats:
                bonus = 0.5
            bonuses.append(bonus)
        current = sum(it[2]["V"] for it in items)
        start = current
        upper, aim = aims[region]
        if upper is not None and start > upper:
            summary[region] = {"before": start, "after": start, "target": aim, "needsDecimation": True}
            continue
        refined = 0
        levels = {i: 0 for i in range(len(items))}
        while items:
            if tier == "ultra":
                if current >= 40000:
                    break
            else:
                if current >= aim and current >= BANDS[tier][0]:
                    break
            # 按「细分轮次优先、结构优先级其次」轮转，确保脸/耳/手/各衣物部件先各升一级，再继续加密。
            order = sorted(range(len(items)), key=lambda i: (levels[i] - bonuses[i], i))
            candidates = []
            for idx in order:
                model, cid, comp = items[idx]
                delta = comp["E"]
                if delta <= 0 or comp["T"] <= 0:
                    continue
                candidates.append((idx, current + delta))
            if not candidates:
                break
            if tier == "ultra":
                # 先按结构优先级选择能落在 4 万–4.5 万附近的最小超调候选，避免一次跳升浪费 32 MiB 预算。
                limited = [c for c in candidates if c[1] <= 45000]
                chosen = limited[0] if limited else min(candidates, key=lambda c: c[1])
            else:
                within = [c for c in candidates if c[1] <= upper]
                if not within:
                    break
                exact = [c for c in within if c[1] <= aim]
                if exact:
                    chosen = exact[0]
                else:
                    # 无法刚好落在 aim 以下时，选不超过上界且超出最少者。
                    chosen = min(within, key=lambda c: c[1])
            idx, new_count = chosen
            model, cid, comp = items[idx]
            refine_component(model, cid, metrics)
            old_e = comp["E"]
            comp["T"] = comp["T"] * 4
            comp["E"] = 2 * old_e + 3 * (comp["T"] // 4)
            comp["V"] = comp["V"] + old_e
            current = new_count
            levels[idx] += 1
            refined += 1
        summary[region] = {"before": start, "after": current, "target": aim, "refinedComponents": refined}
    return summary


def decimate_region(models, region, target, metrics):
    """把某分区内部顶点按 QEM 折叠到目标数，边界/UV 接缝顶点固定。"""
    def region_prims():
        prims = []
        for model in models:
            for p in model.prims:
                if region_of(model.name, p.material) != region:
                    continue
                n = len(p.pos)
                edge_count = defaultdict(int)
                for a, b, c in p.tris:
                    for x, y in ((int(a), int(b)), (int(b), int(c)), (int(c), int(a))):
                        if x == y:
                            continue
                        edge_count[(x, y) if x < y else (y, x)] += 1
                bset = set()
                for (x, y), cnt in edge_count.items():
                    if cnt == 1:
                        bset.update((x, y))
                interior = max(0, n - len(bset))
                prims.append((interior, p))
        prims.sort(key=lambda it: -it[0])
        return prims

    def region_unique():
        keys = []
        for model in models:
            for p in model.prims:
                if region_of(model.name, p.material) == region:
                    keys.append(np.rint(p.pos * 1e6).astype(np.int64))
        return len(np.unique(np.concatenate(keys), axis=0)) if keys else 0

    start = region_unique()
    count = start
    passes = 0
    for p_i in range(8):
        if count <= target:
            break
        progressed = 0
        passes = p_i + 1
        for interior, p in region_prims():
            if count <= target or interior <= 0:
                break
            need = count - target
            cap = max(1, int(interior * (0.55 if p_i == 0 else 0.35)))
            collapsed = decimate_interior(p, min(need, cap), metrics)
            if collapsed:
                progressed += collapsed
                count = region_unique()
        if progressed == 0:
            break
    return {"before": start, "after": region_unique(), "target": target, "passes": passes}


def model_smooth_normals(model):
    """按位置焊接整网格各图元计算平滑法线，跨材质接缝保持连续。"""
    keys = []
    norms = []
    for p in model.prims:
        if len(p.tris) == 0:
            continue
        tri = p.pos[p.tris]
        n = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
        flat = p.pos[p.tris.reshape(-1)]
        keys.append(np.rint(flat * 1e6).astype(np.int64))
        norms.append(np.repeat(n, 3, axis=0))
    if not keys:
        return {}
    allkeys = np.concatenate(keys, axis=0)
    allnorms = np.concatenate(norms, axis=0)
    uniq, inv = np.unique(allkeys, axis=0, return_inverse=True)
    acc = np.zeros((len(uniq), 3), dtype=np.float64)
    np.add.at(acc, inv.reshape(-1), allnorms)
    length = np.linalg.norm(acc, axis=1)
    ok = np.isfinite(length) & (length > 1e-18)
    acc[ok] /= length[ok, None]
    acc[~ok] = (0.0, 0.0, 1.0)
    return {tuple(int(v) for v in row): acc[i] for i, row in enumerate(uniq)}


def write_prims(models, doc, pack, append_data):
    """把修改过的图元重新写入 GLB 并追加 accessor，旧数据保持只读。"""
    written = 0
    for model in models:
        dirty = [p for p in model.prims if p.dirty]
        if not dirty:
            continue
        for p in dirty:
            p.drop_degenerate()
            if len(p.tris):
                p.compact()
        normal_map = model_smooth_normals(model)

        def smooth_normals(p):
            out = np.zeros((len(p.pos), 3), dtype=np.float64)
            missing = 0
            for i, row in enumerate(np.rint(p.pos * 1e6).astype(np.int64)):
                value = normal_map.get(tuple(int(v) for v in row))
                if value is None:
                    missing += 1
                else:
                    out[i] = value
            if missing:
                fallback = p.normals()
                mask = np.linalg.norm(out, axis=1) < 1e-12
                out[mask] = fallback[mask]
            length = np.linalg.norm(out, axis=1)
            ok = length > 1e-18
            out[ok] /= length[ok, None]
            return out

        for p in dirty:
            if len(p.tris) == 0:
                continue
            normals = smooth_normals(p)
            tris_flat = p.tris.reshape(-1)
            uv_flat = p.uv.reshape(-1, 2)
            key = np.concatenate(
                [
                    p.tris.reshape(-1, 1),
                    np.rint(uv_flat * 1e6).astype(np.int64),
                ],
                axis=1,
            )
            _, first, inv = np.unique(key, axis=0, return_index=True, return_inverse=True)
            first = first.astype(np.int64)
            inv = inv.reshape(-1)
            corner_vert = p.tris.reshape(-1)
            vert_first = corner_vert[first]
            out_pos = p.pos[vert_first]
            out_uv = uv_flat[first]
            out_norm = normals[vert_first]
            out_j = p.joints[vert_first]
            out_w = p.weights[vert_first]
            out_tris = inv.reshape(-1, 3)
            prim = p.prim
            prim["attributes"]["POSITION"] = append_data(
                doc, pack, out_pos.astype(np.float32), 5126, "VEC3", True
            )
            prim["attributes"]["NORMAL"] = append_data(
                doc, pack, out_norm.astype(np.float32), 5126, "VEC3"
            )
            prim["attributes"]["TEXCOORD_0"] = append_data(
                doc, pack, out_uv.astype(np.float32), 5126, "VEC2"
            )
            prim["attributes"]["JOINTS_0"] = append_data(
                doc, pack, out_j.astype(np.uint8), 5121, "VEC4"
            )
            prim["attributes"]["WEIGHTS_0"] = append_data(
                doc, pack, out_w.astype(np.float32), 5126, "VEC4"
            )
            comp_type = 5123 if len(out_pos) < 65536 else 5125
            prim["indices"] = append_data(
                doc, pack, out_tris.reshape(-1).astype(np.uint16 if comp_type == 5123 else np.uint32),
                comp_type, "SCALAR",
            )
            # 形态键保持同名同顺序
            for target, name, morph in zip(prim.get("targets", []), p.target_names, p.morphs):
                target["POSITION"] = append_data(
                    doc, pack, morph[vert_first].astype(np.float32), 5126, "VEC3", True
                )
                target.pop("NORMAL", None)
            p.prim = prim
            written += 1
    return written


def apply(doc, pack, model_info, tier, append_data, read):
    """入口：按档升级母版网格，返回审计所需的本轮变更信息。"""
    if tier is None:
        tier = "medium"
    full = pack.blob()
    models = load_models(doc, full, read)
    metrics = {
        "tier": tier,
        "refinedComponents": 0,
        "addedVertices": 0,
        "nonPlanarVertices": 0,
        "maxCurvatureOffsetM": 0.0,
        "decimatedVertices": 0,
        "decimatedTriangles": 0,
        "hairRemovedVertices": 0,
        "hairRemovedComponents": 0,
        "hairKeptComponents": 0,
    }
    hair_models = [m for m in models if m.name == "Character_Coiffure"]
    for m in hair_models:
        prune_hair(m, tier, metrics)
    refinement = plan_and_refine(models, tier, metrics)
    decimation = {}
    dec_targets = {"low": 9300, "medium": 16000, "high": 29000}
    for region, summary in refinement.items():
        if summary.get("needsDecimation"):
            result = decimate_region(models, region, dec_targets[tier], metrics)
            decimation[region] = result
            summary["after"] = result["after"]
            summary["decimated"] = True
    written = write_prims(models, doc, pack, append_data)
    metrics["writtenPrimitives"] = written
    metrics["refinement"] = refinement
    metrics["decimation"] = decimation
    return metrics


def png_dimensions(path):
    data = path.read_bytes()
    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError(f"贴图 {path.name} 不是有效 PNG。")
    return int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")


def counts_band(value):
    for name in ("low", "medium", "high", "ultra"):
        lo, hi = BANDS[name]
        if value >= lo and (hi is None or value <= hi):
            return name
    return "未达标"


def measure_geometry(doc, base, read):
    materials = [m.get("name", "?") for m in doc.get("materials", [])]
    regions = {r: {"positions": [], "materials": set(), "exportedPositions": 0, "triangles": 0,
                   "nonDegenerateTriangles": 0, "areaM2": 0.0, "meshes": set()}
               for r in ("head", "body", "clothing", "hair", "accessory")}
    weight_dev = 0.0
    weight_bad = 0
    joint_max = 0
    for mesh in doc.get("meshes", []):
        name = mesh.get("name") or ""
        if not name.startswith("Character_"):
            continue
        for prim in mesh.get("primitives", []):
            attrs = prim.get("attributes", {})
            if "POSITION" not in attrs:
                continue
            mat = materials[prim.get("material", 0)] if prim.get("material") is not None else "?"
            reg = region_of(name, mat)
            pos = read(doc, base, attrs["POSITION"])
            if "indices" in prim:
                idx = read(doc, base, prim["indices"])[:, 0].astype(np.int64).reshape(-1, 3)
            else:
                idx = np.arange(len(pos), dtype=np.int64).reshape(-1, 3)
            tri = pos[idx]
            face = np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0])
            area = np.linalg.norm(face, axis=1) * 0.5
            nondeg = area > ZERO_AREA
            r = regions[reg]
            r["positions"].append(pos)
            r["materials"].add(mat)
            r["meshes"].add(name)
            r["exportedPositions"] += int(len(pos))
            r["triangles"] += int(len(idx))
            r["nonDegenerateTriangles"] += int(nondeg.sum())
            r["areaM2"] += float(area[nondeg].sum())
            if "WEIGHTS_0" in attrs and "JOINTS_0" in attrs:
                w = read(doc, base, attrs["WEIGHTS_0"])
                j = read(doc, base, attrs["JOINTS_0"])
                dev = float(np.abs(w.sum(axis=1) - 1.0).max(initial=0.0))
                weight_dev = max(weight_dev, dev)
                if (w < -1e-6).any() or (w.sum(axis=1) <= 0).any():
                    weight_bad += 1
                joint_max = max(joint_max, int(j.max(initial=0)))
    out = {}
    for reg, r in regions.items():
        if not r["positions"]:
            out[reg] = {
                "sourceVertices": 0, "exportedPositions": 0, "triangles": 0,
                "nonDegenerateTriangles": 0, "areaM2": 0.0, "densityPerM2": 0.0,
                "materials": [], "meshes": [],
            }
            continue
        keys = np.unique(np.rint(np.concatenate(r["positions"], axis=0) * 1e6).astype(np.int64), axis=0)
        area = float(r["areaM2"])
        out[reg] = {
            "sourceVertices": int(len(keys)),
            "exportedPositions": int(r["exportedPositions"]),
            "triangles": int(r["triangles"]),
            "nonDegenerateTriangles": int(r["nonDegenerateTriangles"]),
            "areaM2": round(area, 6),
            "densityPerM2": round(r["nonDegenerateTriangles"] / area, 2) if area > 1e-12 else None,
            "materials": sorted(r["materials"]),
            "meshes": sorted(r["meshes"]),
        }
    return out, {"maxWeightSumDeviation": float(weight_dev), "badWeightRows": weight_bad,
                 "maxJointIndex": joint_max}


def build_audit(raw, out, tier, model_info, info, texture_scale=1.0, unpack_fn=None, read_fn=None):
    """回读成品 GLB 统计并生成如实记录到 asset.extras.masterAudit 的验收数据。"""
    if unpack_fn is None or read_fn is None:
        import sys
        main = sys.modules.get("__main__")
        if main is not None and hasattr(main, "unpack") and hasattr(main, "read"):
            unpack_fn, read_fn = main.unpack, main.read
        else:
            import build as builder
            unpack_fn, read_fn = builder.unpack, builder.read

    doc, base = unpack_fn(raw)
    geometry, skin_check = measure_geometry(doc, base, read_fn)
    reasons = []
    parts = {}
    measured_bands = {}
    for reg in ("head", "body", "clothing"):
        g = geometry[reg]
        lo, hi = BANDS[tier]
        v = g["sourceVertices"]
        ok = v >= lo and (hi is None or v <= hi)
        part_reasons = []
        if not ok:
            need = "少于 1 万" if tier == "low" else ("1 万至不足 2 万" if tier == "medium"
                    else ("2 万至不足 4 万" if tier == "high" else "4 万及以上"))
            part_reasons.append(f"源顶点 {v} 不在 ADR-006 {tier} 档要求（{need}）")
            reasons.extend(part_reasons)
        band = counts_band(v)
        measured_bands[reg] = band
        parts[reg] = {
            "target": tier,
            "targetBand": {"min": lo, "max": hi},
            "actual": g,
            "measuredBand": band,
            "verdict": "pass" if ok else "fail",
            "reasons": part_reasons,
        }
    head_mats = set(geometry["head"]["materials"])
    structures = {
        "presentHeadMaterials": sorted(head_mats),
        "presentHairMaterials": sorted(geometry["hair"]["materials"]),
        "separateEyeballs": False,
        "upperTeeth": bool({"Ivory"} & head_mats),
        "lowerTeeth": bool({"Lower enamel"} & head_mats),
        "oralCavity": bool({"Mucosa", "Interior"} & head_mats),
        "independentTongue": False,
        "eyelidRimAndLacrimal": False,
        "skinMicroNormalMap": False,
        "separateHairMesh": bool("Character_Coiffure" in geometry["hair"]["meshes"]),
    }
    face_mesh = next((m for m in doc.get("meshes", []) if m.get("name") == "Character_Face"), {})
    morph_names = list(face_mesh.get("extras", {}).get("targetNames") or [])
    structure_reasons = []
    if tier == "low":
        structure_verdict = "pass" if structures["separateHairMesh"] and head_mats else "fail"
        if structure_verdict == "fail":
            structure_reasons.append("缺少基本头部/发型网格")
    elif tier == "medium":
        structure_verdict = "fail"
        structure_reasons.append("模板没有独立眼球网格（仅眼睑材质），口腔/舌体未作为独立可辨结构提供")
    elif tier == "high":
        structure_verdict = "fail"
        structure_reasons.append("缺少可区分的独立左右眼球与舌体；皮肤微细节与写实毛发未提供")
    else:
        structure_verdict = "fail"
        structure_reasons.append("缺少睑缘、泪腺等特写结构；无皮肤微细节/真实毛发，未完成表情形变特写验证")
    reasons.extend(structure_reasons)
    face_path = out / "face.png"
    fw, fh = png_dimensions(face_path) if face_path.is_file() else (0, 0)
    cloth_path = out / "cloth.png"
    cw, ch = png_dimensions(cloth_path) if cloth_path.is_file() else (0, 0)
    tex_need = {"low": "≤2K", "medium": "4K", "high": "8K", "ultra": ">8K 且多象限 UV"}[tier]
    if tier == "low":
        tex_ok = 0 < fw <= 2048 and 0 < fh <= 2048
    elif tier == "medium":
        tex_ok = fw >= 4096 and fh >= 4096
    elif tier == "high":
        tex_ok = fw >= 8192 and fh >= 8192
    else:
        tex_ok = False  # 当前拟合管线不支持 >8K 多象限 UV
    tex_reason = []
    if not tex_ok:
        tex_reason.append(
            f"面部有效纹理 {fw}×{fh} 未达到 ADR-006 {tier} 档参考（{tex_need}）；"
            f"拟合源分辨率约 {FACE_TEXTURE_SOURCE}，当前为管线缩放结果，放大不计新增细节"
        )
    reasons.extend(tex_reason)
    texture = {
        "face": {"width": fw, "height": fh, "bytes": face_path.stat().st_size if face_path.is_file() else 0},
        "cloth": {"width": cw, "height": ch, "bytes": cloth_path.stat().st_size if cloth_path.is_file() else 0},
        "targetReference": tex_need,
        "sourceFaceResolution": FACE_TEXTURE_SOURCE,
        "appliedScale": float(texture_scale),
        "upscaledFromSource": bool(texture_scale > 1.0),
        "multiQuadrantUV": False,
        "verdict": "pass" if tex_ok else "fail",
        "reasons": tex_reason,
    }
    hair = geometry["hair"]
    hair_audit = {
        "actual": hair,
        "removedVertices": int(info.get("hairRemovedVertices", 0)),
        "removedComponents": int(info.get("hairRemovedComponents", 0)),
        "keptComponents": int(info.get("hairKeptComponents", 0)),
        "keepPolicy": f"小发束按分档保留 {HAIR_KEEP[tier]:.0%}，主发壳保留",
        "verdict": "limited",
        "reasons": [
            "发束来自中性模板程序化网格；已按档去除过密小发束并保留主发壳/UV/骨骼，但不代表写实毛发特写达标"
        ],
    }
    surface = {
        "method": "保持控制点的 Loop 边点插值细分 + 服装低档 QEM 内部边折叠",
        "controlVerticesFixed": True,
        "refinedComponents": int(info.get("refinedComponents", 0)),
        "addedVertices": int(info.get("addedVertices", 0)),
        "nonPlanarNewVertices": int(info.get("nonPlanarVertices", 0)),
        "maxCurvatureOffsetM": round(float(info.get("maxCurvatureOffsetM", 0.0)), 6),
        "decimatedVertices": int(info.get("decimatedVertices", 0)),
        "decimatedTriangles": int(info.get("decimatedTriangles", 0)),
        "writtenPrimitives": int(info.get("writtenPrimitives", 0)),
        "refinement": info.get("refinement", {}),
        "decimation": info.get("decimation", {}),
        "accuracyVerdict": "缺少基准",
        "accuracyReason": "母版无设计曲面/实测尺寸基准，只能核验统计、曲率偏移、接缝与拓扑，不能证明与实物轮廓误差",
    }
    animations = []
    for anim in doc.get("animations", []):
        duration = 0.0
        for sampler in anim.get("samplers", []):
            acc = doc.get("accessors", [])[sampler.get("input", 0)]
            if "max" in acc:
                duration = max(duration, float(acc["max"][0]))
            else:
                try:
                    duration = max(duration, float(read_fn(doc, base, sampler.get("input")).max()))
                except Exception:
                    pass
        animations.append({"name": anim.get("name"), "duration": round(duration, 3),
                           "channels": len(anim.get("channels", []))})
    joints = 0
    if doc.get("skins"):
        joints = len(doc["skins"][0].get("joints", []))
    skinning = {
        "joints": joints,
        "maxJointIndex": skin_check["maxJointIndex"],
        "maxWeightSumDeviation": round(skin_check["maxWeightSumDeviation"], 8),
        "badWeightRows": skin_check["badWeightRows"],
        "weightsNormalized": bool(skin_check["badWeightRows"] == 0 and skin_check["maxWeightSumDeviation"] <= 1e-4),
        "morphTargetNames": morph_names,
        "animations": animations,
        "sixSegmentPreserved": any(a["name"] == "Character" and abs(a["duration"] - 18.0) <= 1.0 for a in animations),
    }
    source_limits = [
        "人物拓扑与初始发壳来自内置中性模板；脸/口腔/齿列源顶点有限，单张图只驱动外观拟合与局部细分，不是逐像素重建的写实扫描",
        "衣物与手/耳结构由模板形体加自适应细分/减面得到，参考图只参与配色与面料纹理，未按图逐褶皱重建",
    ]
    if geometry["accessory"]["sourceVertices"]:
        source_limits.append("凤纹首饰等装饰配件独立统计（actual.accessory），不计入 ADR-006 头部/身体/服装分档")
    if model_info.get("single_portrait"):
        source_limits.append("单张正面定妆图仅有单一视角，侧面、背面与遮挡区为设计推断，缺少实测尺寸")
    else:
        source_limits.append("设定图拟合以正脸/配色为主，缺少实物尺寸与多角度几何基准，背面与遮挡为推断")
    source_limits.append("未做写实超高档要求的表情特写/毛发/泪腺逐项视觉复查")
    part_order = {"low": 0, "medium": 1, "high": 2, "ultra": 3}
    if any(b == "未达标" for b in measured_bands.values()):
        measured_tier = "未达标"
    else:
        measured_tier = min(measured_bands.values(), key=lambda b: part_order[b])
    has_fail = any(parts[r]["verdict"] == "fail" for r in parts) or texture["verdict"] == "fail" or (
        tier in ("medium", "high", "ultra") and structure_verdict == "fail"
    )
    overall = "未达标" if has_fail else ("缺少基准" if surface["accuracyVerdict"] == "缺少基准" else "通过")
    for r in parts:
        if parts[r]["verdict"] == "fail":
            reasons.append(f"{r} 分区未达标：源顶点 {parts[r]['actual']['sourceVertices']} 不在 {tier} 档")
    if overall == "缺少基准":
        reasons.append("缺少设计曲面与实测尺寸基准，未签发轮廓误差合格结论")
    seen = set()
    reasons = [x for x in reasons if not (x in seen or seen.add(x))]
    return {
        "standard": "ADR-006",
        "version": 1,
        "target": tier,
        "measuredTier": measured_tier,
        "verdict": overall,
        "designBasis": {
            "source": "single_portrait" if model_info.get("single_portrait") else "atlas/sheet",
            "singlePortrait": bool(model_info.get("single_portrait")),
            "longHairEvidence": bool(model_info.get("long_hair")),
            "shape": model_info.get("shape"),
        },
        "bandRules": {name: {"min": lo, "max": hi} for name, (lo, hi) in BANDS.items()},
        "actual": {r: geometry[r] for r in ("head", "body", "clothing", "hair", "accessory")},
        "parts": parts,
        "surface": surface,
        "structure": {
            **structures,
            "verdict": structure_verdict,
            "reasons": structure_reasons,
        },
        "texture": texture,
        "hair": hair_audit,
        "skinning": skinning,
        "sourceLimits": source_limits,
        "unverified": [
            "参考图轮廓/比例误差需按可见角度相机比对，当前未签发该项合格",
            "动作全过程的穿插、撕裂与塌陷需渲染/仿真复查",
            "写实超高档的皮肤微细节、真实毛发与特写结构未提供",
        ],
        "reasons": reasons,
    }
