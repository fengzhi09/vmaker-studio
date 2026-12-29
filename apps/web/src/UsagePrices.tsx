import { useId, useState } from 'react';
import { FPS, type Project } from '@vmaker/shared';
import type { UsageEntry, ImageUsage } from './usage';
import { audioPrices, comparePrices, minimumSaving, pictureCosts, shortAmount, usageSummary, type Price, type UsageScope } from './usagePrices';
import './UsagePrices.css';

const duration = (frames: number) => (frames / FPS).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' 秒';

function retryText({ count, frames, missing }: ReturnType<typeof comparePrices>['retries']) {
  if (count === 0) return missing ? '重试时长待核' : '';
  const extra = frames ? '+' + duration(frames) : '时长待核';
  return '重试 ' + count + ' 次 ' + extra + (missing && frames ? '（已知）' : '');
}

const audioLabels = { voice: '配音', music: '音乐', effect: '音效' };
const amount = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });

function money(value: number) {
  return value > 0 && value < .0001 ? '不足 ¥0.0001' : '¥' + amount.format(value);
}

function cost(price?: Price) {
  if (!price) return '未知';
  return price.low === price.high ? money(price.low) : money(price.low) + ' 至 ' + money(price.high);
}

function difference(saving?: Price, percent?: number) {
  if (!saving) return '无法计算';
  const { low, high } = saving;
  if (!low && !high) return '持平';
  const ratio = percent === undefined ? '' : '（' + Math.abs(percent).toFixed(2) + '%）';
  if (low >= 0) return '省 ' + cost(saving) + ratio;
  if (high <= 0) return '贵了 ' + cost({ low: -high, high: -low }) + ratio;
  return '贵了 ' + money(-low) + ' 至省 ' + money(high);
}

function AudioCosts({ project }: { project: Project }) {
  return <>
    <div className="usageHeading"><h3>声音费用另计</h3><p>现用源文件去重，不计入画面节省</p></div>
    <dl className="priceAudio">{audioPrices(project).map(({ kind, amount, units, imported, unknown, priced }) =>
      <div key={kind}>
        <dt>{audioLabels[kind]}</dt>
        <dd>
          {priced > 0 && <>{unknown > 0 && '已知 '}{money(amount)}<small>{units ? units + ' 个计费字符' : priced + ' 首'}</small></>}
          {imported > 0 && <small>{imported} 段导入，无平台生成费</small>}
          {unknown > 0 && <small className="usageWarn">{unknown} 段暂无报价</small>}
          {!priced && !imported && !unknown && '未使用'}
        </dd>
      </div>)}</dl>
  </>;
}

type Props = { project: Project; entries: UsageEntry[]; images?: ImageUsage[] };

export function UsagePrices(props: Props) {
  return <PriceTrial key={props.project.id} {...props} />;
}

