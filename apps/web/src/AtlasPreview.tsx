import { useId, useState } from 'react';
import type { PanoramaLayout } from './characterDesign';

export type Rect = { x: number; y: number; w: number; h: number };
export type Group = { id: string; row: string; label: string; rect: Rect };

const atlasCols = 18;
const atlasRows = 7;

function atlasGroup(row: number, from: number, to: number, label: string, id: string): Group {
  return {
    id, row: '第 ' + row + ' 行', label,
    rect: {
      x: (from - 1) / atlasCols,
      y: (row - 1) / atlasRows,
      w: (to - from + 1) / atlasCols,
      h: 1 / atlasRows,
    },
  };
}

const atlas126Groups: Group[] = [
  atlasGroup(1, 1, 3, '主装 · 全身正侧背（第 1–3 格）', 'a-r1-turn'),
  atlasGroup(1, 4, 9, '面部六向（第 4–9 格）', 'a-r1-face'),
  atlasGroup(1, 10, 12, '抱书慢跑（第 10–12 格）', 'a-r1-jog'),
  atlasGroup(1, 13, 18, '疾跑（第 13–18 格）', 'a-r1-sprint'),
  atlasGroup(2, 1, 3, '下蹲（第 1–3 格）', 'a-r2-crouch'),
  atlasGroup(2, 4, 6, '递物（第 4–6 格）', 'a-r2-offer'),
  atlasGroup(2, 7, 9, '书架取物（第 7–9 格）', 'a-r2-shelf'),
  atlasGroup(2, 10, 12, '桌面取物（第 10–12 格）', 'a-r2-table'),
  atlasGroup(2, 13, 15, '正面坐姿（第 13–15 格）', 'a-r2-sit-front'),
  atlasGroup(2, 16, 18, '侧面坐姿（第 16–18 格）', 'a-r2-sit-side'),
  atlasGroup(3, 1, 3, '坐地（第 1–3 格）', 'a-r3-ground'),
  atlasGroup(3, 4, 6, '撑臂（第 4–6 格）', 'a-r3-arm'),
  atlasGroup(3, 7, 9, '转腰（第 7–9 格）', 'a-r3-twist'),
  atlasGroup(3, 10, 12, '起身（第 10–12 格）', 'a-r3-rise'),
  atlasGroup(3, 13, 15, '理衣（第 13–15 格）', 'a-r3-cloth'),
  atlasGroup(3, 16, 18, '转身（第 16–18 格）', 'a-r3-turn'),
  atlasGroup(4, 1, 3, '手势 · 正面（第 1–3 格）', 'a-r4-front-1'),
  atlasGroup(4, 4, 6, '手势 · 正面（第 4–6 格）', 'a-r4-front-2'),
  atlasGroup(4, 7, 9, '手势 · 正面（第 7–9 格）', 'a-r4-front-3'),
  atlasGroup(4, 10, 12, '手势 · 侧面（第 10–12 格）', 'a-r4-side-1'),
  atlasGroup(4, 13, 15, '手势 · 侧面（第 13–15 格）', 'a-r4-side-2'),
  atlasGroup(4, 16, 18, '手势 · 侧面（第 16–18 格）', 'a-r4-side-3'),
  atlasGroup(5, 1, 3, '手臂动作 · 正面（第 1–3 格）', 'a-r5-front-1'),
  atlasGroup(5, 4, 6, '手臂动作 · 正面（第 4–6 格）', 'a-r5-front-2'),
  atlasGroup(5, 7, 9, '手臂动作 · 正面（第 7–9 格）', 'a-r5-front-3'),
  atlasGroup(5, 10, 12, '手臂动作 · 侧面（第 10–12 格）', 'a-r5-side-1'),
  atlasGroup(5, 13, 15, '手臂动作 · 侧面（第 13–15 格）', 'a-r5-side-2'),
  atlasGroup(5, 16, 18, '手臂动作 · 侧面（第 16–18 格）', 'a-r5-side-3'),
  atlasGroup(6, 1, 3, '服装 1 · 春季 · 第一套', 'a-outfit-1'),
  atlasGroup(6, 4, 6, '服装 2 · 春季 · 第二套', 'a-outfit-2'),
  atlasGroup(6, 7, 9, '服装 3 · 夏季 · 第一套', 'a-outfit-3'),
  atlasGroup(6, 10, 12, '服装 4 · 夏季 · 第二套', 'a-outfit-4'),
  atlasGroup(6, 13, 15, '服装 5 · 秋季 · 第一套', 'a-outfit-5'),
  atlasGroup(6, 16, 18, '服装 6 · 秋季 · 第二套', 'a-outfit-6'),
  atlasGroup(7, 1, 3, '服装 7 · 冬季 · 第一套', 'a-outfit-7'),
  atlasGroup(7, 4, 6, '服装 8 · 冬季 · 第二套', 'a-outfit-8'),
  atlasGroup(7, 7, 9, '服装 9 · 工作服 · 第一套', 'a-outfit-9'),
  atlasGroup(7, 10, 12, '服装 10 · 工作服 · 第二套', 'a-outfit-10'),
  atlasGroup(7, 13, 15, '服装 11 · 居家服 · 第一套', 'a-outfit-11'),
  atlasGroup(7, 16, 18, '服装 12 · 居家服 · 第二套', 'a-outfit-12'),
];

