import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ActionPlanSchema, OutfitSchema, type CharacterParts, type Outfit } from '@vmaker/shared';
import {
  builtinAction, copyPart, editablePlan, plannedAction, savePart,
  type Action, type Appearance, type Part, type Rows, type Run,
} from './characterParts';
import { errorText, useNativeDialog } from './projectUtils';
import { useParts } from './PartSelect';
import { PartsPreview, SheetView } from './PartsPreview';
import { OutfitFields } from './OutfitFields';
import { PlanFields } from './PlanFields';
import { Icon } from './ui';
import './CharacterStudio.css';

type Props = {
  name: string; src: string; style: Outfit['style']; initial?: Appearance; shotSeconds?: number;
  projectId?: string; close(): void; apply?(patch: Appearance): void; updated?(parts: CharacterParts): void;
};

function RemovePart({ item, remove, close }: { item: Part; remove(): void; close(): void }) {
  const ref = useNativeDialog(close);
  const uid = useId();
  return <dialog ref={ref} aria-labelledby={uid}>
    <h1 id={uid}>从素材库删除「{item.asset.name}」？</h1>
    <p>已经使用它的镜头和当前预览会保留副本。</p>
    <footer>
      <button type="button" className="minor" autoFocus onClick={() => ref.current?.close()}>取消</button>
      <button type="button" className="assetDanger" onClick={() => { ref.current?.close(); remove(); }}>确认删除</button>
    </footer>
  </dialog>;
}

