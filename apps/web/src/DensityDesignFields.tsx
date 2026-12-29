import { useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  DensityCatalogSchema,
  DensityProfileSchema,
  type DensityCatalog,
  type DensityDesignSelection,
  type DensityProfile,
  type DetailLevel,
} from '@vmaker/shared';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import './DensityDesign.css';

const DETAIL_LEVELS: Array<{ key: DetailLevel; label: string }> = [
  { key: 'low', label: '低' },
  { key: 'medium', label: '一般' },
  { key: 'high', label: '高' },
  { key: 'ultra', label: '超高' },
];

type CatalogState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ready'; catalog: DensityCatalog }
  | { phase: 'error'; message: string };

type LookupState =
  | { key: string; phase: 'loading' }
  | { key: string; phase: 'ready'; profile: DensityProfile }
  | { key: string; phase: 'error'; message: string };

export type DensityDesignFieldsProps = {
  enabled: boolean;
  selection: DensityDesignSelection;
  detail: DetailLevel;
  disabled?: boolean;
  onEnabledChange: (enabled: boolean) => void;
  onSelectionChange: (next: DensityDesignSelection) => void;
  onProfileChange: (profile: DensityProfile | undefined) => void;
};

function comboKey(selection: DensityDesignSelection, detail: DetailLevel): string {
  return [selection.style, selection.shell, selection.form, detail].join('|');
}

