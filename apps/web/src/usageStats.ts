import type { ImageUsage, UsageEntry } from './usage';

type AudioUsage = Pick<UsageEntry, 'id' | 'at' | 'model' | 'status' | 'elapsedMs' | 'shot' | 'frames'> & {
  stage: 'voice' | 'music';
  characters?: number;
};
type TextUsage = UsageEntry & { reasoning?: number };
export type UsageProject = {
  id: string;
  name: string;
  entries: TextUsage[];
  images: ImageUsage[];
  audio: AudioUsage[];
  unavailable?: boolean;
};

type Entry = TextUsage | ImageUsage | AudioUsage;
export type UsageRow = { projectId: string; name: string; stamp: number; day: string; entry: Entry };
export const textParts = ['非缓存输入', '缓存命中', '输出', '推理', '未拆分'];
export const requestParts = ['文本', '生图', '配音', '音乐'];

function pad(number: number) {
  return String(number).padStart(2, '0');
}

/** 请求是绝对时间。按浏览器所在时区归到日历上的日期，不截取 UTC 字符串。 */
export function dayKey(date: Date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function calendar(month: string) {
  const [year, number] = month.split('-').map(Number);
  const count = new Date(year, number, 0).getDate();
  return {
    days: Array.from({ length: count }, (_, i) => month + '-' + pad(i + 1)),
    offset: (new Date(year, number - 1, 1).getDay() + 6) % 7,
    prev: dayKey(new Date(year, number - 2, 1)).slice(0, 7),
    next: dayKey(new Date(year, number, 1)).slice(0, 7),
  };
}

export function usageRows(projects: UsageProject[]) {
  return projects.flatMap(({ id, name, entries, images, audio }) =>
    [...entries, ...images, ...audio].map(entry => {
      const stamp = Date.parse(entry.at);
      return { projectId: id, name, stamp, day: dayKey(new Date(stamp)), entry };
    })
  ).sort((a, b) => b.stamp - a.stamp);
}

export function groupBy(rows: UsageRow[], key: (row: UsageRow) => string) {
  const grouped = new Map<string, UsageRow[]>();
  for (const row of rows) {
    const id = key(row);
    const group = grouped.get(id);
    if (group) group.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
}

export function tokenTotal(entry: TextUsage | ImageUsage) {
  if (entry.total !== undefined) return entry.total;
  if (entry.input === undefined || entry.output === undefined) return;
  const total = entry.input + entry.output;
  if (Number.isSafeInteger(total)) return total;
}

export function isText(entry: Entry): entry is TextUsage {
  return entry.stage !== 'voice' && entry.stage !== 'music' && entry.stage !== 'image';
}

/** 缓存和推理分别在输入、输出内。缺少拆分或分项互相矛盾时保留回执总量。 */
export function summarize(rows: UsageRow[]) {
  const tokens = [0, 0, 0, 0, 0];
  const requests = [0, 0, 0, 0];
  const modelTokens = new Map<string, number>();
  let total = 0, missing = 0;
  for (const { entry } of rows) {
    if (!isText(entry)) {
      requests[entry.stage === 'image' ? 1 : entry.stage === 'voice' ? 2 : 3]++;
      continue;
    }
    requests[0]++;
    const value = tokenTotal(entry);
    if (value === undefined) {
      missing++;
      continue;
    }
    total += value;
    modelTokens.set(entry.model, (modelTokens.get(entry.model) ?? 0) + value);
    const { input, output, cached, reasoning } = entry;
    const accounted = (input ?? cached ?? 0) + (output ?? reasoning ?? 0);
    if (accounted > value || (cached ?? 0) > (input ?? value) || (reasoning ?? 0) > (output ?? value)) {
      tokens[4] += value;
      continue;
    }
    const fresh = input !== undefined && cached !== undefined ? input - cached : 0;
    const generation = output ?? reasoning ?? 0;
    tokens[0] += fresh;
    tokens[1] += cached ?? 0;
    tokens[2] += generation - (reasoning ?? 0);
    tokens[3] += reasoning ?? 0;
    tokens[4] += value - fresh - (cached ?? 0) - generation;
  }
  return { tokens, requests, modelTokens, total, missing, known: requests[0] - missing };
}