export function CharacterStudio({ name, src, style, initial, shotSeconds, projectId, close, apply, updated }: Props) {
  const uid = useId();
  const ref = useNativeDialog(close);
  const request = useRef<AbortController>();
  const [kind, choose] = useState<Part['kind']>('outfit');
  const [action, setAction] = useState<Action>(() => initial ? initial.action : builtinAction('crouch'));
  const [outfit, setOutfit] = useState(initial?.outfit);
  const [rows, setRows] = useState<Rows>(initial?.outfit?.rows ?? 5);
  const [zoom, enlarge] = useState<{ src: string; title: string }>();
  const [confirm, deleting] = useState<Part>();
  const [busy, running] = useState('');
  const [notice, status] = useState('');
  const [problem, fail] = useState('');
  const { parts, setParts, error, reload } = useParts();
  const plan = action?.plan;
  const draft = useMemo(() => action && action.key !== 'ride' ? editablePlan(action) : undefined, [action]);
  const part: Part | undefined = kind === 'outfit'
    ? outfit && { kind, asset: outfit }
    : draft && { kind, asset: draft };
  const items = kind === 'outfit' ? parts?.outfits : parts?.plans;
  const existing = items?.find(item => item.id === part?.asset.id);
  const outfitValid = !outfit || OutfitSchema.safeParse(outfit).success;
  const planValid = !plan || ActionPlanSchema.safeParse(plan).success;
  const canSave = kind === 'outfit' ? outfitValid : planValid;
  const label = kind === 'outfit' ? '服装' : '动作';
  const show = (src: string, title: string) => enlarge({ src, title });

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => { if (parts) updated?.(parts); }, [parts, updated]);

  function clear() { status(''); fail(''); }
  const run: Run = async (message, operation) => {
    if (request.current) return;
    const controller = request.current = new AbortController();
    running(message);
    clear();
    try {
      const result = await operation(controller.signal);
      if (!controller.signal.aborted && result) status(result);
    } catch (err) {
      if (!controller.signal.aborted) fail(errorText(err));
    } finally {
      request.current = undefined;
      running('');
    }
  };

  function persist(item: Part, mode: 'save' | 'copy' | 'delete') {
    if (!parts) return;
    const remove = mode === 'delete';
    run(remove ? '正在删除素材' : '正在保存素材', async signal => {
      const candidate: Part = item.kind === 'outfit'
        ? { kind: item.kind, asset: OutfitSchema.parse(mode === 'copy' ? copyPart(item.asset, parts.outfits) : item.asset) }
        : { kind: item.kind, asset: ActionPlanSchema.parse(mode === 'copy' ? copyPart(item.asset, parts.plans) : item.asset) };
      const next = await savePart(parts.revision, candidate, remove, signal);
      if (signal.aborted) return;
      setParts(next);
      if (remove) return '已从素材库移除，当前预览保留副本。';
      if (candidate.kind === 'outfit') setOutfit(candidate.asset);
      else setAction(plannedAction(candidate.asset, action));
      return '已保存「' + candidate.asset.name + '」，可在其他镜头复用。';
    });
  }

  function commit() {
    if (!outfitValid || !planValid || !apply) return;
    apply({
      outfit: outfit && OutfitSchema.parse(outfit),
      action: plan ? plannedAction(ActionPlanSchema.parse(plan), action) : action,
    });
    ref.current?.close();
  }

  return createPortal(<dialog ref={ref} className="characterStudio" aria-labelledby={uid}>
    <header>
      <h1 id={uid}>换装与动作</h1>
      <button type="button" className="icon" aria-label="关闭换装与动作" onClick={() => ref.current?.close()}><Icon name="close"/></button>
    </header>
    <fieldset className="partColumns" disabled={!!busy}>
      <legend className="partLegend">服装和动作编辑</legend>
      <PartsPreview name={name} src={src} style={style} projectId={projectId} action={action} outfit={outfit} parts={parts} rows={rows}
        changeRows={next => { clear(); setRows(next); }} select={next => { clear(); setAction(next); }}
        show={show} run={run} shotSeconds={shotSeconds}/>
      <div className="partEditor">
        <div className="partTabs" role="group" aria-label="编辑内容">
          <button type="button" aria-pressed={kind === 'outfit'} onClick={() => { choose('outfit'); clear(); }}>服装贴图</button>
          <button type="button" aria-pressed={kind === 'plan'} onClick={() => { choose('plan'); clear(); }}>动作过程</button>
        </div>
        <div className="partFields" hidden={kind !== 'outfit'}>
          <OutfitFields projectId={projectId} src={src} action={action} style={style} outfit={outfit} rows={rows}
            change={next => { clear(); setOutfit(next); }} run={run} show={show} parts={parts} />
        </div>
        <div className="partFields" hidden={kind !== 'plan'}>
          <PlanFields action={action} plan={draft} projectId={projectId} change={next => { clear(); setAction(next); }} run={run} />
        </div>
        <div className="partSave partLine">
          {part && <>
            <button type="button" className="minor" disabled={!parts || !canSave}
              onClick={() => persist(part, 'save')}>{existing ? '更新' : '保存'}{label}</button>
            {existing && <button type="button" onClick={() => persist(part, 'copy')} disabled={!canSave}>另存一份</button>}
            {existing && <button type="button" className="assetDelete" aria-haspopup="dialog"
              onClick={() => {
                deleting('steps' in existing ? { kind: 'plan', asset: existing } : { kind: 'outfit', asset: existing });
              }}>删除{label}</button>}
          </>}
          <button type="button" title="重新读取可复用的素材" onClick={() => { clear(); reload(); }}>刷新素材</button>
        </div>
      </div>
    </fieldset>
    <footer>
      <div className="partFeedback">
        {(error || problem) && <p role="alert">{error || problem}</p>}
        {busy ? <div className="partLine"><progress aria-label={busy} />{busy}…</div> :
          <div role="status">{notice || (!error && !problem && (apply ? '应用只改变本镜中的这个人物。' : '保存到素材库后，可在编辑台的「对象」中选用。'))}</div>}
      </div>
      {busy ? <button type="button" className="minor" onClick={() => request.current?.abort()}>取消操作</button> : <>
        <button type="button" className="minor" onClick={() => ref.current?.close()}>{apply ? '取消' : '关闭'}</button>
        {apply && <button type="button" className="primary" disabled={!outfitValid || !planValid} onClick={commit}>应用到本镜</button>}
      </>}
    </footer>
    {zoom && <SheetView {...zoom} close={() => enlarge(undefined)} />}
    {confirm && <RemovePart item={confirm} remove={() => persist(confirm, 'delete')} close={() => deleting(undefined)} />}
  </dialog>, document.body);
}