function PriceTrial({ project, entries, images }: Props) {
  const [includeRetries, setIncludeRetries] = useState(false);
  const id = useId();
  const [trial, setTrial] = useState('');
  const [edited, setEdited] = useState(false);
  const prices = comparePrices(project, entries, trial, includeRetries);
  const { frames, retries, code, director, manual, video, partial, withDirector, alternatives } = prices;
  const { image: pictures, limit, diff } = pictureCosts(project, entries, images, prices);
  const invalid = edited && !!trial.trim() && manual === undefined;
  const range = video && video.low !== video.high;
  const qualifier = manual !== undefined ? '按填写金额' : partial ? '仅已知记录' : range ? '理论区间' : '按回执估算';
  return <section className="usagePrices">
    <div className="usageHeading">
      <h2 id={id}>仅生产画面，能省多少钱？</h2>
      <p className="priceDuration">
        <span>{frames} 帧 ÷ {FPS} 帧/秒 · 成片 {duration(frames)}</span>
        {retries.count > 0 && <span>{retryText(retries)}</span>}
      </p>
    </div>
    {frames === 0 ? <p>还没有成片时长，暂不比价。</p> : <>
      {retries.frames > 0 && <div className="priceRetries">
        <label htmlFor={id + '-retries'}>
          <input type="checkbox" id={id + '-retries'} name="includeRetries" checked={includeRetries}
            aria-describedby={id + '-scope'} onChange={e => setIncludeRetries(e.target.checked)} />
          含{retries.missing > 0 && '已知'}重试 {duration(frames + retries.frames)}
        </label>
        <small id={id + '-scope'}>仅影响本栏比价，含失败与手动重做。vmaker 费用不重复计入。</small>
      </div>}
      {retries.missing > 0 && <p className="usageWarn">{retries.missing} 条编程记录缺镜头标识或请求帧数，重试时长可能不完整。</p>}
      <div className="priceLead">
        <span>vmaker 画面 API 费</span>
        <strong>{cost(video)}</strong>
        <span>{video ? qualifier : '没有可计价的动画编程回执'}</span>
      </div>
      {manual === undefined && <>
        {range && <p className="usageWarn">用量拆分不全，仅能给出理论区间。只有总量时，下限按全部缓存读取，上限按全部输出。</p>}
        {partial && <p className="usageWarn">仅含 {code.priced} 次可计价请求。另有 {code.missing} 次缺用量或报价，未计入费用和差额，实际节省未知。</p>}
        {!video && <p>没有账单不能按免费生成计算。导入素材、图片和本机渲染成本不在比较范围内。</p>}
      </>}
      <div className="usageScroll" tabIndex={0} role="region" aria-labelledby={id}>
        <table aria-label="同等时长文生视频价格对比">
          <thead><tr><th scope="col">文生视频</th><th scope="col">每秒单价</th>
            <th scope="col">同等时长总价</th><th scope="col">vmaker 差额{video && ' · ' + qualifier}</th></tr></thead>
          <tbody>{alternatives.map(plan => <tr key={plan.name}>
            <th scope="row">{plan.name}<small>{plan.format}</small></th>
            <td data-label="每秒单价">{money(plan.rate)}</td>
            <td data-label="同等时长总价">{money(plan.total)}</td>
            <td data-label="vmaker 差额"><strong className={plan.saving && plan.saving.low >= 0 ? 'priceSaving' : undefined}>
              {difference(plan.saving, plan.percent)}
            </strong></td>
          </tr>)}</tbody>
        </table>
      </div>
      {limit && manual === undefined && <p className="priceLimit">
        <strong>按限额试算，画面{minimumSaving(diff)}。</strong>
        将缺回执的 {code.missing} 次本机 M4 编程请求，每次都按 1,048,576 个未缓存输入词元和 32,768 个输出词元（含思考）计算。
        每次按 ¥{limit.perRequest} 预留，连同已知费用上限共 ¥{limit.maximum.toFixed(5)}。差额取两种文生视频报价中较低的一项，实际账单待核。
      </p>}
      <div className="priceTrial">
        <label htmlFor={id + '-bill'}>实际画面 API 总费（元，选填）</label>
        <input id={id + '-bill'} name="videoBill" type="text" inputMode="decimal" autoComplete="off"
          value={trial} onChange={e => { setTrial(e.target.value); setEdited(false); }} onBlur={() => setEdited(true)}
          aria-invalid={invalid} aria-describedby={id + '-hint'} />
        <small id={id + '-hint'} className={invalid ? 'usageWarn' : undefined} aria-live="polite">
          {invalid ? '请输入非负金额，当前仍按回执估算。' : '只替换本次试算，清空恢复估算，不保存。'}
        </small>
      </div>
      <p>vmaker 只计动画编程，含已记录的重试。分镜编导另计 {cost(director.cost)}。
        {withDirector && <>含分镜{partial || director.missing > 0 ? '的已知小计' : '小计'} {cost(withDirector)}。</>}
        {director.missing > 0 && <>另有 {director.missing} 次编导请求未能计价。</>}
        导出剪辑、助手和声音均不参与比价。</p>
    </>}
    <p>生图另计 {pictures.unknown && !pictures.amount ? '待核' : money(pictures.amount)}。
      {pictures.unknown > 0 && <>有 {pictures.unknown} 项缺用量或报价，未计入。</>}
      {pictures.imported > 0 && <>{pictures.imported} 张导入，无平台生成费。</>}
      优先按生图回执计费，历史图片按源文件去重。</p>
    <AudioCosts project={project} />
    <details>
      <summary>官方 API 价格与计算口径 · 2026-12-18</summary>
      <p><a href="https://docs.volcengine.com/docs/zh/ark/model-pricing" target="_blank" rel="noreferrer">火山方舟价格表</a>
        {' '}Seedance 2.0 无视频输入，16∶9，1280 × 720 × 24 帧/秒 ÷ 1024，按每百万 Token 46 元计。</p>
      <p><a href="https://platform.minimax.cn/docs/pricing/overview" target="_blank" rel="noreferrer">MiniMax 价格表</a>
        {' '}H3 标准版 768P 每秒 0.50 元。两种文生视频按所选总帧数除以帧率直接计算，不逐镜进位。重试按同一镜头最后一次之前的各次请求帧数累加。</p>
      <p>每百万 Token 按非缓存输入、缓存读取、输出分别计价。M4 为 5、0.30、20 元，M3.1-Flash 为 1、0.10、4 元。</p>
      <p>H3 生图按文本输入、图片输入、图片输出分别计费。标准版每百万 Token 为 15、10、25 元，极速版为 15、20、50 元。</p>
      <p>现用素材去重估算。按历史付费用户单价，Music-2.6 和 Music-3.0 每首 1 元，image-01 和 image-01-live 每张 0.025 元。</p>
      <p>每万计费字符，speech-2.8-hd 为 3.50 元，speech-2.8-turbo 为 2 元。汉字计 2 个字符，其余各计 1 个。实际扣费以平台账单为准。</p>
    </details>
  </section>;
}

