import { useEffect, useId, useState, type ReactNode } from 'react';
import { FPS, type Project } from '@vmaker/shared';
import { useNativeDialog } from './projectUtils';
import { rpc } from './rpc';
import { Icon } from './ui';
import { UsagePrices, UsageSummary } from './UsagePrices';
import {
  generationUsage, groupUsage, measure, metricKeys, metrics, modelLabel, parseUsage, stages, statuses, usedAudio,
  type GenerationStart, type ImageUsage, type Metric, type UsageEntry,
} from './usage';
import './UsageDialog.css';

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false });

function Value({ entries, metric }: { entries: (UsageEntry | ImageUsage)[]; metric: Metric }) {
  const { value, complete, samples } = measure(entries, metric);
  if (value === undefined) return <span className="usageUnknown">未记录</span>;
  const text = value > 0 && value < .01 ? '<0.01' : number.format(value);
  if (complete) return <>{text}</>;
  const fraction = `${samples}/${entries.length}`;
  if (metric === 'total') return <>未知<small>小计 {text} · {fraction}</small></>;
  return <>{text}<small>{metric === 'speed' ? '有效' : '小计'} {fraction}</small></>;
}

function UsageTable({ name, columns, children }: { name: string; columns: string[]; children: ReactNode }) {
  return <div className="usageScroll" tabIndex={0} role="region" aria-label={name}>
    <table aria-label={name}>
      <thead><tr>{columns.map(label => <th scope="col" key={label}>{label}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table>
  </div>;
}

const tokenColumns = metricKeys.map(key => metrics[key]);

function TokenCells({ entries }: { entries: UsageEntry[] }) {
  return <>{metricKeys.map(key => <td key={key} data-label={metrics[key]}>
    <Value entries={entries} metric={key} />
  </td>)}</>;
}

function TokenOverview({ entries }: { entries: UsageEntry[] }) {
  const [byStage, setStage] = useState(false);
  const { complete, samples } = measure(entries, 'total');
  const failed = entries.filter(e => e.status === 'error').length;
  const cancelled = entries.filter(e => e.status === 'cancelled').length;
  return <section>
    <div className="usageHeading">
      <h2>对话模型 · Token</h2>
      <p>共 {entries.length} 条记录 · 失败 {failed} 次 · 取消 {cancelled} 次</p>
    </div>
    {!complete && <p className="usageWarn">准确总量未知。{entries.length - samples} 条记录缺少总量，无法从输入和输出计算。
      {samples > 0 && '小计只含有完整总量的记录。'}</p>}
    <dl className="usageStats">{metricKeys.map(key => <div key={key}>
      <dt>{metrics[key]}</dt>
      <dd><Value entries={entries} metric={key} /></dd>
    </div>)}</dl>
    <p>输入已含缓存命中。总量取回执总数，缺失时用完整的输入加输出。每次重试单独计入。</p>
    <p>输出 tok/s 只统计同时有输出和耗时的请求，用总输出除以累计秒数。耗时含等待，不含渲染。</p>
    <div className="usageHeading">
      <h2>用量明细</h2>
      <div role="group" aria-label="用量分组">
        <button type="button" aria-pressed={!byStage} onClick={() => setStage(false)}>按模型</button>
        <button type="button" aria-pressed={byStage} onClick={() => setStage(true)}>按阶段和模型</button>
      </div>
    </div>
    <UsageTable name="用量明细" columns={[byStage ? '阶段 · 模型' : '模型', '记录数', ...tokenColumns]}>
      {groupUsage(entries, byStage).map(group => <tr key={group.name}>
        <th scope="row">{group.name}</th>
        <td data-label="记录数">{group.entries.length}</td>
        <TokenCells entries={group.entries} />
      </tr>)}
    </UsageTable>
  </section>;
}

function RequestHistory({ entries }: { entries: UsageEntry[] }) {
  return <section>
    <div className="usageHeading">
      <h2>对话模型逐次请求</h2>
      <p>最近的请求在前 · 本机时间</p>
    </div>
    <UsageTable name="逐次请求" columns={['时间 · 阶段 · 模型', '状态', ...tokenColumns, '耗时']}>
      {entries.map(e => <tr key={e.id}>
        <th scope="row">
          <time dateTime={e.at}>{time.format(new Date(e.at))}</time>
          <span>{stages[e.stage]}{e.shot && ` · 第 ${e.shot} 镜`}</span>
          <small>{modelLabel(e.model)}</small>
        </th>
        <td data-label="状态" className={e.status === 'ok' ? undefined : 'usageWarn'}>{statuses[e.status]}</td>
        <TokenCells entries={[e]} />
        <td data-label="耗时">{e.elapsedMs === undefined ? '未记录' : `${e.elapsedMs / 1000} 秒`}</td>
      </tr>)}
    </UsageTable>
  </section>;
}

function ImageHistory({ images }: { images: ImageUsage[] }) {
  return <section>
    <div className="usageHeading">
      <h2>生图请求 · {images.length} 条</h2>
      <p>输入包含图片输入，不计入对话模型总量。</p>
    </div>
    <UsageTable name="生图请求" columns={['时间 · 模型', '状态', '输入', '其中图片输入', '图片输出', '总量']}>
      {images.map(e => <tr key={e.id}>
        <th scope="row">
          <time dateTime={e.at}>{time.format(new Date(e.at))}</time>
          {modelLabel(e.model)}{e.shot && ` · 第 ${e.shot} 镜`}
        </th>
        <td data-label="状态">{statuses[e.status]}</td>
        <td data-label="输入"><Value entries={[e]} metric="input" /></td>
        <td data-label="其中图片输入">{e.imageInput === undefined ? '未记录' : number.format(e.imageInput)}</td>
        <td data-label="图片输出"><Value entries={[e]} metric="output" /></td>
        <td data-label="总量"><Value entries={[e]} metric="total" /></td>
      </tr>)}
    </UsageTable>
  </section>;
}

const kinds = { voice: '配音', music: '音乐', effect: '音效' };

function audioSource(model: string) {
  if (model === 'local') return '本机导入';
  if (model.startsWith('local:')) return '本地服务';
  if (/^mcode(?:-|:|$)/.test(model)) return 'MCODE 连接器';
  if (model.startsWith('ace-step:') || model.startsWith('minimax-compatible:')) return '自定义服务';
  return '官方 API';
}

function AudioUsage({ project }: { project: Project }) {
  const rows = usedAudio(project);
  const generated = rows.filter(row => row.model !== 'local');
  const voices = generated.filter(row => row.kind === 'voice');
  const music = generated.filter(row => row.kind === 'music');
  return <section>
    <div className="usageHeading"><h2>现用声音素材</h2><p>不计入 Token</p></div>
    {rows.length ? <>
      {(voices.length > 1 || music.length > 1) && <p>现用生成素材合计 · 配音 {voices.reduce((n, r) => n + r.clips, 0)} 段，
        {number.format(voices.reduce((n, r) => n + r.characters, 0))} 字符 · 音乐 {music.reduce((n, r) => n + r.clips, 0)} 段，
        {number.format(music.reduce((n, r) => n + r.frames, 0) / FPS)} 秒</p>}
      <UsageTable name="现用声音素材" columns={['类别 · 模型', '来源', '段数', '配音字符', '源时长']}>
        {rows.map(row => <tr key={row.kind + row.model}>
          <th scope="row">{row.model === 'mcode-music'
            ? modelLabel(row.model)
            : kinds[row.kind] + (row.model === 'local' ? '' : ' · ' + modelLabel(row.model))}</th>
          <td data-label="来源">{audioSource(row.model)}</td>
          <td data-label="段数">{row.clips}</td>
          <td data-label="配音字符">{row.kind === 'voice' ? number.format(row.characters) : '不适用'}</td>
          <td data-label="源时长">{number.format(row.frames / FPS)} 秒</td>
        </tr>)}
      </UsageTable>
      {rows.some(row => row.model === 'mcode-music' || row.model === 'mcode-speech' || row.model === 'mcode-image'
        || row.model === 'mcode' || row.model === 'mcode:')
        && <p>MCODE 连接器的模型版本由平台选择，回执可能不含模型名。</p>}
      <p>按当前工程引用的源文件去重，包含静音和待更新的素材。配音按原文计字符，时长按裁切、循环前的源文件计。段数不代表历史调用次数。</p>
    </> : <p>当前工程没有引用配音、音乐或音效。</p>}
  </section>;
}

type LoadState = { kind: 'loading' } | { kind: 'failed'; message: string } | ({ kind: 'ready' } & ReturnType<typeof parseUsage>);

function useUsage(projectId: string) {
  const [version, refresh] = useState(0);
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    rpc('usage.list', { projectId }, { signal: controller.signal })
      .then(raw => {
        if (!controller.signal.aborted) setState({ kind: 'ready', ...parseUsage(raw) });
      })
      .catch(err => {
        if (controller.signal.aborted) return;
        const message = err?.code === 'METHOD_NOT_FOUND'
          ? '当前本机服务不支持用量查询，请更新服务后刷新。'
          : '无法读取完整的用量记录，请检查本机服务后刷新。';
        setState({ kind: 'failed', message });
      });
    return () => controller.abort();
  }, [projectId, version]);
  return { state, reload: () => refresh(v => v + 1) };
}