const legacyWidth = 1152;
const legacyHeight = 864;
const legacyLeft = 48;
const legacyRight = 1133;
const legacyCols = 12;
const legacyRowRanges = [
  [74, 177], [192, 261], [277, 346], [361, 432], [446, 513],
  [528, 598], [610, 681], [695, 759], [773, 844],
] as const;
const legacyCell = (legacyRight - legacyLeft) / legacyCols;

function legacyGroup(row: number, from: number, to: number, label: string, id: string): Group {
  const range: readonly [number, number] = legacyRowRanges[row - 1] ?? legacyRowRanges[0];
  return {
    id, row: '第 ' + row + ' 行', label,
    rect: {
      x: (legacyLeft + (from - 1) * legacyCell) / legacyWidth,
      y: range[0] / legacyHeight,
      w: (to - from + 1) * legacyCell / legacyWidth,
      h: (range[1] - range[0]) / legacyHeight,
    },
  };
}

const legacy108Groups: Group[] = [
  legacyGroup(1, 1, 3, '主装 · 全身正侧背（第 1–3 格）', 'l-r1-turn'),
  legacyGroup(1, 4, 9, '面部六向（第 4–9 格）', 'l-r1-face'),
  legacyGroup(1, 10, 12, '抱书慢跑（第 10–12 格）', 'l-r1-jog'),
  legacyGroup(2, 1, 6, '疾跑（第 1–6 格）', 'l-r2-sprint'),
  legacyGroup(2, 7, 9, '下蹲（第 7–9 格）', 'l-r2-crouch'),
  legacyGroup(2, 10, 12, '递物（第 10–12 格）', 'l-r2-offer'),
  legacyGroup(3, 1, 3, '书架取物（第 1–3 格）', 'l-r3-shelf'),
  legacyGroup(3, 4, 6, '桌面取物（第 4–6 格）', 'l-r3-table'),
  legacyGroup(3, 7, 9, '正面坐姿（第 7–9 格）', 'l-r3-sit-front'),
  legacyGroup(3, 10, 12, '侧面坐姿（第 10–12 格）', 'l-r3-sit-side'),
  legacyGroup(4, 1, 3, '坐地（第 1–3 格）', 'l-r4-ground'),
  legacyGroup(4, 4, 6, '撑臂（第 4–6 格）', 'l-r4-arm'),
  legacyGroup(4, 7, 9, '转腰（第 7–9 格）', 'l-r4-twist'),
  legacyGroup(4, 10, 12, '起身（第 10–12 格）', 'l-r4-rise'),
  legacyGroup(5, 1, 3, '理衣（第 1–3 格）', 'l-r5-cloth'),
  legacyGroup(5, 4, 6, '转身（第 4–6 格）', 'l-r5-turn'),
  legacyGroup(5, 7, 9, '腿部补充（第 7–9 格）', 'l-r5-legs-1'),
  legacyGroup(5, 10, 12, '腿部补充（第 10–12 格）', 'l-r5-legs-2'),
  legacyGroup(6, 1, 3, '手势 · 正面（第 1–3 格）', 'l-r6-front-1'),
  legacyGroup(6, 4, 6, '手势 · 正面（第 4–6 格）', 'l-r6-front-2'),
  legacyGroup(6, 7, 9, '手势 · 正面（第 7–9 格）', 'l-r6-front-3'),
  legacyGroup(6, 10, 12, '手势 · 正面（第 10–12 格）', 'l-r6-front-4'),
  legacyGroup(7, 1, 3, '手势 · 侧面（第 1–3 格）', 'l-r7-side-1'),
  legacyGroup(7, 4, 6, '手势 · 侧面（第 4–6 格）', 'l-r7-side-2'),
  legacyGroup(7, 7, 9, '手势 · 侧面（第 7–9 格）', 'l-r7-side-3'),
  legacyGroup(7, 10, 12, '手势 · 侧面（第 10–12 格）', 'l-r7-side-4'),
  legacyGroup(8, 1, 3, '手臂动作（第 1–3 格）', 'l-r8-arm-1'),
  legacyGroup(8, 4, 6, '手臂动作（第 4–6 格）', 'l-r8-arm-2'),
  legacyGroup(8, 7, 9, '手臂动作（第 7–9 格）', 'l-r8-arm-3'),
  legacyGroup(8, 10, 12, '手臂动作（第 10–12 格）', 'l-r8-arm-4'),
  legacyGroup(9, 1, 3, '服装 1（第 1–3 格）', 'l-outfit-1'),
  legacyGroup(9, 4, 6, '服装 2（第 4–6 格）', 'l-outfit-2'),
  legacyGroup(9, 7, 9, '服装 3（第 7–9 格）', 'l-outfit-3'),
  legacyGroup(9, 10, 12, '服装 4（第 10–12 格）', 'l-outfit-4'),
];

