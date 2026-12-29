import type { ModelAsset, ModelClip, ModelPart, Project, Shot } from '@vmaker/shared';
import { patchModel, withModels } from './modelClips';

export type ModelBranch = {
  key: string; number: string; name: string; parent?: string; children: string[];
  sourceIds: number[]; clipId?: string; part?: string; mesh?: boolean;
};
type Source = {
  parts: { id: number; label: string; parent?: number }[];
  asset?: ModelAsset;
};
type MeshNode = { node: number; name: string; mesh: boolean; parent?: number };
type Tree = Map<string, ModelBranch>;
type ReadNodes = (src: string) => MeshNode[] | undefined;

declare global {
  interface Window {
    modelNodes?: ReadNodes;
  }
}

export function hitKey(id: number | string) {
  return typeof id === 'number' ? 'source:' + id : 'model:' + id;
}

function add(tree: Tree, item: Omit<ModelBranch, 'children' | 'sourceIds'>) {
  const branch: ModelBranch = { ...item, children: [], sourceIds: [] };
  tree.set(item.key, branch);
  if (item.parent) tree.get(item.parent)!.children.push(item.key);
  return branch;
}

const SEMANTIC_GROUP_RULES: Array<[RegExp, string]> = [
  [/(绿植|花盆|盆栽|树冠|叶片|枝干|植物|plant|pot|foliage)/i, '绿植盆栽'],
  [/(台灯|桌灯|床头灯|desk.?lamp|table.?lamp)/i, '台灯'],
  [/(吊灯|吊杆|chandelier|pendant)/i, '吊灯'],
  [/(筒灯|射灯|顶灯|舞台灯|聚光灯|spotlight|downlight)/i, '顶灯照明'],
  [/(大屏幕|大屏|电视|屏幕|显示器|screen|tv|monitor)/i, '大屏幕 / 电视'],
  [/(按铃|铜铃|bell)/i, '前台按铃'],
  [/(前台|吧台|柜台|reception|counter)/i, '前台柜台'],
  [/(床头柜|nightstand)/i, '床头柜'],
  [/(床架|床头板|床垫|棉被|被子|枕头|bed|pillow|mattress|duvet)/i, '双人床'],
  [/(矮柜|边柜|电视柜|衣柜|书柜|柜门|柜体|cabinet|wardrobe)/i, '收纳柜'],
  [/(空调|导风板|温度屏|aircon|ac)/i, '空调'],
  [/(窗框|窗景|窗户|纱帘|窗帘|window|curtain)/i, '窗户与窗帘'],
  [/(大门|房门|门框|门把手|door)/i, '门体'],
  [/(马桶|toilet)/i, '马桶'],
  [/(淋浴|花洒|shower)/i, '淋浴花洒'],
  [/(洗手台|陶瓷盆|龙头|梳妆镜|镜子|sink|faucet|mirror)/i, '洗手台与镜柜'],
  [/(卫生间|隔断|bathroom|partition)/i, '卫生间结构'],
  [/(底座|充电座|base|dock|stand)/i, '底座组件'],
  [/(刀头|刀网|刀片|支臂|中心钮|blade|rotor|shaver.?head)/i, '刀头组件'],
  [/(机身|腰线|控制面板|电源键|电量|颈环|body|handle|button)/i, '机身主体'],
  [/(麦克风|话筒|麦架|mic)/i, '麦克风架'],
  [/(吉他|贝斯|鼓|钢琴|音箱|音响|speaker|amp|guitar)/i, '乐器与音响'],
  [/(地板|天花板|后墙|左墙|右墙|墙面|护墙板|石材墙|舞台面|floor|ceiling|wall)/i, '空间建筑'],
];

function inferSemanticGroup(label: string): string | undefined {
  const clean = label.trim();
  if (!clean) return undefined;
  for (const [re, group] of SEMANTIC_GROUP_RULES) {
    if (re.test(clean)) return group;
  }
  return undefined;
}