function assetFee({ amount, unknown, imported }: { amount: number; unknown: number; imported: number }) {
  if (unknown) return amount ? '已知 ' + shortAmount(amount) + '，其余待核' : '待核';
  if (imported && !amount) return '导入';
  return shortAmount(amount);
}

export function UsageSummary({ project, entries, images, run }: Props & { run?: UsageScope }) {
  const { tokens, inference, audio, image, minutes, sd, h3, diff, excluded, limit, retries } = usageSummary(project, entries, images, run);
  const estimate = inference.cost;
  const fee = estimate && shortAmount(estimate.low);
  const upper = estimate && shortAmount(estimate.high);
  const tokenCount = tokens.value?.toLocaleString('zh-CN');
  return <div className="priceSummary">
    <div>
      <strong>{run ? '本次生成' : '本工程累计'}</strong>
      <span>词元 {tokens.complete ? tokenCount : tokenCount ? '已知 ' + tokenCount : '待核'}</span>
      <span>推理费{estimate ? '估算 ' : '待核'}
        {fee === upper ? fee : fee + ' 至 ' + upper}
        {!!inference.missing && estimate && `（另 ${inference.missing} 次待核）`}</span>
      <span>生图 {assetFee(image)}</span>
      {audio.map(a => <span key={a.kind}>{audioLabels[a.kind]} {assetFee(a)}</span>)}
    </div>
    <div>
      <span>{run ? '全片时长' : '合计时长'} {minutes > 0 && minutes < .1 ? '<0.1' : minutes.toLocaleString('zh-CN', { minimumFractionDigits: 1, maximumFractionDigits: 1 })} 分钟</span>
      {(retries.count > 0 || retries.missing > 0) && <span>{retryText(retries)}</span>}
      <span>按成片 SD 2.0 {shortAmount(sd)}</span>
      <span>H3 {shortAmount(h3)}</span>
      <strong className={diff && diff.low > 0 ? 'priceSaving' : undefined}>{run ? '全片画面' : '仅画面'}{minimumSaving(diff)}{limit && '（按限额试算）'}</strong>
      {!!excluded && !limit && <span>未计 {excluded} 次，实际节省待核</span>}
    </div>
  </div>;
}
