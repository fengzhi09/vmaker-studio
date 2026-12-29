import { useEffect, useMemo, useRef, useState } from 'react';
import {
  assetLimits,
  builtinAssets,
  extractScriptPrep,
  LibrarySchema,
  type ImageAsset,
  type Library,
  type LibraryAsset,
  type Project,
  type TripoStatus,
} from '@vmaker/shared';
import { buildModelFromImage, type Model3dEngine } from './imageTo3d';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import { usageContext } from './usage';
import { Icon } from './ui';
import './ScriptPrepPanel.css';

type SceneAsset = Extract<LibraryAsset, { kind: 'scene' }>;
type CharacterAsset = Extract<LibraryAsset, { kind: 'character' }>;

type PrepSceneItem = {
  key: string;
  name: string;
  brief: string;
  shotIndices: number[];
  existing?: SceneAsset;
  makeImage: boolean;
  uploadedImageId?: string;
  make3d: boolean;
  modelEngine: Model3dEngine;
  doneStatus?: string;
};

type PrepCharItem = {
  name: string;
  brief: string;
  lineCount: number;
  shotIndices: number[];
  voice: string;
  existing?: CharacterAsset;
  makeImage: boolean;
  uploadedImageId?: string;
  make3d: boolean;
  modelEngine: Model3dEngine;
  doneStatus?: string;
};

async function importLocalImage(file: File, signal: AbortSignal): Promise<ImageAsset> {
  if (!file.size || file.size > 64 * 1024 * 1024) throw new Error('请选择不超过 64 MiB 的非空图片');
  const response = await fetch('/media/import', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: file,
    signal,
  });
  const result = await response.json();
  if (!response.ok || !result?.image?.id) throw new Error(result?.error || '图片导入失败');
  return result.image as ImageAsset;
}

function summarize(raw: string, limit: number, fallback: string): string {
  const clean = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return clean ? Array.from(clean).slice(0, limit).join('') : fallback;
}

function bindAssetsToProject(
  project: Project,
  prep: ReturnType<typeof extractScriptPrep>,
  sceneMap: Map<string, SceneAsset>,
  charMap: Map<string, CharacterAsset>,
): Project {
  const shots = project.shots.map((shot, idx) => {
    const sceneKey = prep.shotScenes[idx];
    const sceneAsset = sceneKey ? sceneMap.get(sceneKey) : undefined;
    const charNames = prep.shotCharacters[idx] ?? [];
    const boundChars = charNames.map((n) => charMap.get(n)).filter((c): c is CharacterAsset => Boolean(c));
    if (!sceneAsset && boundChars.length === 0) return shot;
    const primary = boundChars[0];
    const nextCinema = {
      ...shot.cinema,
      ...(sceneAsset ? { sceneAsset } : {}),
      ...(sceneAsset?.image?.id && !shot.cinema?.sceneReference ? { sceneReference: sceneAsset.image.id } : {}),
      ...(primary ? { characterAsset: primary } : {}),
      ...(boundChars.length > 1 ? { characterAssets: boundChars.slice(0, 6) } : {}),
      ...(primary && !shot.cinema?.reference && (primary.portrait?.id || primary.design?.sheet)
        ? { reference: primary.portrait?.id ?? primary.design?.sheet }
        : {}),
    };
    return { ...shot, cinema: nextCinema };
  });
  return { ...project, shots };
}

