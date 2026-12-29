import {
  actionGroupLabels, actionGroups, actionPresets, addedObjectLabels,
  type AddedKind, type ObjectAction, type SceneItem,
} from '@vmaker/shared';

const synonyms: Partial<Record<SceneItem['kind'], string>> = {
  actor: '角色 主角 演员', bike: '单车 脚踏车 自行车', car: '轿车 小车 机动车',
  pet: '狗狗 犬 动物', reptile: '爬虫 爬行动物', birds: '动物 鸟群',
  basket: '篮子 竹篓', ribbon: '围巾 飘带 丝带', leaves: '树叶 落叶',
  lantern: '红灯笼', steam: '水汽 烟雾', box: '盒子 立方体',
};

export function objectName(item: SceneItem) {
  const number = item.id.split(':')[1];
  return item.label + (number === '1' ? '' : ' ' + number);
}

export function matchingObjects(items: SceneItem[], query: string, ranked = false) {
  const terms = query.trim().toLowerCase().split(/\s+/);
  const priority = (o: SceneItem) => o.kind === 'line' || o.kind === 'box' ? 2 : o.bounds ? 0 : 1;
  const matches = items.filter(item => {
    const group = actionGroups[item.kind];
    const text = [objectName(item), item.id, group, actionGroupLabels[group], synonyms[item.kind]].join(' ').toLowerCase();
    return terms.every(term => text.includes(term));
  });
  return ranked ? matches : matches.sort((a, b) => priority(a) - priority(b));
}

export function commonPresets(items: SceneItem[]) {
  const group = actionGroups[items[0]?.kind];
  return items.length && items.every(o => actionGroups[o.kind] === group) ? actionPresets[group] : [];
}

export function actionLabel(action: ObjectAction) {
  return Object.values(actionPresets).flat().find(p => p.name === action.name)?.label ?? '自定义';
}

export function newSceneObject(kind: AddedKind, items: SceneItem[]): SceneItem {
  const used = new Set(items.map(o => o.id));
  for (let i = 1; i <= 4; i++) {
    const id = kind + ':' + i;
    if (!used.has(id)) return { id, kind, label: addedObjectLabels[kind] };
  }
  throw new Error('每种对象最多 4 个。所选片段没有空余的' + addedObjectLabels[kind] + '编号，请减少片段再试。');
}