function Summary({ project, state, generation }: { project: Project; state: LoadState; generation?: GenerationStart }) {
  const [current, setCurrent] = useState(true);
  return <div className="usageSummaryWrap" aria-live="polite">
    {state.kind === 'loading' && <p>正在读取用量…</p>}
    {state.kind === 'failed' && <p role="alert">{state.message}准确总量未知。</p>}
    {state.kind === 'ready' && <>
      {generation && <div role="group" className="usageSwitch" aria-label="统计范围">
        <button type="button" aria-pressed={current} onClick={() => setCurrent(true)}>本次生成</button>
        <button type="button" aria-pressed={!current} onClick={() => setCurrent(false)}>本工程累计</button>
      </div>}
      <UsageSummary project={project} entries={state.entries} images={state.images}
        run={generation && current ? generationUsage(project, state, generation) : undefined} />
      {generation && current && <p>统计本次开始后的模型请求及新增声音素材。画面比价按全片累计费用计算。</p>}
    </>}
  </div>;
}

export function CompletedUsage({ project, generation }: { project: Project; generation?: GenerationStart }) {
  const { state, reload } = useUsage(project.id);
  return <>
    <Summary project={project} state={state} generation={generation} />
    {state.kind === 'failed' && <button type="button" className="minor" onClick={reload}>重新读取用量</button>}
  </>;
}