function addSource(tree: Tree, source: Source) {
  const root = add(tree, { key: hitKey(0), number: 'S-00', name: source.asset?.name ?? '原建模' });
  const parts = new Map(source.parts.filter(item => item.id > 0).map(item => [item.id, item]));
  for (const { id, label } of parts.values()) {
    add(tree, { key: hitKey(id), number: 'S-' + String(id).padStart(2, '0'), name: label });
  }
  for (const { id, parent } of parts.values()) {
    const item = tree.get(hitKey(id))!;
    const seen = new Set([id]);
    let cursor = parent;
    while (cursor && parts.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      cursor = parts.get(cursor)?.parent;
    }
    item.parent = parent && parts.has(parent) && !cursor ? hitKey(parent) : root.key;
    tree.get(item.parent)!.children.push(item.key);
  }

  // 对扁平场景部件自动合成语义整体分组（如「陶瓷花盆 + 绿植主冠 + 绿植侧冠」→「绿植盆栽」），
  // 仅作用于直接挂在根节点下的无子项零件，不破坏已有的显式层级。
  const flatLeaves = root.children
    .map(k => tree.get(k)!)
    .filter(item => item && item.children.length === 0);
  if (flatLeaves.length >= 6) {
    const buckets = new Map<string, ModelBranch[]>();
    const ungrouped: ModelBranch[] = [];
    for (const leaf of flatLeaves) {
      const g = inferSemanticGroup(leaf.name);
      if (g) {
        const list = buckets.get(g) ?? [];
        list.push(leaf);
        buckets.set(g, list);
      } else {
        ungrouped.push(leaf);
      }
    }
    // 兜底：对未命中通用词典的剩余零件，按相同 2 字中文前缀自动聚组
    const prefixMap = new Map<string, ModelBranch[]>();
    for (const leaf of ungrouped) {
      const m = /^([\u4e00-\u9fa5]{2})/.exec(leaf.name);
      if (m) {
        const list = prefixMap.get(m[1]!) ?? [];
        list.push(leaf);
        prefixMap.set(m[1]!, list);
      }
    }
    for (const [prefix, list] of prefixMap.entries()) {
      if (list.length >= 2 && !buckets.has(prefix)) buckets.set(prefix, list);
    }

    let groupSeq = 1;
    const groupedKeyToGroup = new Map<string, ModelBranch>();
    for (const [groupName, members] of buckets.entries()) {
      if (members.length < 2) continue;
      const gKey = 'group:' + groupName;
      const groupBranch: ModelBranch = {
        key: gKey,
        number: 'G-' + String(groupSeq++).padStart(2, '0'),
        name: groupName,
        parent: root.key,
        children: members.map(m => m.key),
        sourceIds: [],
      };
      tree.set(gKey, groupBranch);
      for (const m of members) {
        m.parent = gKey;
        groupedKeyToGroup.set(m.key, groupBranch);
      }
    }
    if (groupedKeyToGroup.size > 0) {
      const nextRootChildren: string[] = [];
      const emitted = new Set<string>();
      for (const childKey of root.children) {
        const grp = groupedKeyToGroup.get(childKey);
        if (grp) {
          if (!emitted.has(grp.key)) {
            emitted.add(grp.key);
            nextRootChildren.push(grp.key);
          }
        } else {
          nextRootChildren.push(childKey);
        }
      }
      root.children = nextRootChildren;
    }
  }

  for (const { id } of parts.values()) {
    let item: ModelBranch | undefined = tree.get(hitKey(id));
    while (item) {
      item.sourceIds.push(id);
      item = item.parent ? tree.get(item.parent) : undefined;
    }
  }
}

/** 返回从根到当前节点的层级路径，供面包屑展示与 1 键跳转。 */
export function branchPath(tree: Tree, key?: string): ModelBranch[] {
  if (!key) return [];
  const path: ModelBranch[] = [];
  const seen = new Set<string>();
  let cursor = tree.get(key);
  while (cursor && !seen.has(cursor.key)) {
    seen.add(cursor.key);
    path.push(cursor);
    cursor = cursor.parent ? tree.get(cursor.parent) : undefined;
  }
  return path.reverse();
}

/** 将子部件提升到其顶层整体对象（位于整场景根节点的直接子级），实现「先选整体、再逐级下钻」。 */
export function wholeObjectKey(tree: Tree, key: string): string {
  const rootKey = hitKey(0);
  const path = branchPath(tree, key);
  if (path.length >= 2 && path[0]!.key === rootKey) {
    return path[1]!.key;
  }
  return key;
}

// 声明式部件没有持久编号。用部件自身的几何信息做键，删除同级前一项不改变它的编号。
function partCode(part: ModelPart) {
  let h = 2166136261;
  for (const c of JSON.stringify([part.name, part.shape, part.position, part.size, part.rotation])) {
    h = Math.imul(h ^ c.codePointAt(0)!, 16777619);
  }
  return (h >>> 0).toString(36).toUpperCase();
}