export function DensityDesignFields({
  enabled,
  selection,
  detail,
  disabled = false,
  onEnabledChange,
  onSelectionChange,
  onProfileChange,
}: DensityDesignFieldsProps) {
  const uid = useId();
  const [opened, setOpened] = useState(false);
  const [catalogRequested, setCatalogRequested] = useState(false);
  const [retry, setRetry] = useState(0);
  const [lookupRetry, setLookupRetry] = useState(0);
  const [catalogState, setCatalogState] = useState<CatalogState>({ phase: 'idle' });
  const [lookupState, setLookupState] = useState<LookupState | undefined>();
  const [copied, setCopied] = useState('');
  const profileCallback = useRef(onProfileChange);
  profileCallback.current = onProfileChange;
  const selectionCallback = useRef(onSelectionChange);
  selectionCallback.current = onSelectionChange;

  // 已启用（含重开恢复的选型）自动读取本机选型表；普通未启用素材仍只在展开后读取。
  useEffect(() => {
    if (enabled) setCatalogRequested(true);
  }, [enabled]);

  // 只在需要时读取本机三张选型表；本地读库不触发任何付费请求。
  useEffect(() => {
    if (!catalogRequested) return;
    const controller = new AbortController();
    let active = true;
    setCatalogState({ phase: 'loading' });
    void rpc<unknown>('model.density.catalog', {}, { signal: controller.signal })
      .then(raw => {
        if (!active || controller.signal.aborted) return;
        const parsed = DensityCatalogSchema.safeParse(raw);
        if (!parsed.success) throw new Error('选型表数据格式无效');
        setCatalogState({ phase: 'ready', catalog: parsed.data });
      })
      .catch(err => {
        if (!active || controller.signal.aborted) return;
        setCatalogState({ phase: 'error', message: errorText(err) });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [catalogRequested, retry]);

  const catalog = catalogState.phase === 'ready' ? catalogState.catalog : undefined;

  // 若当前键不在可选表中（例如表数据被维护），补选首个有效项但不静默沿用无效组合。
  useEffect(() => {
    if (!catalog) return;
    const hasStyle = catalog.styles.some(item => item.key === selection.style);
    const hasShell = catalog.materials.some(item => item.key === selection.shell);
    const hasForm = catalog.forms.some(item => item.key === selection.form);
    if (hasStyle && hasShell && hasForm) return;
    selectionCallback.current({
      ...selection,
      style: hasStyle ? selection.style : catalog.styles[0]!.key,
      shell: hasShell ? selection.shell : catalog.materials[0]!.key,
      form: hasForm ? selection.form : catalog.forms[0]!.key,
    });
  }, [catalog, selection]);

  const selectionValid = !!catalog
    && catalog.styles.some(item => item.key === selection.style)
    && catalog.materials.some(item => item.key === selection.shell)
    && catalog.forms.some(item => item.key === selection.form);
  const key = comboKey(selection, detail);

  // 组合或精细度变化：立即清除旧提示词与旧建议，再向本机查实际四档值与提示词，并忽略过期响应。
  useEffect(() => {
    if (!selectionValid) {
      profileCallback.current(undefined);
      setLookupState(undefined);
      return;
    }
    const controller = new AbortController();
    let active = true;
    const currentKey = comboKey(selection, detail);
    profileCallback.current(undefined);
    setCopied('');
    setLookupState({ key: currentKey, phase: 'loading' });
    void rpc<unknown>('model.density.lookup', {
      style: selection.style,
      shell: selection.shell,
      form: selection.form,
      detail,
    }, { signal: controller.signal })
      .then(raw => {
        if (!active || controller.signal.aborted) return;
        const parsed = DensityProfileSchema.safeParse(raw);
        if (!parsed.success) throw new Error('选型建议格式无效');
        setLookupState({ key: currentKey, phase: 'ready', profile: parsed.data });
        profileCallback.current(parsed.data);
      })
      .catch(err => {
        if (!active || controller.signal.aborted) return;
        setLookupState({ key: currentKey, phase: 'error', message: errorText(err) });
        profileCallback.current(undefined);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectionValid, selection.style, selection.shell, selection.form, detail, lookupRetry]);

  const activeProfile = lookupState?.key === key && lookupState.phase === 'ready'
    ? lookupState.profile
    : undefined;
  const lookupLoading = lookupState?.key === key && lookupState.phase === 'loading';
  const lookupError = lookupState?.key === key && lookupState.phase === 'error'
    ? lookupState.message
    : '';
  const optionLabel = useMemo(() => {
    return [
      optionLabelOf(catalog?.styles, selection.style),
      optionLabelOf(catalog?.materials, selection.shell),
      optionLabelOf(catalog?.forms, selection.form),
    ].join(' · ');
  }, [catalog, selection.style, selection.shell, selection.form]);

  const change = (patch: Partial<DensityDesignSelection>) => {
    onSelectionChange({ ...selection, ...patch });
  };

  async function copyPrompt() {
    if (!activeProfile) return;
    try {
      await navigator.clipboard.writeText(activeProfile.prompt);
      setCopied('已复制提示词');
    } catch {
      setCopied('复制失败，请手动选择文本复制');
    }
  }

  return <details className="densityDesign" onToggle={event => {
    const next = event.currentTarget.open;
    setOpened(next);
    if (next) setCatalogRequested(true);
  }}>
    <summary>
      <span>风格、材质与体形</span>
      <span className={'densityDesignTag' + (enabled ? ' on' : '')}>
        {enabled ? '正在使用选型' : '未使用选型'}
      </span>
      <span className="densityDesignTag">{optionLabel}</span>
    </summary>
    <div className="densityDesignBody">
      <label className="densityUse">
        <input type="checkbox" name="densityEnabled" checked={enabled}
          disabled={disabled}
          onChange={event => {
            const next = event.target.checked;
            onEnabledChange(next);
            if (!next) return;
            setCatalogRequested(true);
            if (catalogState.phase === 'error') setRetry(v => v + 1);
            else if (catalog && lookupState?.phase === 'error') setLookupRetry(v => v + 1);
          }} />
        <span>使用风格-材质-体形选型（应用于结构设计稿提示词与建模预算）</span>
      </label>
      <p className="densityDesignHint">
        仅本机查表，不触发付费；未勾选保持原流程。形体用于设计稿与预算，已上传图片外形以量测为准；分色用于增加分色面。
      </p>

      {opened && catalogState.phase === 'loading' && <p className="densityDesignHint" role="status">正在读取选型表…</p>}
      {opened && catalogState.phase === 'error' && <div className="densityDesignError" role="alert">
        <span>读取选型表失败：{catalogState.message}</span>
        <button type="button" className="minor" disabled={disabled} onClick={() => setRetry(v => v + 1)}>重试</button>
      </div>}

      {opened && catalog && <>
        <div className="densityDesignGrid">
          <label htmlFor={uid + 'style'}>风格
            <select id={uid + 'style'} name="densityStyle" value={selection.style} disabled={disabled}
              onChange={event => change({ style: event.target.value })}>
              {catalog.styles.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </label>
          <label htmlFor={uid + 'shell'}>材质
            <select id={uid + 'shell'} name="densityShell" value={selection.shell} disabled={disabled}
              onChange={event => change({ shell: event.target.value })}>
              {catalog.materials.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </label>
          <label htmlFor={uid + 'form'}>体形
            <select id={uid + 'form'} name="densityForm" value={selection.form} disabled={disabled}
              onChange={event => change({ form: event.target.value })}>
              {catalog.forms.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
            </select>
          </label>
          <label htmlFor={uid + 'gloss'}>光泽
            <select id={uid + 'gloss'} name="densityGloss" value={selection.gloss} disabled={disabled}
              onChange={event => change({ gloss: event.target.value as DensityDesignSelection['gloss'] })}>
              <option value="auto">自动</option>
              <option value="matte">哑光</option>
              <option value="satin">半哑</option>
              <option value="glossy">高光</option>
            </select>
          </label>
          <label htmlFor={uid + 'color'}>分色
            <select id={uid + 'color'} name="densityColor" value={selection.color} disabled={disabled}
              onChange={event => change({ color: event.target.value as DensityDesignSelection['color'] })}>
              <option value="auto">自动</option>
              <option value="plain">单色</option>
              <option value="split">分色</option>
              <option value="intricate">复杂分色</option>
            </select>
          </label>
        </div>

        {lookupLoading && <p className="densityDesignHint" role="status">正在查询当前组合的四档建议与提示词…</p>}
        {lookupError && <div className="densityDesignError" role="alert">
          <span>查询选型建议失败：{lookupError}</span>
          <button type="button" className="minor" disabled={disabled}
            onClick={() => setLookupRetry(v => v + 1)}>重试查询</button>
        </div>}

        {activeProfile && <div className="densityDesignProfile">
          <div className="densityDesignCombo">
            <strong>{activeProfile.styleLabel} · {activeProfile.materialLabel} · {activeProfile.formLabel}</strong>
            <span>版本 {activeProfile.version}</span>
          </div>
          <div className="densityRatios" aria-label={'面素比四档参考值，当前精细度『' + detailLabel(detail) + '』'}>
            {DETAIL_LEVELS.map(level => <div key={level.key}
              className={'densityRatio' + (level.key === detail ? ' active' : '')}
              aria-current={level.key === detail ? 'true' : undefined}>
              <span>{level.label}</span>
              <strong>{formatRatioValue(activeProfile.ratios[level.key])}</strong>
            </div>)}
          </div>
          <p className="densityDesignNote">当前 3D 精细度「{detailLabel(detail)}」对应参考预算约 {formatRatioValue(activeProfile.ratios[detail])}。</p>
          <div className="densityPromptRow">
            <code className="densityPrompt">{activeProfile.prompt}</code>
            <button type="button" className="minor" disabled={disabled} onClick={() => void copyPrompt()}>
              {copied && copied !== '已复制提示词' ? copied : '复制提示词'}
            </button>
          </div>
          {copied && <span className="densityDesignHint" role="status">{copied}</span>}
        </div>}
      </>}
    </div>
  </details>;
}

function optionLabelOf(list: Array<{ key: string; label: string }> | undefined, key: string): string {
  return list?.find(item => item.key === key)?.label ?? key;
}

function detailLabel(detail: DetailLevel): string {
  return DETAIL_LEVELS.find(item => item.key === detail)?.label ?? detail;
}

function formatRatioValue(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value * 1000) / 1000);
}