export function UsageDialog({ project, close }: { project: Project; close: () => void }) {
  const ref = useNativeDialog(close);
  const heading = useId();
  const { state, reload } = useUsage(project.id);
  return <dialog className="usageDialog" ref={ref} aria-labelledby={heading}>
    <header>
      <h1 id={heading}>工程用量 · {project.name}</h1>
      <button type="button" className="minor" disabled={state.kind === 'loading'}
        onClick={reload}>刷新</button>
      <button type="button" className="icon" aria-label="关闭用量" autoFocus onClick={() => ref.current?.close()}>
        <Icon name="close" />
      </button>
    </header>
    <Summary project={project} state={state} />
    {state.kind === 'ready' && (state.entries.length
      ? <TokenOverview entries={state.entries} />
      : <p role="status">本工程暂无对话模型回执，准确总量未知。</p>)}
    <AudioUsage project={project} />
    {state.kind === 'ready' && <UsagePrices project={project} entries={state.entries} images={state.images} />}
    {state.kind === 'ready' && state.entries.length > 0 && <RequestHistory entries={state.entries} />}
    {state.kind === 'ready' && state.images.length > 0 && <ImageHistory images={state.images} />}
    <p className="usageFoot">仅统计本机留存的本工程记录。旧版本未记录的请求无法追溯。图片生成不计入对话模型用量。</p>
  </dialog>;
}