export function ScriptPrepPanel({
  scriptText,
  baseProject,
  seriesName,
  route = 'custom',
  onBack,
  onComplete,
}: {
  scriptText: string;
  baseProject: Project;
  seriesName?: string;
  route?: 'mv' | 'product' | 'custom';
  onBack: () => void;
  onComplete: (enriched: Project) => Promise<void>;
}) {
  const prep = useMemo(() => extractScriptPrep(scriptText), [scriptText]);
  const [loading, setLoading] = useState(true);
  const [library, setLibrary] = useState<Library>({ revision: 0, assets: [] });
  const [imageReady, setImageReady] = useState(false);
  const [imageModelName, setImageModelName] = useState('');
  const [tripoStatus, setTripoStatus] = useState<TripoStatus>({ configured: false, region: 'ov', source: 'none' });
  const [scenes, setScenes] = useState<PrepSceneItem[]>([]);
  const [chars, setChars] = useState<PrepCharItem[]>([]);
  const [running, setRunning] = useState(false);
  const [progressText, setProgressText] = useState('');
  const [progressDone, setProgressDone] = useState(0);
  const [progressTotal, setProgressTotal] = useState(0);
  const [error, setError] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    Promise.all([
      rpc<unknown>('library.list.all', {}, { signal: controller.signal }).then((r) => LibrarySchema.parse(r)),
      rpc<{ image?: string }>('media.ai.status', {}, { signal: controller.signal }).catch(() => ({ image: '' })),
      rpc<TripoStatus>('tripo.status', {}, { signal: controller.signal }).catch(
        (): TripoStatus => ({ configured: false, region: 'ov', source: 'none' }),
      ),
    ])
      .then(([lib, ai, tripo]) => {
        if (controller.signal.aborted) return;
        setLibrary(lib);
        const hasImg = Boolean(ai?.image);
        setImageReady(hasImg);
        setImageModelName(ai?.image ?? '');
        setTripoStatus(tripo);
        const prefer3d = route === 'product' || route === 'mv' || baseProject.shots.every((s) => s.form === 'animation');

        const scopeKey = seriesName?.trim() ?? '';
        setScenes(prep.scenes.map((sc) => {
          const existing = lib.assets.find((a): a is SceneAsset => a.kind === 'scene' && a.name === sc.name && (a.series ?? '') === scopeKey);
          const hasExistingImage = Boolean(existing?.image?.id);
          const hasExistingModel = Boolean(existing?.modelSrc);
          const directAi3d = prefer3d && !hasExistingModel;
          return {
            key: sc.key,
            name: sc.name,
            brief: existing?.image?.brief ?? existing?.description ?? sc.brief,
            shotIndices: sc.shotIndices,
            existing,
            makeImage: !hasExistingImage && hasImg,
            make3d: directAi3d,
            modelEngine: route === 'product' ? 'sculta' : directAi3d ? 'code' : 'threejs',
          };
        }));

        setChars(prep.characters.map((ch) => {
          const existing = lib.assets.find((a): a is CharacterAsset => a.kind === 'character' && a.name === ch.name && (a.series ?? '') === scopeKey);
          const hasExistingImg = Boolean(existing?.portrait?.id || existing?.design?.sheet);
          const hasExistingModel = Boolean(existing?.modelSrc || existing?.design?.src);
          return {
            name: ch.name,
            brief: existing?.portrait?.brief ?? existing?.design?.brief ?? ch.brief,
            lineCount: ch.lineCount,
            shotIndices: ch.shotIndices,
            voice: existing?.voice ?? '',
            existing,
            makeImage: !hasExistingImg && hasImg,
            make3d: prefer3d && !hasExistingModel && (!hasExistingImg ? hasImg : true),
            modelEngine: tripo.configured ? 'tripo' : 'character-rig',
          };
        }));
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError('读取素材库或服务状态失败：' + errorText(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [prep]);

  const stats = useMemo(() => {
    const imgScenes = scenes.filter((s) => s.makeImage && !s.uploadedImageId).length;
    const imgChars = chars.filter((c) => c.makeImage && !c.uploadedImageId).length;
    const m3dScenes = scenes.filter((s) => s.make3d && (s.modelEngine === 'code' || s.modelEngine === 'sculta' || s.makeImage || s.uploadedImageId || s.existing?.image?.id)).length;
    const m3dChars = chars.filter((c) => c.make3d && (c.makeImage || c.uploadedImageId || c.existing?.portrait?.id || c.existing?.design?.sheet)).length;
    const reused = scenes.filter((s) => s.existing && !s.makeImage && !s.uploadedImageId && !s.make3d).length
      + chars.filter((c) => c.existing && !c.makeImage && !c.uploadedImageId && !c.make3d).length;
    const skipped = scenes.filter((s) => !s.existing && !s.makeImage && !s.uploadedImageId && !s.make3d).length
      + chars.filter((c) => !c.existing && !c.makeImage && !c.uploadedImageId && !c.make3d).length;
    return { imgScenes, imgChars, m3dScenes, m3dChars, totalImg: imgScenes + imgChars, total3d: m3dScenes + m3dChars, reused, skipped };
  }, [scenes, chars]);

  async function handleUpload(kind: 'scene' | 'character', idx: number, file: File) {
    if (running) return;
    setError('');
    const controller = new AbortController();
    try {
      const img = await importLocalImage(file, controller.signal);
      if (kind === 'scene') {
        setScenes((prev) => prev.map((item, i) => i === idx ? { ...item, uploadedImageId: img.id, makeImage: false } : item));
      } else {
        setChars((prev) => prev.map((item, i) => i === idx ? { ...item, uploadedImageId: img.id, makeImage: false } : item));
      }
    } catch (err) {
      setError(errorText(err));
    }
  }

  async function skipAllAndCreate() {
    if (running) return;
    setRunning(true);
    setError('');
    try {
      const sceneMap = new Map<string, SceneAsset>();
      for (const s of scenes) if (s.existing) sceneMap.set(s.key, s.existing);
      const charMap = new Map<string, CharacterAsset>();
      for (const c of chars) if (c.existing) charMap.set(c.name, c.existing);
      await onComplete(bindAssetsToProject(baseProject, prep, sceneMap, charMap));
    } catch (err) {
      setError(errorText(err));
      setRunning(false);
    }
  }

  async function executeSelected() {
    if (running) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setError('');

    const totalSteps = stats.totalImg + stats.total3d + scenes.filter((s) => s.uploadedImageId).length + chars.filter((c) => c.uploadedImageId).length;
    setProgressTotal(Math.max(1, totalSteps));
    setProgressDone(0);

    let done = 0;
    let currentLib = library;
    const sceneMap = new Map<string, SceneAsset>();
    const charMap = new Map<string, CharacterAsset>();
    for (const s of scenes) if (s.existing) sceneMap.set(s.key, s.existing);
    for (const c of chars) if (c.existing) charMap.set(c.name, c.existing);

    const advance = (label: string) => {
      done += 1;
      setProgressDone(done);
      setProgressText(label);
    };

    try {
      // 1. 场景：先生图（或用上传图）→ 若勾选 3D 场景建模则由图片生成 3D 场景 → 存入素材库
      for (let i = 0; i < scenes.length; i += 1) {
        const item = scenes[i];
        const needsWork = item.makeImage || Boolean(item.uploadedImageId) || item.make3d;
        if (!needsWork) continue;
        controller.signal.throwIfAborted();

        let imageId = item.uploadedImageId ?? item.existing?.image?.id;
        let imageModel = item.uploadedImageId ? 'local' : item.existing?.image?.model;

        if (item.makeImage && !item.uploadedImageId) {
          setProgressText(`正在生成场景图「${item.name}」…`);
          const prompt = `宽屏 16:9 影视场景概念设定图，纯场景空镜无人物、无文字水印：${item.brief}`;
          const img = await rpc<ImageAsset>('media.image.generate', {
            prompt: Array.from(prompt).slice(0, 1500).join(''),
            ...usageContext(baseProject.id),
          }, { signal: controller.signal });
          imageId = img.id;
          imageModel = img.model;
          advance(`场景图「${item.name}」已完成`);
        } else if (item.uploadedImageId) {
          advance(`已使用本地场景图「${item.name}」`);
        }

        let modelSrc = item.existing?.modelSrc;
        if (item.make3d && (imageId || item.modelEngine === 'code' || item.modelEngine === 'sculta')) {
          const built = await buildModelFromImage({
            kind: 'scene',
            name: item.name,
            ...(imageId ? { imageId } : {}),
            brief: item.brief,
            engine: item.modelEngine,
            ...(seriesName?.trim() ? { series: seriesName.trim() } : {}),
            region: tripoStatus.region,
            projectId: baseProject.id,
            signal: controller.signal,
            onProgress: (txt) => setProgressText(txt),
          });
          if (built.modelSrc) modelSrc = built.modelSrc;
          advance(`3D 场景/产品建模「${item.name}」已完成并存入 3D 模型库`);
        }

        if (imageId || modelSrc) {
          const isExistingCustom = item.existing && !builtinAssets.some((b) => b.id === item.existing!.id);
          const sceneAsset: SceneAsset = {
            id: isExistingCustom ? item.existing!.id : crypto.randomUUID(),
            kind: 'scene',
            name: item.name,
            model: item.existing?.model ?? 'city',
            color: item.existing?.color ?? '#ff502d',
            description: summarize(item.brief, assetLimits.scene, item.name),
            ...(seriesName ? { series: seriesName } : item.existing?.series ? { series: item.existing.series } : {}),
            ...(imageId ? {
              image: {
                id: imageId,
                brief: Array.from(item.brief).slice(0, 500).join(''),
                ...(imageModel ? { model: imageModel } : {}),
              },
            } : {}),
            ...(modelSrc ? { modelSrc } : {}),
          };
          const savedLib = LibrarySchema.parse(await rpc<unknown>('library.save.one', {
            revision: currentLib.revision,
            asset: sceneAsset,
          }, { signal: controller.signal }));
          currentLib = savedLib;
          setLibrary(savedLib);
          sceneMap.set(item.key, sceneAsset);
          setScenes((prev) => prev.map((x, idx) => idx === i ? {
            ...x,
            existing: sceneAsset,
            doneStatus: modelSrc ? (imageId ? '已出图并完成 3D 建模' : '已完成 AI 3D 建模（含 M4 自审）') : '已出图并入库',
          } : x));
        }
      }

      // 2. 人物：先生定妆图（或用上传图）→ 若勾选 3D 人物建模则由图片生成 3D 人物 → 存入素材库
      for (let i = 0; i < chars.length; i += 1) {
        const item = chars[i];
        const needsWork = item.makeImage || Boolean(item.uploadedImageId) || item.make3d;
        if (!needsWork) continue;
        controller.signal.throwIfAborted();

        let imageId = item.uploadedImageId ?? item.existing?.portrait?.id ?? item.existing?.design?.sheet;
        let imageModel = item.uploadedImageId ? 'local' : item.existing?.portrait?.model;

        if (item.makeImage && !item.uploadedImageId) {
          setProgressText(`正在生成人物定妆图「${item.name}」…`);
          const prompt = `宽屏 16:9 影视角色定妆照，人物居中清晰、正面半身至全身、光影自然、无文字水印：${item.brief}`;
          const img = await rpc<ImageAsset>('media.image.generate', {
            prompt: Array.from(prompt).slice(0, 1500).join(''),
            ...usageContext(baseProject.id),
          }, { signal: controller.signal });
          imageId = img.id;
          imageModel = img.model;
          advance(`人物定妆图「${item.name}」已完成`);
        } else if (item.uploadedImageId) {
          advance(`已使用本地人物图「${item.name}」`);
        }

        let modelSrc = item.existing?.modelSrc;
        let design = item.existing?.design;
        if (item.make3d && imageId) {
          const built = await buildModelFromImage({
            kind: 'character',
            name: item.name,
            imageId,
            brief: item.brief,
            engine: item.modelEngine,
            ...(seriesName?.trim() ? { series: seriesName.trim() } : {}),
            region: tripoStatus.region,
            projectId: baseProject.id,
            signal: controller.signal,
            onProgress: (txt) => setProgressText(txt),
          });
          if (built.modelSrc) modelSrc = built.modelSrc;
          if (built.design) design = built.design;
          advance(`3D 人物建模「${item.name}」已完成并存入 3D 模型库`);
        }

        if (imageId) {
          const isExistingCustom = item.existing && !builtinAssets.some((b) => b.id === item.existing!.id);
          const cleanVoice = item.voice.trim();
          const charAsset: CharacterAsset = {
            id: isExistingCustom ? item.existing!.id : crypto.randomUUID(),
            kind: 'character',
            name: item.name,
            model: item.existing?.model ?? 'man',
            color: item.existing?.color ?? '#384e71',
            description: summarize(item.brief, assetLimits.character, item.name),
            ...(seriesName ? { series: seriesName } : item.existing?.series ? { series: item.existing.series } : {}),
            portrait: {
              id: imageId,
              brief: Array.from(item.brief).slice(0, 500).join(''),
              ...(imageModel ? { model: imageModel } : {}),
            },
            ...(design ? { design } : {}),
            ...(modelSrc ? { modelSrc } : {}),
            ...(cleanVoice ? { voice: cleanVoice, speed: item.existing?.speed ?? 1 } : {}),
          };
          const savedLib = LibrarySchema.parse(await rpc<unknown>('library.save.one', {
            revision: currentLib.revision,
            asset: charAsset,
          }, { signal: controller.signal }));
          currentLib = savedLib;
          setLibrary(savedLib);
          charMap.set(item.name, charAsset);
          setChars((prev) => prev.map((x, idx) => idx === i ? { ...x, existing: charAsset, doneStatus: (modelSrc || design?.src) ? '已出图并完成 3D 人物建模' : '已出图并入库' } : x));
        }
      }

      setProgressText('正在把已筹备的场景与人物自动绑定到本集分镜…');
      await onComplete(bindAssetsToProject(baseProject, prep, sceneMap, charMap));
    } catch (err) {
      if (controller.signal.aborted) {
        setError('已停止筹备，已完成并入库的场景与人物已保留在素材库中；可直接点「跳过剩余并创建分镜」。');
      } else {
        setError('筹备中断：' + errorText(err) + '（已完成项已入库，可取消失败项后继续或直接跳过建分镜）');
      }
      setRunning(false);
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
    }
  }

  return (
    <section className="prepWrap" aria-label="剧本通读与资产筹备清单">
      <div className="prepIntro">
        <p>
          已通读全稿（共 <b>{baseProject.shots.length}</b> 镜），识别出 <b>{scenes.length}</b> 处场景与 <b>{chars.length}</b> 位人物。
          开始制作前请逐项选择 <strong>做还是不做</strong>（素材库已有的老场景/老人物默认直接复用，不重复花钱）。
        </p>
        <div className="prepServiceTags">
          <span className={'prepTag ' + (imageReady ? 'ok' : 'warn')}>
            生图服务：{imageReady ? imageModelName : '未配置（可上传本地图或跳过）'}
          </span>
          <span className={'prepTag ' + (tripoStatus.configured ? 'ok' : 'neutral')}>
            Tripo 图生 3D：{tripoStatus.configured ? '已配置' : '未配置（3D 可选代码建模 / 骨骼拟合）'}
          </span>
        </div>
      </div>

      {loading ? (
        <p className="prepLoading">正在核对素材库已有资产与服务状态…</p>
      ) : (
        <div className="prepScroll">
          {scenes.length > 0 && (
            <div className="prepGroup">
              <div className="prepGroupHead">
                <h3>场景筹备（{scenes.length} 处）</h3>
                <div className="prepQuickBtns">
                  <button type="button" className="minor" disabled={running || !imageReady}
                    onClick={() => setScenes((prev) => prev.map((s) => s.existing?.image ? s : { ...s, makeImage: true }))}>
                    全选新场景生图
                  </button>
                  <button type="button" className="minor" disabled={running}
                    onClick={() => setScenes((prev) => prev.map((s) => ({ ...s, makeImage: false, make3d: false })))}>
                    全部跳过
                  </button>
                </div>
              </div>
              {scenes.map((item, idx) => {
                const hasImageSource = Boolean(item.makeImage || item.uploadedImageId || item.existing?.image?.id);
                return (
                  <article key={item.key} className="prepItem">
                    <div className="prepItemTop">
                      <div>
                        <strong>{item.name}</strong>
                        <small>出现于第 {item.shotIndices.map((n) => n + 1).join('、')} 镜</small>
                      </div>
                      {item.doneStatus ? (
                        <span className="prepBadge ok">{item.doneStatus}</span>
                      ) : item.existing?.image ? (
                        <span className="prepBadge ok">素材库已有 · 默认复用</span>
                      ) : item.uploadedImageId ? (
                        <span className="prepBadge ok">已选本地图</span>
                      ) : (
                        <span className="prepBadge new">本集新场景</span>
                      )}
                    </div>
                    <textarea
                      rows={2}
                      maxLength={500}
                      disabled={running}
                      value={item.brief}
                      aria-label={`场景 ${item.name} 描述`}
                      onChange={(ev) => setScenes((prev) => prev.map((s, i) => i === idx ? { ...s, brief: ev.target.value } : s))}
                    />
                    <div className="prepControls">
                      <label className="prepCheck">
                        <input
                          type="checkbox"
                          checked={item.makeImage}
                          disabled={running || !imageReady || Boolean(item.uploadedImageId)}
                          onChange={(ev) => setScenes((prev) => prev.map((s, i) => i === idx
                            ? { ...s, makeImage: ev.target.checked, make3d: ev.target.checked || s.existing?.image ? s.make3d : false }
                            : s))}
                        />
                        <span>{item.existing?.image ? '重新生成场景图' : '制作场景图片'}</span>
                      </label>
                      <label className="prepUpload">
                        <Icon name="plus" />上传本地图
                        <input type="file" accept="image/jpeg,image/png,image/webp" disabled={running}
                          onChange={(ev) => {
                            const f = ev.currentTarget.files?.[0];
                            ev.currentTarget.value = '';
                            if (f) void handleUpload('scene', idx, f);
                          }} />
                      </label>
                      <label className="prepCheck">
                        <input
                          type="checkbox"
                          checked={item.make3d}
                          disabled={running}
                          onChange={(ev) => setScenes((prev) => prev.map((s, i) => i === idx ? {
                            ...s,
                            make3d: ev.target.checked,
                            modelEngine: ev.target.checked && !hasImageSource ? 'code' : s.modelEngine,
                          } : s))}
                        />
                        <span>生成 3D {route === 'product' ? '产品/棚拍' : '场景'}模型（GLB）</span>
                      </label>
                      {item.make3d && (
                        <select
                          aria-label={`场景 ${item.name} 3D 建模方式`}
                          value={item.modelEngine}
                          disabled={running}
                          onChange={(ev) => setScenes((prev) => prev.map((s, i) => i === idx ? { ...s, modelEngine: ev.target.value as Model3dEngine } : s))}
                        >
                          <option value="sculta">Sculta Rust 精密 CAD + 五闸门自审（工业产品推荐）</option>
                          <option value="code">AI 声明式 3D 场景图 + 五闸门自审（舞台/场景推荐）</option>
                          <option value="threejs" disabled={!hasImageSource}>
                            Three.js 按场景图重建（GLB）{hasImageSource ? '' : ' · 需先选图'}
                          </option>
                          <option value="tripo" disabled={!tripoStatus.configured || !hasImageSource}>
                            Tripo 图生 3D (GLB){!tripoStatus.configured ? ' · 未配 Key' : !hasImageSource ? ' · 需先选图' : ''}
                          </option>
                        </select>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}

          {chars.length > 0 && (
            <div className="prepGroup">
              <div className="prepGroupHead">
                <h3>人物筹备（{chars.length} 位）</h3>
                <div className="prepQuickBtns">
                  <button type="button" className="minor" disabled={running || !imageReady}
                    onClick={() => setChars((prev) => prev.map((c) => (c.existing?.portrait || c.existing?.design) ? c : { ...c, makeImage: true }))}>
                    全选新人物生图
                  </button>
                  <button type="button" className="minor" disabled={running}
                    onClick={() => setChars((prev) => prev.map((c) => ({ ...c, makeImage: false, make3d: false })))}>
                    全部跳过
                  </button>
                </div>
              </div>
              {chars.map((item, idx) => {
                const hasImageSource = Boolean(item.makeImage || item.uploadedImageId || item.existing?.portrait?.id || item.existing?.design?.sheet);
                return (
                  <article key={item.name} className="prepItem">
                    <div className="prepItemTop">
                      <div>
                        <strong>{item.name}</strong>
                        <small>{item.lineCount} 句台词 · 出现于第 {item.shotIndices.map((n) => n + 1).join('、')} 镜</small>
                      </div>
                      {item.doneStatus ? (
                        <span className="prepBadge ok">{item.doneStatus}</span>
                      ) : (item.existing?.portrait || item.existing?.design) ? (
                        <span className="prepBadge ok">素材库已有 · 默认复用</span>
                      ) : item.uploadedImageId ? (
                        <span className="prepBadge ok">已选本地图</span>
                      ) : (
                        <span className="prepBadge new">本集新人物</span>
                      )}
                    </div>
                    <textarea
                      rows={2}
                      maxLength={500}
                      disabled={running}
                      value={item.brief}
                      aria-label={`人物 ${item.name} 外貌描述`}
                      onChange={(ev) => setChars((prev) => prev.map((c, i) => i === idx ? { ...c, brief: ev.target.value } : c))}
                    />
                    <div className="prepControls">
                      <label className="prepCheck">
                        <input
                          type="checkbox"
                          checked={item.makeImage}
                          disabled={running || !imageReady || Boolean(item.uploadedImageId)}
                          onChange={(ev) => setChars((prev) => prev.map((c, i) => i === idx
                            ? { ...c, makeImage: ev.target.checked, make3d: ev.target.checked || c.existing?.portrait ? c.make3d : false }
                            : c))}
                        />
                        <span>{(item.existing?.portrait || item.existing?.design) ? '重新生成人物图' : '制作人物定妆图'}</span>
                      </label>
                      <label className="prepUpload">
                        <Icon name="plus" />上传本地图
                        <input type="file" accept="image/jpeg,image/png,image/webp" disabled={running}
                          onChange={(ev) => {
                            const f = ev.currentTarget.files?.[0];
                            ev.currentTarget.value = '';
                            if (f) void handleUpload('character', idx, f);
                          }} />
                      </label>
                      <label className="prepCheck">
                        <input
                          type="checkbox"
                          checked={item.make3d}
                          disabled={running || !hasImageSource}
                          onChange={(ev) => setChars((prev) => prev.map((c, i) => i === idx ? { ...c, make3d: ev.target.checked } : c))}
                        />
                        <span>通过该图片做 3D 人物建模</span>
                      </label>
                      {item.make3d && (
                        <select
                          aria-label={`人物 ${item.name} 3D 建模方式`}
                          value={item.modelEngine}
                          disabled={running}
                          onChange={(ev) => setChars((prev) => prev.map((c, i) => i === idx ? { ...c, modelEngine: ev.target.value as Model3dEngine } : c))}
                        >
                          <option value="tripo" disabled={!tripoStatus.configured}>
                            Tripo 图生 3D (GLB){tripoStatus.configured ? '' : ' · 未配置 Key'}
                          </option>
                          <option value="character-rig">本机设计图拟合骨骼 3D 人物</option>
                          <option value="code">代码 3D 人物几何建模</option>
                        </select>
                      )}
                      <input
                        type="text"
                        className="prepVoiceInput"
                        value={item.voice}
                        maxLength={100}
                        disabled={running}
                        placeholder="默认配音音色（选填）"
                        aria-label={`人物 ${item.name} 默认音色`}
                        onChange={(ev) => setChars((prev) => prev.map((c, i) => i === idx ? { ...c, voice: ev.target.value } : c))}
                      />
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </div>
      )}

      {running && (
        <div className="prepProgress" role="status" aria-live="polite">
          <div>
            <span>{progressText || '正在执行筹备任务…'}</span>
            <button type="button" className="minor" onClick={() => abortRef.current?.abort()}>停止</button>
          </div>
          <progress max={progressTotal} value={progressDone} />
        </div>
      )}

      {error && <p className="prepError" role="alert">{error}</p>}

      <div className="prepSummary">
        预计执行：生图 <b>{stats.totalImg}</b> 次（场景 {stats.imgScenes} + 人物 {stats.imgChars}）·
        3D 建模 <b>{stats.total3d}</b> 次（场景 {stats.m3dScenes} + 人物 {stats.m3dChars}）·
        直接复用老素材 <b>{stats.reused}</b> 项 · 暂不做 <b>{stats.skipped}</b> 项。
      </div>

      <footer className="prepFooter">
        <button type="button" className="minor" disabled={running} onClick={onBack}>← 返回修改剧本</button>
        <button type="button" className="minor" disabled={running} onClick={() => void skipAllAndCreate()}>
          全部跳过，先建分镜（0 次调用）
        </button>
        <button
          type="button"
          className="primary"
          disabled={running || loading}
          onClick={() => void executeSelected()}
        >
          {running
            ? '正在筹备…'
            : stats.totalImg + stats.total3d > 0
              ? `确认制作所选并建分镜（${stats.totalImg} 图 / ${stats.total3d} 建模）`
              : '绑定已有素材并建分镜'}
        </button>
      </footer>
    </section>
  );
}
