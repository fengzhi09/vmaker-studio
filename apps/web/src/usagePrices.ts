import { FPS, totalFrames, type Project, type ImageAsset } from '@vmaker/shared';
import { measure, usedAudio, type UsageEntry, type ImageUsage } from './usage';

const m4 = { input: 5, cached: .3, output: 20 };
const textPrices = new Map([
  ['minimax-m4', m4],
  ['minimax-m3.1-flash', { input: 1, cached: .1, output: 4 }],
]);
const speechPrices = new Map([['speech-2.8-hd', 3.5], ['speech-2.8-turbo', 2]]);
const videoPrices = [
  { name: 'Seedance 2.0', format: '标准版 · 720P', rate: 1280 * 720 * 24 / 1024 * 46 / 1e6 },
  { name: 'MiniMax-H3', format: '标准版 · 768P', rate: .5 },
];

export type Price = { low: number; high: number };

function tokenPrice({ model, input, cached, output, total }: UsageEntry): Price | undefined {
  const rates = textPrices.get(model.toLowerCase());
  if (!rates) return;
  if (input !== undefined && output !== undefined) {
    if (cached !== undefined && cached > input) return;
    const amount = (hit: number) => ((input - hit) * rates.input + hit * rates.cached + output * rates.output) / 1e6;
    return { low: amount(cached ?? input), high: amount(cached ?? 0) };
  }
  // 旧回执只有总数时保留两个极端，不能从总数推断各类 token 的实际占比。
  if (total === undefined || (input ?? cached ?? 0) + (output ?? 0) > total) return;
  return { low: total * rates.cached / 1e6, high: total * rates.output / 1e6 };
}

function requestCost(rows: UsageEntry[]) {
  const prices = rows.map(tokenPrice).filter((p): p is Price => p !== undefined);
  const cost = prices.length ? prices.reduce((a, b) => ({ low: a.low + b.low, high: a.high + b.high })) : undefined;
  return { cost, priced: prices.length, missing: rows.length - prices.length };
}

export function speechUnits(text: string) {
  let count = 0;
  for (const char of text) count += /\p{Script=Han}/u.test(char) ? 2 : 1;
  return count;
}

export function audioPrices(project: Project) {
  const rows = usedAudio(project, speechUnits);
  return (['voice', 'music', 'effect'] as const).map(kind => {
    let amount = 0, units = 0, imported = 0, unknown = 0, priced = 0;
    for (const row of rows) {
      if (row.kind !== kind) continue;
      if (row.model === 'local') {
        imported += row.clips;
        continue;
      }
      const model = row.model.toLowerCase();
      const rate = speechPrices.get(model);
      if (kind === 'voice' && rate !== undefined) {
        amount += row.characters * rate / 10000;
        units += row.characters;
      } else if (kind !== 'voice' && (model === 'music-2.6' || model === 'music-3.0')) {
        amount += row.clips;
      } else {
        unknown += row.clips;
        continue;
      }
      priced += row.clips;
    }
    return { kind, amount, units, imported, unknown, priced };
  });
}

export function trialAmount(value: string) {
  const raw = value.trim();
  if (/^(?:\d+\.?\d*|\.\d+)$/.test(raw) && Number(raw) <= Number.MAX_SAFE_INTEGER) return Number(raw);
}

function retryDuration(requests: UsageEntry[]) {
  const latest = new Set<string>();
  let count = 0, frames = 0, missing = 0;
  // 镜头顺序和时长都可能被剪辑过，只取稳定编号及各次请求当时的帧数。
  requests.sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id));
  for (const request of requests) {
    if (!request.shotId || !request.frames) missing++;
    if (!request.shotId) continue;
    if (latest.has(request.shotId)) {
      count++;
      if (request.frames) frames += request.frames;
    }
    latest.add(request.shotId);
  }
  return { count, frames, missing };
}

export function comparePrices(project: Project, entries: UsageEntry[], trial = '', includeRetries = false) {
  const frames = totalFrames(project.shots);
  const seconds = frames / FPS;
  const requests = new Map(entries.filter(e => e.stage === 'code').map(e => [e.id, e]));
  const coding = Array.from(requests.values());
  const retries = retryDuration(coding);
  const comparisonSeconds = frames && includeRetries ? (frames + retries.frames) / FPS : seconds;
  const code = requestCost(coding);
  const director = requestCost(entries.filter(e => e.stage === 'director'));
  const manual = trialAmount(trial);
  const video = manual === undefined ? code.cost : { low: manual, high: manual };
  const partial = manual === undefined && code.missing > 0;
  const withDirector = video && director.cost && {
    low: video.low + director.cost.low,
    high: video.high + director.cost.high,
  };
  const alternatives = videoPrices.map(plan => {
    const total = comparisonSeconds * plan.rate;
    const saving = video && total > 0 ? { low: total - video.high, high: total - video.low } : undefined;
    const percent = saving && saving.low === saving.high && !partial ? saving.low / total * 100 : undefined;
    return { ...plan, total, saving, percent };
  });
  return { frames, seconds, retries, comparisonSeconds, code, director, manual, video, partial, withDirector, alternatives };
}

