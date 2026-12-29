import { useEffect, useMemo, useRef, useState } from 'react';
import { FPS, type Project } from '@vmaker/shared';
import { rpc } from './rpc';
import { measure, modelLabel, stages, statuses } from './usage';
import { calendar, dayKey, groupBy, isText, requestParts, summarize, textParts, tokenTotal, usageRows, type UsageProject, type UsageRow } from './usageStats';
import './UsageDashboard.css';

export function UsageDashboard({ project, onCurrent }: { project: Project; onCurrent: () => void }) {
  const [projects, setProjects] = useState<UsageProject[]>();
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(false);
    rpc<{ projects: UsageProject[] }>('usage.overview', {}, { signal: controller.signal })
      .then(data => setProjects(data.projects))
      .catch(() => { if (!controller.signal.aborted) setError(true); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [reload, project.id]);

  return <div className="view usageDashboard" aria-busy={loading}>
    <div className="ud-body">
      <header className="ud-row">
        <h1>用量日历</h1>
        <div className="ud-row">
          <button onClick={() => setReload(reload + 1)} disabled={loading}>{loading ? '读取中…' : '刷新'}</button>
          <button className="minor" title={project.name} onClick={onCurrent}>当前项目费用</button>
        </div>
      </header>
      {error && <p role="alert">用量读取失败，请刷新重试。{projects && '下方保留上次的记录。'}</p>}
      {projects && <Overview projects={projects} currentId={project.id} />}
    </div>
  </div>;
}

const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const stageNames = { ...stages, image: '生图', music: '音乐', voice: '配音' };
const exact = (n?: number) => n === undefined ? '未记录' : number.format(n);
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const dateLabel = (day: string) => day.slice(5, 7) + ' 月 ' + day.slice(8) + ' 日';
type DayInfo = ReturnType<typeof summarize> & { day: string; count: number };
type Selection = { selected: string; choose: (day: string) => void };

function Overview({ projects, currentId }: { projects: UsageProject[]; currentId: string }) {
  const rows = useMemo(() => usageRows(projects), [projects]);
  const today = dayKey(new Date());
  const thisMonth = today.slice(0, 7);
  const [month, setMonth] = useState(rows[0]?.day.slice(0, 7) ?? thisMonth);
  const [selected, setSelected] = useState('');
  const [model, setModel] = useState('');
  const history = useRef<HTMLDivElement>(null);
  const changeMonth = (next: string) => { setMonth(next); setSelected(''); };
  const choose = (day: string) => setSelected(selected === day ? '' : day);
  const drillDown = (day: string) => {
    choose(day);
    if (selected !== day) requestAnimationFrame(() => history.current?.scrollIntoView({ block: 'start' }));
  };

  const cal = calendar(month);
  const failed = projects.filter(p => p.unavailable);
  const monthRows = rows.filter(row => row.day.startsWith(month));
  const filtered = model ? monthRows.filter(row => row.entry.model === model) : monthRows;
  const byDay = groupBy(filtered, row => row.day);
  const days = cal.days.map(day => {
    const records = byDay.get(day) ?? [];
    return { day, count: records.length, ...summarize(records) };
  });
  const max = Math.max(1, ...days.map(day => day.count));
  const visible = selected ? byDay.get(selected) ?? [] : filtered;
  const range = selected ? dateLabel(selected) : Number(month.slice(5)) + ' 月整月';
  const models = Array.from(groupBy(monthRows, row => row.entry.model)).sort((a, b) => b[1].length - a[1].length);
  const options = <><option value="">全部模型</option>
    {Array.from(new Set(rows.map(row => row.entry.model)), name => <option key={name} value={name}>{modelLabel(name)}</option>)}
  </>;

  return <>
    {failed.length > 0 && <p className="ud-warning" role="status">
      {failed.map(p => p.name).join('、')} 有回执无法读取，以下仅统计可读记录。
    </p>}
    <div className="ud-grid">
      <section className="ud-card ud-month">
        <div className="ud-row">
          <h2>{month.slice(0, 4)} 年 {Number(month.slice(5))} 月</h2>
          <div className="ud-nav">
            <button onClick={() => changeMonth(cal.prev)} aria-label="上个月">‹</button>
            <button onClick={() => changeMonth(thisMonth)}>本月</button>
            <button onClick={() => changeMonth(cal.next)} disabled={month >= thisMonth} aria-label="下个月">›</button>
          </div>
        </div>
        <div className="ud-days" role="group" aria-label="选择用量日期">
          {'一二三四五六日'.split('').map(d => <span key={d}>{d}</span>)}
          {days.map(({ day, count, known, total, missing }, i) => {
            const label = `${dateLabel(day)} · ${count} 次请求` +
              (known ? ` · 文本${missing ? '小计' : ''} ${exact(total)} 词元` : '');
            return <button key={day} data-day={day} aria-pressed={selected === day} aria-label={label}
              title={label} aria-current={day === today ? 'date' : undefined} disabled={!count && day > today}
              style={i === 0 ? { gridColumnStart: cal.offset + 1 } : undefined}
              data-heat={Math.ceil(count / max * 4)} onClick={() => choose(day)}>
              {i + 1}{count > 0 && <small>{compact.format(count)} 次</small>}
            </button>;
          })}
        </div>
        <div className="ud-row ud-note">
          <span>{byDay.size} 天有请求 · 本机时间</span>
          <span className="ud-heat">少{[0, 1, 2, 3, 4].map(i => <i key={i} data-heat={i} />)}多</span>
        </div>
      </section>
      <section className="ud-card ud-summary">
        <div className="ud-row">
          <h2>{range} · 用量概览</h2>
          <select aria-label="筛选模型" value={model} onChange={e => setModel(e.target.value)}>{options}</select>
        </div>
        <Metrics rows={visible} />
        <div className="ud-row ud-note">
          <h3>{Number(month.slice(5))} 月模型排行</h3>
          {model ? <button className="ud-link" onClick={() => setModel('')}>全部模型</button> :
            <span>按请求次数 · {models.length} 个模型</span>}
        </div>
        <div className="ud-rank">
          {models.length === 0 && <p>这个月没有请求</p>}
          {models.map(([name, entries]) => {
            const { total, known, missing } = summarize(entries);
            return <button key={name} aria-pressed={model === name} onClick={() => setModel(model === name ? '' : name)}>
              <span title={modelLabel(name)}>{modelLabel(name)}</span><i><b style={{ width: `${entries.length / models[0][1].length * 100}%` }} /></i>
              <small>{known > 0 && `${missing ? '小计 ' : ''}${compact.format(total)} 词元 · `}{entries.length} 次</small>
            </button>;
          })}
        </div>
      </section>
    </div>
    <DailyChart days={days} selected={selected} choose={drillDown} allModels={!model}>
      <select aria-label="每日用量模型" value={model} onChange={e => setModel(e.target.value)}>{options}</select>
    </DailyChart>
    <div ref={history} className="ud-anchor">
      <History rows={visible} currentId={currentId} range={range} model={model} selected={selected}
        clear={() => { setSelected(''); setModel(''); }} />
    </div>
  </>;
}

function Metrics({ rows }: { rows: UsageRow[] }) {
  const text = rows.map(row => row.entry).filter(isText);
  const { requests } = summarize(rows);
  const reasoning = text.filter(entry => entry.reasoning !== undefined);
  const metrics = [
    ...(['total', 'input', 'cached', 'output'] as const).map((key, index) => {
      const { value, complete } = measure(text, key);
      return { label: ['文本词元', '输入', '其中缓存', '输出'][index], value, complete };
    }),
    { label: '其中推理', value: reasoning.length ? reasoning.reduce((acc, e) => acc + e.reasoning!, 0) : undefined,
      complete: reasoning.length === text.length },
    { label: '请求次数', value: rows.length, complete: true },
  ];
  return <>
    <dl className="ud-metrics">
      {metrics.map(({ label, value, complete }) => <div key={label}>
        <dt>{label}{!complete && value !== undefined && ' · 小计'}</dt>
        <dd title={exact(value)}>{value === undefined ? <small>{text.length ? '未记录' : '—'}</small>
          : value >= 1e7 ? compact.format(value) : exact(value)}</dd>
      </div>)}
    </dl>
    <div className="ud-media">{requests.map((count, i) => <span key={i}>{requestParts[i]} {count} 次</span>)}</div>
  </>;
}

type ChartProps = Selection & { days: DayInfo[]; allModels: boolean; children: React.ReactNode };

function DailyChart({ days, selected, choose, children, allModels }: ChartProps) {
  const hasTokens = days.some(d => d.known);
  const onlyTotals = days.some(d => d.total) && days.every(d => d.total === d.tokens[4]);
  const [chosen, setChosen] = useState<'tokens' | 'requests' | 'models'>();
  const text = hasTokens && chosen !== 'requests';
  const byModel = text && allModels && (chosen === 'models' || (!chosen && onlyTotals));
  const labels = byModel ? [...new Set(days.flatMap(day => [...day.modelTokens.keys()]))] :
    text ? textParts : requestParts;
  const color = (index: number) => byModel ? { background: ['#58cfae', '#679df0', '#f0b154', '#bd8bf0'][index] ??
    `hsl(${index * 137.5 % 360} 68% 66%)` } : {};
  const missing = days.reduce((n, d) => n + d.missing, 0);
  const max = Math.max(1, ...days.map(d => text ? d.total : d.count));

  return <section className="ud-card ud-chart">
    <div className="ud-row">
      <div className="ud-row"><h2>每日用量</h2>{children}</div>
      <div className="ud-switch" role="group" aria-label="每日统计单位">
        <button disabled={!hasTokens || !allModels} aria-pressed={byModel} onClick={() => setChosen('models')}>按模型</button>
        <button disabled={!hasTokens} aria-pressed={text && !byModel} onClick={() => setChosen('tokens')}>词元构成</button>
        <button aria-pressed={!text} onClick={() => setChosen('requests')}>请求次数</button>
      </div>
    </div>
    <div className="ud-row ud-note">
      <div className="ud-keys">{labels.map((name, i) => <span key={name}><i data-part={i} style={color(i)} />{name}</span>)}</div>
      {selected ? <button className="ud-link" onClick={() => choose(selected)}>{dateLabel(selected)} · 查看整月</button>
        : <span>点击柱子查看当天项目</span>}
    </div>
    <div className="ud-bars" role="group" aria-label="每日用量柱状图">
      {days.map(({ day, count, total, known, missing, ...values }) => {
        const sum = text ? total : count;
        const parts = byModel ? labels.map(name => values.modelTokens.get(name) ?? 0) :
          text ? values.tokens : values.requests;
        const amount = text && !known ? (missing ? '未记录' : '无文本') :
          `${text && missing ? '小计 ' : ''}${exact(sum)} ${text ? '词元' : '次'}`;
        const details = parts.map((part, i) => part > 0 ? `${labels[i]} ${exact(part)}` : '').filter(Boolean);
        const title = `${dateLabel(day)} · ${count ? amount : '无请求'}`;
        return <button key={day} data-day={day} aria-pressed={selected === day} onClick={() => choose(day)}
          aria-label={[title, ...details].join('，')} disabled={count === 0}>
          <span className="ud-value" data-peak={sum === max}>{sum > 0 ? compact.format(sum) : count ? '·' : ''}</span>
          <span className="ud-stack">{parts.map((part, j) => part > 0 &&
            <i key={j} data-part={j} style={{ ...color(j), height: `${part / max * 100}%` }} />)}</span>
          <span>{day.slice(8)}</span>
          {count > 0 && <span aria-hidden="true" className="ud-tip">
            <strong>{title}</strong>
            {details.map(detail => <span key={detail}>{detail}</span>)}
            {text && missing > 0 && <span>{missing} 次未记录词元总量</span>}
            {text && <span>{count} 次请求</span>}
          </span>}
        </button>;
      })}
    </div>
    <p className="ud-note">
      {byModel ? '柱内按模型区分文本词元，选择单个模型可看词元构成。' :
        text && onlyTotals ? '回执缺少可用的分类明细，斜纹柱仅展示已知词元总量。' :
        text ? '输入未区分缓存时归入未拆分，输出扣除已记录的推理。生图、配音和音乐单独按请求统计。' :
        '每次请求独立计数，含重试、失败和取消。'}
      {missing > 0 && <span className="ud-warning">{missing} 次文本请求缺少总量。{text && '柱图仅显示已知小计。'}</span>}
    </p>
  </section>;
}

type HistoryProps = {
  rows: UsageRow[]; currentId: string; range: string; model: string; selected: string; clear: () => void;
};

function History({ rows, currentId, range, model, selected, clear }: HistoryProps) {
  const [recent, setRecent] = useState(false);
  const byProject = Array.from(groupBy(rows, row => row.projectId));
  return <section className="ud-card ud-history">
    <div className="ud-row">
      <h2>用量明细 <span>{range}{model && ' · ' + modelLabel(model)}</span></h2>
      <div className="ud-switch" role="group" aria-label="明细分组">
        <button aria-pressed={!recent} onClick={() => setRecent(false)}>按项目</button>
        <button aria-pressed={recent} onClick={() => setRecent(true)}>最近请求</button>
      </div>
    </div>
    <div className="ud-row ud-note" role="status">
      <span>{byProject.length} 个项目 · {rows.length} 次请求 · 重试单独计入</span>
      {(selected || model) && <button className="ud-link" onClick={clear}>清除筛选</button>}
    </div>
    {!rows.length ? <p className="ud-empty">这段时间没有匹配的请求</p> :
      recent ? <RequestTable rows={rows} recent /> :
        byProject.map(([id, records], i) => <ProjectRows key={selected + model + id}
          rows={records} current={id === currentId} expand={!!selected && i === 0} />)}
  </section>;
}

function ProjectRows({ rows, current, expand }: { rows: UsageRow[]; current: boolean; expand: boolean }) {
  const [open, setOpen] = useState(expand);
  const latest = rows[0];
  const { known, missing, total } = summarize(rows);
  return <div className="ud-project" data-project={latest.projectId}>
    <button aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="ud-chevron" aria-hidden="true">›</span>
      <strong>{latest.name}{current && <small>当前</small>}</strong>
      <time dateTime={latest.entry.at}>{dateTime.format(latest.stamp)}</time>
      <span>{groupBy(rows, row => row.entry.model).size} 个模型</span>
      <span>{rows.length} 次请求</span>
      <b>{known ? `${missing ? '小计 ' : ''}${exact(total)} 词元` : missing ? '词元未记录' : '仅媒体'}</b>
    </button>
    {open && <RequestTable rows={rows} />}
  </div>;
}

function RequestTable({ rows, recent = false }: { rows: UsageRow[]; recent?: boolean }) {
  const [limit, setLimit] = useState(40);
  const label = recent ? '最近请求' : rows[0].name + ' · 请求明细';
  return <>
    <div className="ud-scroll" tabIndex={0} role="region" aria-label={label}>
      <table>
        <thead><tr>
          <th scope="col">请求时间{recent && ' · 项目'}</th>
          {['模型 · 阶段', '状态', '输入', '其中缓存', '输出', '其中推理', '总量', '耗时'].map(n => <th key={n} scope="col">{n}</th>)}
        </tr></thead>
        <tbody>{rows.slice(0, limit).map(({ stamp, entry, name, projectId }) => <tr key={projectId + entry.id}>
          <th scope="row"><time dateTime={entry.at}>{dateTime.format(stamp)}</time>{recent && <small>{name}</small>}</th>
          <td>{modelLabel(entry.model)}<small>{stageNames[entry.stage]}{entry.shot && ' · 第 ' + entry.shot + ' 镜'}</small></td>
          <td data-status={entry.status}>{statuses[entry.status]}</td>
          {isText(entry) ? <>
            <td>{exact(entry.input)}</td><td>{exact(entry.cached)}</td>
            <td>{exact(entry.output)}</td><td>{exact(entry.reasoning)}</td><td>{exact(tokenTotal(entry))}</td>
          </> : entry.stage === 'image' ? <>
            <td>{exact(entry.input)}<small>含图片 {exact(entry.imageInput)}</small></td><td>—</td>
            <td>{exact(entry.output)}</td><td>—</td><td>图片词元 {exact(tokenTotal(entry))}</td>
          </> : <td colSpan={5}>
            {entry.stage === 'voice' && '计费字符 ' + exact(entry.characters) + ' · '}
            {entry.frames ? `源音频 ${exact(entry.frames / FPS)} 秒` : '源时长未记录'}
          </td>}
          <td>{entry.elapsedMs ? exact(entry.elapsedMs / 1000) + ' 秒' : '未记录'}
            {isText(entry) && entry.output !== undefined && entry.elapsedMs &&
              <small>{exact(entry.output * 1000 / entry.elapsedMs)} tok/s</small>}
          </td>
        </tr>)}</tbody>
      </table>
    </div>
    {rows.length > limit && <button className="ud-link" onClick={() => setLimit(limit + 40)}>加载更多 · 还剩 {rows.length - limit} 条</button>}
  </>;
}