function addImport(tree: Tree, clip: ModelClip, root: ModelBranch, readNodes?: ReadNodes) {
  const { base, parts } = clip.asset.spec;
  if (!base) return;
  const nodes = readNodes?.(base.src);
  const top = parts.length ? add(tree, {
    key: root.key + '/base', parent: root.key, clipId: clip.id, name: '导入基模', number: 'GLB', part: 'base',
  }) : root;
  if (!nodes) return;
  const hidden = new Set(base.nodes?.filter(n => n.hidden).map(n => n.node));
  const rows = new Map(nodes.map(n => [n.node, n]));
  const visible = new Set<number>();
  for (const leaf of nodes) {
    if (!leaf.mesh) continue;
    const chain: number[] = [];
    let node: MeshNode | undefined = leaf;
    while (node && !hidden.has(node.node)) {
      chain.push(node.node);
      node = node.parent === undefined ? undefined : rows.get(node.parent);
    }
    if (!node) for (const id of chain) visible.add(id);
  }
  if (visible.size === 1 && !base.nodes?.length) return;
  const key = (id: number) => top.key + '/node:' + id;
  for (const { node, name, parent, mesh } of nodes) {
    if (!visible.has(node)) continue;
    add(tree, {
      key: key(node), parent: parent === undefined ? top.key : key(parent), clipId: clip.id,
      name, number: 'N-' + node, part: 'node:' + node, mesh,
    });
  }
}

export function modelTree(shot: Shot, atlas?: Source, readNodes = globalThis.window?.modelNodes): Tree {
  const tree: Tree = new Map();
  if (atlas?.parts.length) addSource(tree, atlas);
  for (const clip of shot.models3d ?? []) {
    const root = add(tree, {
      key: hitKey(clip.id), number: 'M-' + clip.id.slice(0, 8), name: clip.label || clip.asset.name, clipId: clip.id,
    });
    addImport(tree, clip, root, readNodes);
    const spec = clip.asset.spec;
    spec.parts.forEach((part, i) => {
      const code = partCode(part);
      let suffix = code;
      for (let n = 2; tree.has(root.key + '/' + suffix); n++) suffix = code + '-' + n;
      add(tree, {
        key: root.key + '/' + suffix, parent: root.key, clipId: clip.id,
        number: 'P-' + suffix, name: part.name, part: 'part:' + i,
      });
    });
  }
  return tree;
}

function withoutPart(clip: ModelClip, tree: Tree, branch: ModelBranch) {
  const { base, parts } = clip.asset.spec;
  const [kind, index] = branch.part!.split(':');
  if (kind === 'part') return { base, parts: parts.filter((_, i) => i !== Number(index)) };
  if (kind === 'base') return { parts };
  if (!base || kind !== 'node') throw new Error('部件已失效，请重新框选');
  const node = Number(index);
  const hidden = [...base.nodes ?? []].filter(n => n.node !== node);
  const remaining = [...tree.values()].some(item => {
    if (item.clipId !== clip.id || !item.mesh) return false;
    let cursor: ModelBranch | undefined = item;
    while (cursor) {
      if (cursor.key === branch.key) return false;
      cursor = cursor.parent ? tree.get(cursor.parent) : undefined;
    }
    return true;
  });
  if (!remaining) return { parts };
  if (hidden.length >= 32) throw new Error('基模已达到 32 个部件调整上限');
  return { parts, base: { ...base, nodes: [...hidden, { node, hidden: true }] } };
}

export function removeBranch(project: Project, shot: Shot, branch: ModelBranch, readNodes?: ReadNodes): Project {
  const tree = modelTree(shot, undefined, readNodes);
  const current = tree.get(branch.key);
  const clip = shot.models3d?.find(c => c.id === current?.clipId);
  if (!current || !clip || !project.shots.includes(shot)) throw new Error('模型已变更，请重新框选');
  const spec = current.part ? withoutPart(clip, tree, current) : undefined;
  if (!spec || (!spec.base && !spec.parts.length)) {
    return withModels(project, shot, shot.models3d!.filter(model => model.id !== clip.id));
  }
  return patchModel(project, shot, clip.id, { asset: { ...clip.asset, spec } });
}
