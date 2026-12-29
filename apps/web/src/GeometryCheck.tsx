import { useId } from 'react';
import type { GeometryReport } from './geometryCheck';
import {
  CROUCH_ANKLE_LIMIT_CM, clampGeometryFrame, contactCoverageText, contactGarment, contactIssueLabel,
  contactTargetOf, formatMeasure, geometryCoverage, geometryFindings,
} from './geometryCheck';

type GeometryCheckProps = {
  report?: GeometryReport;
  checking: boolean;
  error: string;
  locked: boolean;
  frames: number;
  actionKey: string;
  actionLabel: string;
  onCheck: () => void;
  onCancel: () => void;
  onLocate: (frame: number, angle: 0 | 90) => void;
};

export function GeometryCheck({
  report, checking, error, locked, frames, actionKey, actionLabel, onCheck, onCancel, onLocate,
}: GeometryCheckProps) {
  const uid = useId();
  const issues = report ? geometryFindings(report, actionKey, actionLabel, frames) : [];
  const locateFrame = (frame: number | undefined) => {
    if (frame !== undefined) onLocate(clampGeometryFrame(frame, frames), 90);
  };
  const supported = report && report.supported ? report : undefined;
  const contact = supported?.contact;
  const target = report ? contactTargetOf(report) : undefined;
  const garment = target ? contactGarment(target) : undefined;
  const contactName = target ? contactIssueLabel(target) : '手部穿衣物';
  const coverage = supported ? geometryCoverage(supported, actionKey, actionLabel) : undefined;
  const contactFrame = contact?.frame !== undefined ? clampGeometryFrame(contact.frame, frames) : undefined;
  const sole = supported?.sole;
  const soleFrame = sole !== undefined ? clampGeometryFrame(sole.frame, frames) : undefined;
  const ankle = supported?.ankle;
  const ankleFrame = ankle !== undefined ? clampGeometryFrame(ankle.frame, frames) : undefined;
  const busy = checking || locked;
  const verdict = !report ? ''
    : !report.supported ? '未覆盖'
      : issues.length ? '发现 ' + issues.length + ' 项异常'
        : coverage && coverage.uncovered.length ? '已测项无异常 · 未检测项不计为通过' : '测量项内无异常';
  const verdictClass = !report ? ''
    : !report.supported ? ' geometryVerdictWarn'
      : issues.length ? ' geometryVerdictIssue' : '';

  return <section className="geometryCheck" aria-labelledby={uid + 'title'}>
    <div className="geometryHead">
      <h4 id={uid + 'title'}>本机几何检查</h4>
      {verdict && <span className={'geometryVerdict' + verdictClass}>{verdict}</span>}
      <span className="geometryHeadActions">
        <button type="button" className="assetPick" disabled={busy} aria-describedby={uid + 'note'} onClick={onCheck}>
          本机检查
        </button>
        {checking && !locked && <button type="button" onClick={onCancel}>取消检查</button>}
      </span>
    </div>
    <p id={uid + 'note'} className="geometryNote">
      免费本机 120Hz 蒙皮几何抽查，不上传模型、不联网；仅覆盖所列测量项。时序抽帧为实际渲染抽样，几何数值为程序实测。
    </p>
    {supported && <p className="geometryCoverage" role="status">
      {contactCoverageText(supported)}
      {coverage && coverage.uncovered.length > 0
        ? '；未检测：' + coverage.uncovered.join('、') + '（未检测不等于通过）'
        : coverage ? '；已覆盖：' + coverage.measured.join('、') : ''}
    </p>}
    <p className="geometryStatus" role="status" aria-live="polite">
      {checking && !locked && <><progress aria-label="正在本机检查"/>正在本机检查…</>}
    </p>
    {error && <div className="motionProblem" role="alert">
      <p>本机检查失败：{error}。不会阻断 M4 抽帧检查。</p>
      <button type="button" disabled={busy} onClick={onCheck}>重试</button>
    </div>}
    {report && <details className="geometryDetails">
      <summary>
        {report.supported
          ? '查看几何测量与异常（' + report.hz + 'Hz · ' + report.samples + ' 采样）'
          : '查看未覆盖原因'}
      </summary>
      <div className="geometryReport">
      {report.supported ? <>
        <p className="geometrySummary">{report.hz}Hz · {report.samples} 个采样 · 本机结果，不是 M4 结论</p>
        <ul className="geometryMetrics">
          <li>
            <span className="geometryMetricName">{contact ? contactName : '手部穿衣物（裤腿/裙摆）'}</span>
            <span className="geometryMetricValue">
              {contact === undefined
                ? '未检测（未覆盖手部与裤腿/裙摆三角面分区）'
                : contact.count > 0
                  ? '相交 ' + contact.count + ' 次采样' + (contactFrame !== undefined ? '，首个命中 F' + contactFrame : '')
                    + '（手部皮肤与' + garment + '三角面）'
                  : '0 次采样相交（仅覆盖手部皮肤与' + garment + '三角面）'}
              {contact !== undefined && contact.count > 0 && contactFrame !== undefined &&
                <button type="button" className="motionLocate geometryLocate" disabled={busy}
                  aria-label={'定位到' + contactName + '的 F' + contactFrame + ' · 90°'}
                  onClick={() => locateFrame(contactFrame)}>定位 F{contactFrame} · 90°</button>}
            </span>
          </li>
          <li>
            <span className="geometryMetricName">鞋底最低</span>
            <span className="geometryMetricValue">
              {sole === undefined || soleFrame === undefined ? '未检测（未覆盖）' : formatMeasure(sole.minCm) + ' cm（F' + soleFrame + '）'}
              {sole !== undefined && soleFrame !== undefined &&
                <button type="button" className="motionLocate geometryLocate" disabled={busy}
                  aria-label={'定位到鞋底最低的 F' + soleFrame + ' · 90°'}
                  onClick={() => locateFrame(soleFrame)}>定位 F{soleFrame} · 90°</button>}
            </span>
          </li>
          <li>
            <span className="geometryMetricName">双脚腾空</span>
            <span className="geometryMetricValue">
              {sole === undefined ? '未检测（随鞋底测量）' : '最高 ' + formatMeasure(sole.flightCm) + ' cm'}
            </span>
          </li>
          <li>
            <span className="geometryMetricName">踝前后范围</span>
            <span className="geometryMetricValue">
              {ankle === undefined || ankleFrame === undefined
                ? '未检测（未覆盖）'
                : formatMeasure(ankle.rangeCm) + ' cm（相对起点最大偏离 F' + ankleFrame + '）'}
              {ankle !== undefined && ankleFrame !== undefined &&
                <button type="button" className="motionLocate geometryLocate" disabled={busy}
                  aria-label={'定位到踝部最大偏离的 F' + ankleFrame + ' · 90°'}
                  onClick={() => locateFrame(ankleFrame)}>定位 F{ankleFrame} · 90°</button>}
            </span>
          </li>
          <li>
            <span className="geometryMetricName">摆臂/步幅相关</span>
            <span className="geometryMetricValue">
              {supported?.opposition === undefined
                ? '未提供（覆盖不足或方差不足）'
                : formatMeasure(supported.opposition, 3) + '（-1 到 1；走跑时接近 -1 为对侧摆臂，接近 +1 为同侧）'}
            </span>
          </li>
        </ul>
        <p className="geometryHint">
          摆臂/步幅相关为双腕前后差与双踝前后差的相关系数；走跑/原地跑的踝部前后摆动只作测量，不按滑步误判，下蹲时超过 {CROUCH_ANKLE_LIMIT_CM} cm 才单列异常。
        </p>
        {issues.length > 0 ? <div className="geometryIssues">
          <strong>发现的异常</strong>
          <ul>
            {issues.map(item => <li key={item.key} className="geometryIssue">
              <span><b>{item.label}</b>：{item.detail}</span>
              {item.frame !== undefined &&
                <button type="button" className="motionLocate geometryLocate" disabled={busy}
                  aria-label={'定位到' + item.label + '的 F' + item.frame + ' · 90°'}
                  onClick={() => locateFrame(item.frame)}>定位 F{item.frame} · 90°</button>}
            </li>)}
          </ul>
        </div> : <p className="geometryNote">
          本机测量覆盖项内未列出异常{coverage && coverage.uncovered.length > 0
            ? '；未检测：' + coverage.uncovered.join('、') + '，未检测不等于通过'
            : ''}；无数据项不等于没有问题，也不能据此断言绝对无穿模。
        </p>}
        <p className="geometryCaveat">本机结果只作辅助证据，不是 M4 结论；未覆盖项和画面问题仍需看 M4 抽帧或人工核对。</p>
      </> : <p className="geometryUnsupported" role="status">
        不支持：{report.reason.trim() || '当前模型或动作没有可用的本机几何测量'}。未覆盖不等于通过，本次 M4 只按抽帧画面检查。
      </p>}
      </div>
    </details>}
  </section>;
}