const imageRates = new Map([
  ['minimax-h3-image', { input: 10, output: 25 }],
  ['minimax-h3-image-highspeed', { input: 20, output: 50 }],
]);

export function imagePrice(project: Project, receipts: ImageUsage[] = []) {
  const images = new Map<string, string>();
  for (const { choices, placed, draft } of project.shots) {
    for (const scene of [...choices, placed, draft]) {
      if (!('image' in scene)) continue;
      const image = scene.image as ImageAsset | undefined;
      if (image?.id) images.set(image.id, image.model.toLowerCase());
    }
  }
  let amount = 0, imported = 0, unknown = 0;
  const covered = new Map<string, number>();
  for (const row of receipts) {
    const model = row.model.toLowerCase();
    const { input, imageInput, output } = row;
    const rates = imageRates.get(model);
    if (row.status === 'ok') covered.set(model, (covered.get(model) ?? 0) + 1);
    if (model === 'image-01' || model === 'image-01-live') {
      if (row.status === 'ok') amount += .025;
      else unknown++;
    } else if (rates && input !== undefined && output !== undefined && imageInput !== undefined && imageInput <= input) {
      amount += ((input - imageInput) * 15 + imageInput * rates.input + output * rates.output) / 1e6;
    } else unknown++;
  }
  // 同一张图可同时出现在候选和上片画面。回执按请求计，未覆盖的历史图才按素材补计。
  for (const model of images.values()) {
    const available = covered.get(model) ?? 0;
    if (available) covered.set(model, available - 1);
    else if (model === 'local') imported++;
    else if (model === 'image-01' || model === 'image-01-live') amount += .025;
    else unknown++;
  }
  return { amount, imported, unknown };
}

// 本机编程请求把输出限制为 32,768。故意按完整 1M 未缓存输入再加输出，避免低估漏账。
const m4Maximum = (1_048_576 * m4.input + 32_768 * m4.output) / 1e6;

export type UsageScope = { project: Project; entries: UsageEntry[]; images: ImageUsage[] };

export function pictureCosts(project: Project, entries: UsageEntry[], images: ImageUsage[] = [],
  prices = comparePrices(project, entries)) {
  const [sd, h3] = prices.alternatives;
  const baseline = Math.min(sd.total, h3.total);
  const image = imagePrice(project, images);
  const noImages = !images.length && !image.unknown && !image.amount && !image.imported;
  const canBound = prices.partial && noImages && entries.filter(e => e.stage === 'code').every(e =>
    e.model === 'MiniMax-M4' && (tokenPrice(e) || [e.input, e.cached, e.output, e.total].every(n => n === undefined)));
  const limit = canBound && prices.video
    ? { perRequest: m4Maximum, maximum: prices.video.high + prices.code.missing * m4Maximum } : undefined;
  const diff = baseline && prices.video && (!prices.partial || limit)
    ? { low: baseline - (limit?.maximum ?? prices.video.high), high: baseline - prices.video.low } : undefined;
  return { image, limit, diff, prices };
}

export function usageSummary(project: Project, entries: UsageEntry[], images: ImageUsage[] = [], run?: UsageScope) {
  const { image, limit, diff, prices } = pictureCosts(project, entries, images);
  const [sd, h3] = prices.alternatives;
  const activity = run?.entries ?? entries;
  return {
    tokens: measure(activity, 'total'), inference: requestCost(activity),
    audio: audioPrices(run?.project ?? project), image: run ? imagePrice(run.project, run.images) : image,
    limit, excluded: prices.code.missing, retries: prices.retries,
    minutes: prices.seconds / 60, sd: sd.total, h3: h3.total, diff,
  };
}

const decimal = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function shortAmount(n: number) {
  return (n > 0 && n < .1 ? '<0.1' : decimal.format(n)) + ' 元';
}

export function minimumSaving(diff?: Price) {
  if (!diff) return '节省待核';
  if (diff.low > 0) {
    const minimum = Math.floor(diff.low * 10) / 10;
    if (minimum > 0) return '至少节省 ¥' + decimal.format(minimum);
    return diff.high < .1 ? '节省不足 0.1 元' : '节省下限不足 0.1 元';
  }
  if (diff.high < 0) return '贵了 ' + shortAmount(-diff.high) + (diff.low !== diff.high ? ' 至 ' + shortAmount(-diff.low) : '');
  return diff.low === diff.high ? '持平' : '节省待核';
}
