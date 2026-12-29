import { useEffect, useId, useRef, useState } from 'react';
import { FPS, layout, type Shot, type ShotForm } from '@vmaker/shared';
import type { Editor } from './editor';
import { FORM_LABELS, animationLook, animationParams, defaultPrompt, shotForm, videoPrompt } from './generation';
import { errorText, useNativeDialog } from './projectUtils';
import { checkDraft, generateCandidate, templateShot } from './shotCreation';
import { characterReferenceIds } from './cinemaPrompt';
import { existingShotKeyframe, planVideoConsistency, shotCharacterSlots } from './videoConsistency';
import { Icon } from './ui';
import { CinemaDialog } from './CinemaTools';
import { ImageReference } from './ImageReference';
import { ModelLibrary } from './ModelLibrary';
import { rpc } from './rpc';
import './ShotTools.css';

const FORMS: ShotForm[] = ['animation', 'video', 'image', 'template'];

type Start = (index?: number, file?: File) => void;
type Job = { indices: number[]; file?: File };
type Phase = { kind: 'confirm' } | { kind: 'running'; done: number; step?: string } | { kind: 'error'; message: string };

export function FormPicker({ form, change, disabled }: {
  form: ShotForm;
  change: (form: ShotForm) => void;
  disabled?: boolean;
}) {
  const uid = useId();
  return (
    <fieldset className="formPicker" disabled={disabled}>
      <legend>生成方式</legend>
      <div className="formOptions">
        {FORMS.map((value) => (
          <label key={value} htmlFor={uid + value}>
            <input type="radio" id={uid + value} name={uid} value={value}
              checked={value === form} onChange={() => change(value)} />
            <span>{FORM_LABELS[value]}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export function ShotTools({ e, index, start }: { e: Editor; index: number; start: Start }) {
  const uid = useId();
  const shot = e.project.shots[index];
  const form = shotForm(shot);
  const selectedAssets = [
    ...(shot.cinema?.characterAssets?.length ? shot.cinema.characterAssets : shot.cinema?.characterAsset ? [shot.cinema.characterAsset] : []),
    shot.cinema?.sceneAsset,
    shot.cinema?.actionAsset,
  ].filter(Boolean).map(asset => asset?.name).join(' · ');
  const boundScene = shot.cinema?.sceneAsset;
  const boundChars = shot.cinema?.characterAssets?.length
    ? shot.cinema.characterAssets
    : shot.cinema?.characterAsset ? [shot.cinema.characterAsset] : [];
  const hasCustomGlb = Boolean(
    boundScene?.modelSrc || boundChars.some((c) => c.modelSrc || c.design?.src),
  );
  const missing3dNames = [
    ...(boundScene?.image && !boundScene.modelSrc ? [boundScene.name] : []),
    ...boundChars.filter((c) => c.portrait && !c.modelSrc && !c.design?.src).map((c) => c.name),
  ];
  const videoKeyframe = form === 'video' ? existingShotKeyframe(shot) : undefined;
  const videoCharSlots = form === 'video' ? shotCharacterSlots(shot) : [];
  const missingVideoCharNames = videoCharSlots.filter((s) => s.needsRef).map((s) => s.name);
  const videoCharRefs = form === 'video' ? characterReferenceIds(shot.cinema) : [];
  const [models, toggleModels] = useState(false);
  const [cinemaOpen, toggleCinema] = useState(false);
  function update(patch: Pick<Shot, 'form' | 'direction'>) {
    const shots = e.project.shots.slice();
    shots[index] = { ...shot, ...patch };
    e.commit({ ...e.project, shots });
  }
  return (
    <div className="shotTools">
      <FormPicker form={form} change={(form) => update({ form })} />
      <div className="shotButtons">
        <button type="button" className="regen minor" onClick={() => start(index)}>
          <Icon name="spark" />生成本镜头
        </button>
        <label className="addLocal minor" htmlFor={uid + 'file'}>
          <Icon name="plus" />添加素材
          <input type="file" id={uid + 'file'} name="localMedia" accept="image/jpeg,image/png,image/webp,video/mp4,.mp4"
            aria-describedby={uid + 'formats'}
            onChange={(event) => {
              const file = event.currentTarget.files?.[0];
              event.currentTarget.value = '';
              if (file) start(index, file);
            }} />
        </label>
        <span className="clipHelp" id={uid + 'formats'}>支持 JPG、PNG、WebP 或 60 秒内的 MP4，上限 64 MiB。本地处理，视频按静音导入。</span>
      </div>
      <div className="shotOptions">
        <button type="button" className="openCinema" aria-haspopup="dialog"
          onClick={() => toggleCinema(true)}>角色与摄影{shot.cinema && ' · 已设'}</button>
        {selectedAssets && <span className="assetSummary">{selectedAssets}</span>}
        <button type="button" className="openModelEditor" aria-haspopup="dialog"
          onClick={() => toggleModels(true)}>编辑建模</button>
        {form === 'animation' && hasCustomGlb && missing3dNames.length === 0 && (
          <span className="shot3dPill" title="已关联自定义 3D 模型（GLB），点击「生成本镜头」将由 Three.js 统一管线渲染。">
            ✦ Three.js 3D 已就绪
          </span>
        )}
        {form === 'video' && !videoKeyframe && missingVideoCharNames.length === 0 && videoCharRefs.length > 0 && (
          <span className="shot3dPill" title={`已绑定 ${videoCharRefs.length} 张人物参考图：生成视频前会先按参考图生成首帧，保持人物一致。`}>
            ✦ 已绑 {videoCharRefs.length} 张参考图
          </span>
        )}
        {form === 'video' && videoKeyframe && (
          <span className="shot3dPill" title="已有本镜定格画面：将直接以此图为首帧调用视频模型。">
            ✦ 已有首帧图
          </span>
        )}
      </div>
      {form === 'animation' && missing3dNames.length > 0 && (
        <div className="shot3dWarn" role="status">
          <span>
            「{missing3dNames.join('、')}」目前只有平面图、尚未完成 Three.js 3D 重建；
            {hasCustomGlb ? '未建模项不会出现在 3D 舞台中。' : '建议先在素材库点「重现 3D 场景」，或改用图片镜头。'}
          </span>
          {!hasCustomGlb && (
            <button type="button" className="minor" onClick={() => update({ form: 'image' })}>切回图片镜头</button>
          )}
        </div>
      )}
      {form === 'video' && !videoKeyframe && missingVideoCharNames.length > 0 && (
        <div className="shot3dWarn" role="status">
          <span>
            人物「{missingVideoCharNames.join('、')}」尚无人物参考图：点击「生成本镜头」会先自动生成人物参考图并同步到同角色镜头，再按参考图生成本镜首帧图，最后调用视频模型保持人物一致。
          </span>
        </div>
      )}
      {models && <ModelLibrary key={shot.id} e={e} picker={{ index, close: () => toggleModels(false) }} />}
      {cinemaOpen && <CinemaDialog e={e} index={index} close={() => toggleCinema(false)} />}
      {form !== 'template' && (
        <details className="shotDirection">
          <summary>
            <span>{form === 'animation' ? '动画提示词' : form === 'video' ? 'H3 视频提示词' : '画面说明'}</span>
            <span>{shot.direction?.trim() || shot.draft.caption || '默认沿用旁白'}</span>
          </summary>
          <label htmlFor={uid + 'direction'}>画面说明（选填，最多 1000 字）</label>
          <textarea id={uid + 'direction'} rows={2} maxLength={1000} name="direction"
            value={shot.direction ?? ''} placeholder={shot.draft.caption}
            onChange={(event) => update({ direction: event.target.value })} />
        </details>
      )}
    </div>
  );
}

export function useShotTools(e: Editor) {
  const [job, setJob] = useState<Job | null>(null);
  const { shots } = e.project;
  const start: Start = (index, file) => {
    const indices = index === undefined ? shots.map((_, i) => i) : [index];
    try {
      for (const i of indices) checkDraft(shots[i], i + 1, Boolean(file));
      if (!file && indices.every((i) => shotForm(shots[i]) === 'template')) {
        const next = shots.map((shot, i) => index === undefined || index === i ? templateShot(shot, e.view === 'board') : shot);
        e.commit({ ...e.project, shots: next });
        e.setFrame(layout(shots)[index ?? 0].start);
        e.setView('board');
        e.toast('本地模板已生成，请挑选候选送到编辑台');
        return;
      }
      setJob({ indices, file });
    } catch (err) {
      e.toast(errorText(err));
    }
  };
  return { start, dialog: job && <ClipJob e={e} job={job} close={() => setJob(null)} /> };
}

function ClipJob({ e, job, close }: { e: Editor; job: Job; close: () => void }) {
  const { indices, file } = job;
  const ref = useNativeDialog(close);
  const controller = useRef<AbortController | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: 'confirm' });
  const [engineNote, setEngineNote] = useState('');
  const [videoMissing, setVideoMissing] = useState(false);
  const [imageMissing, setImageMissing] = useState(false);
  const shots = e.project.shots;
  const visuals = indices.filter((i) => shotForm(shots[i]) !== 'template');
  const animated = visuals.map(i => shots[i]).filter(s => shotForm(s) === 'animation');
  const videoPlan = planVideoConsistency(shots, visuals);
  const videos = videoPlan.videoCalls;
  const animations = animated.length;
  const images = visuals.length - animations - videos;
  const totalModelCalls = images + animations + videos + videoPlan.totalImageCalls;
  const references = visuals.filter((i) => {
    const f = shotForm(shots[i]);
    if (f !== 'image' && f !== 'video') return false;
    return characterReferenceIds(shots[i].cinema).length > 0 || Boolean(shots[i].cinema?.sceneReference);
  }).length;
  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => {
    if (file || (!animations && !videos && !images && !videoPlan.totalImageCalls)) return;
    const request = new AbortController();
    rpc<{ image?: string; video?: string; videoEngine?: string }>('media.ai.status', animationLook(animated), { signal: request.signal })
      .then(status => {
        if (request.signal.aborted) return;
        if (animations && typeof status?.videoEngine === 'string') {
          setEngineNote(`本机使用 ${status.videoEngine} 渲染。`);
        }
        if (videos > 0 && status?.video === '') setVideoMissing(true);
        else setVideoMissing(false);
        if ((images > 0 || videoPlan.totalImageCalls > 0) && status?.image === '') setImageMissing(true);
        else setImageMissing(false);
      })
      .catch(err => {
        if (!request.signal.aborted) setEngineNote(errorText(err));
      });
    return () => request.abort();
  }, [file, indices, shots]);

  async function run() {
    if (controller.current) return;
    controller.current = new AbortController();
    const { signal } = controller.current;
    let project = e.project;
    let done = 0;
    try {
      const appearance = animationLook(animated);
      if (!file && (videos > 0 || images > 0 || videoPlan.totalImageCalls > 0 || (indices.length > 1 && appearance.look))) {
        const st = await rpc<{ image?: string; video?: string }>('media.ai.status', appearance, { signal });
        if (signal.aborted) return;
        if (videos > 0 && st?.video === '') {
          throw new Error('尚未配置模型授权：H3 / Hailuo 视频需先在顶栏「设置 → 模型设置」填写 MiniMax API Key（未发起人物参考图或生图请求）。');
        }
        if ((images > 0 || videoPlan.totalImageCalls > 0) && st?.image === '') {
          throw new Error('尚未配置生图服务：请先在顶栏「设置 → 模型设置」配置生图模型。');
        }
      }
      for (const index of indices) {
        setPhase({ kind: 'running', done });
        project = await generateCandidate(project, index, signal, file, {
          onStep: (step) => {
            if (!signal.aborted) setPhase({ kind: 'running', done, step });
          },
          onIntermediate: (next) => {
            if (!signal.aborted) {
              project = next;
              e.commit(next);
            }
          },
        });
        if (signal.aborted) return;
        e.commit(project);
        done += 1;
      }
      e.setFrame(layout(shots)[indices[0]].start);
      e.setView('board');
      e.toast(file ? '本地素材已添加并选中为当前版本，可直接采用并送到剪辑' : '候选已生成，请挑选后送到编辑台');
      close();
    } catch (err) {
      if (signal.aborted) return;
      const prefix = done ? `已保留 ${done} 个结果。` : '';
      setPhase({ kind: 'error', message: `${prefix}第 ${indices[done] + 1} 镜${file ? '添加' : '生成'}失败，${errorText(err)}` });
    }
  }

  const cancel = () => {
    controller.current?.abort();
    close();
  };
  return (
    <dialog ref={ref} id="clipJob" aria-labelledby="clipHeading" onCancel={(ev) => { ev.preventDefault(); cancel(); }}>
      <header>
        <h1 id="clipHeading">{file ? '添加本地素材' : indices.length === 1 ? `生成第 ${indices[0] + 1} 镜` : '生成全部分镜'}</h1>
      </header>
      {phase.kind === 'confirm' && (
        <>
          {file ? (
            <p>
              使用本地素材「{file.name}」更新第 {indices[0] + 1} 镜：
              {/\.mp4$/i.test(file.name) || file.type.startsWith('video/') ? '将移除视频原声，保留镜头原有配音；' : '保留镜头原有配音；'}
              仅替换这一镜的上片画面，原版本保留在候选中可找回。本机处理，上限 64 MiB。
            </p>
          ) : (
            <>
              <p>
                {animations > 0 && <span>3D 动画渲染 {animations} 次。</span>}
                {videoPlan.charRefCalls > 0 && (
                  <span>先生成人物参考图 {videoPlan.charRefCalls} 次（{videoPlan.charRefNames.join('、')}）。</span>
                )}
                {videoPlan.keyframeCalls > 0 && (
                  <span>再按人物/场景参考图生成视频首帧图 {videoPlan.keyframeCalls} 次。</span>
                )}
                {videos > 0 && <span>H3 / Hailuo 视频生成调用 {videos} 次。</span>}
                {engineNote && <span>{engineNote}</span>}
                {images > 0 && <span>已选生图服务调用 {images} 次。</span>}
                {indices.length > visuals.length && <span>另有 {indices.length - visuals.length} 镜使用本地模板。</span>}
                以下内容将发送给已选模型或生图服务，可能消耗额度。
              </p>
              <ol className="clipRequests">
                {visuals.map((i) => {
                  const shot = shots[i];
                  const f = shotForm(shot);
                  const params = animationParams(shot, shot.draft, shots[i - 1]);
                  const charRefs = characterReferenceIds(shot.cinema);
                  return <li key={shot.id}>
                    <b>第 {i + 1} 镜 · {FORM_LABELS[f]}</b>
                    {f === 'image' ? (
                      <><ImageReference id={charRefs[0] ?? shot.cinema?.reference} charIds={charRefs} sceneId={shot.cinema?.sceneReference} />{defaultPrompt(shot, shots[i - 1])}</>
                    ) : f === 'video' ? (
                      <>
                        <ImageReference id={charRefs[0] ?? shot.cinema?.reference} charIds={charRefs} sceneId={shot.cinema?.sceneReference} />
                        {videoPrompt(shot, shots[i - 1], false)}
                      </>
                    ) : (
                      <>{params.title} · {(params.frames / FPS).toFixed(1)} 秒<br />{params.caption}
                        {params.prompt !== params.caption && <><br />{params.prompt}</>}</>
                    )}
                  </li>;
                })}
              </ol>
            </>
          )}
          <p>{file ? '添加后会自动选中为新素材版本，确认后可直接采用并送到剪辑。' : '新素材只加入候选，送到编辑台后才上片。'}每镜最多三版，超出时替换未上片候选。</p>
          {!file && (videoMissing || imageMissing) && (
            <p role="alert">
              {videoMissing && '尚未配置 H3 / Hailuo 视频授权（需在「设置 → 模型设置」填写 MiniMax API Key），请先配置后再生成，避免空耗生图额度。'}
              {!videoMissing && imageMissing && '尚未配置生图服务，请先在「设置 → 模型设置」配置生图模型。'}
            </p>
          )}
        </>
      )}
      {phase.kind === 'running' && (
        <>
          <p role="status">{phase.step ? `${phase.step} · 已完成 ${phase.done}/${indices.length}` : `正在${file ? '添加素材' : '生成画面'}，第 ${indices[phase.done] + 1} 镜 · 已完成 ${phase.done}/${indices.length}`}</p>
          <progress aria-label="制作进度" max={indices.length} value={phase.done} />
          {!file && <p>停止后保留已完成的候选，已发出的请求可能计费。</p>}
        </>
      )}
      {phase.kind === 'error' && <p role="alert">{phase.message}</p>}
      <footer>
        <button type="button" className="minor" onClick={cancel} autoFocus>
          {phase.kind === 'running' ? '停止' : phase.kind === 'error' ? '关闭' : '取消'}
        </button>
        {((phase.kind === 'error' && /尚未配置模型|未配置|模型授权|尚未配置生图/.test(phase.message))
          || (phase.kind === 'confirm' && !file && (videoMissing || imageMissing))) && (
          <button
            type="button"
            className="primary"
            onClick={() => {
              cancel();
              document.getElementById('musicSettings')?.click();
            }}
          >
            前往模型设置
          </button>
        )}
        {phase.kind === 'confirm' && (file || (!videoMissing && !imageMissing)) && <button type="button" className="primary" onClick={() => void run()}>
          {file ? '确认添加' : references ? `上传参考图并生成（${totalModelCalls} 次调用）` : `确认生成（${totalModelCalls} 次调用）`}
        </button>}
      </footer>
    </dialog>
  );
}