export function groupsFor(layout?: PanoramaLayout) {
  return layout === 'atlas126' ? atlas126Groups : layout === 'legacy108' ? legacy108Groups : [];
}

export function AtlasViewer({ src, width, height, layout, alt }: {
  src: string; width: number; height: number; layout?: PanoramaLayout; alt: string;
}) {
  const uid = useId();
  const [chosen, setChosen] = useState('');
  const groups = groupsFor(layout);
  const group = groups.find(item => item.id === chosen) ?? groups[0];
  const rows = Array.from(new Set(groups.map(item => item.row)));
  const safeWidth = width > 0 ? width : 1;
  const safeHeight = height > 0 ? height : 1;
  const ratio = safeWidth / safeHeight;
  return <figure className="atlasViewer">
    <a className="atlasFull" href={src} target="_blank" rel="noreferrer" style={{
      aspectRatio: safeWidth + ' / ' + safeHeight,
      inlineSize: 'calc(var(--atlas-max-block) * ' + ratio + ')',
    }}>
      <img src={src} width={safeWidth} height={safeHeight} alt={alt} />
      {group && <span className="atlasSample" aria-hidden="true" style={{
        left: group.rect.x * 100 + '%',
        top: group.rect.y * 100 + '%',
        width: group.rect.w * 100 + '%',
        height: group.rect.h * 100 + '%',
      }} />}
    </a>
    {group && <details className="atlasDetails">
      <summary>放大检查分组</summary>
      <div className="atlasInspect">
        <label htmlFor={uid + 'group'}>分组</label>
        <select id={uid + 'group'} name="group" value={group.id} onChange={event => setChosen(event.target.value)}>
          {rows.map(row => <optgroup key={row} label={row}>
            {groups.filter(item => item.row === row).map(item =>
              <option key={item.id} value={item.id}>{item.label}</option>)}
          </optgroup>)}
        </select>
        <div className="atlasZoom" style={{ aspectRatio: String(group.rect.w * safeWidth) + ' / ' + String(group.rect.h * safeHeight) }}>
          <img src={src} alt="" style={{
            width: 100 / group.rect.w + '%',
            left: -group.rect.x / group.rect.w * 100 + '%',
            top: -group.rect.y / group.rect.h * 100 + '%',
          }} />
        </div>
        <p className="atlasCaption">白框为取样区：{group.label}（{group.row}）</p>
      </div>
    </details>}
  </figure>;
}
