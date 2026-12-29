import { useEffect, useState } from 'react';
import { LibrarySchema, type Cinema, type LibraryAsset, type Shot } from '@vmaker/shared';
import { rpc } from './rpc';

export function ImageReference({ id, charIds, sceneId, shot }: { id?: string; charIds?: string[]; sceneId?: string; shot?: number }) {
  const chars: string[] = [];
  const push = (v?: string) => {
    if (v && !chars.includes(v)) chars.push(v);
  };
  push(id);
  for (const v of charIds ?? []) push(v);
  const scene = sceneId && !chars.includes(sceneId) ? sceneId : undefined;
  if (chars.length === 0 && !scene) return null;
  return (
    <div className="cineRefPair">
      {chars.map((charId, idx) => (
        <figure className="cineReference" key={charId}>
          <img src={`/media/${charId}.jpg`} alt={`图${idx + 1} 角色参考图`} />
          <figcaption>
            {shot && `第 ${shot} 镜 · `}
            <b>图{idx + 1} · 角色参考图</b>（用于生图及视频首帧图，保持人物一致）
          </figcaption>
        </figure>
      ))}
      {scene && (
        <figure className="cineReference">
          <img src={`/media/${scene}.jpg`} alt={`图${chars.length + 1} 场景参考图`} />
          <figcaption>
            {shot && `第 ${shot} 镜 · `}
            <b>图{chars.length + 1} · 场景参考图</b>（用于生图及视频首帧图，保持场景一致）
          </figcaption>
        </figure>
      )}
    </div>
  );
}

export function ReferencePicker({ shots, value, sceneValue, cinema, change, changeScene }: {
  shots: Shot[];
  value?: string;
  sceneValue?: string;
  cinema?: Cinema;
  change: (value: string) => void;
  changeScene?: (value: string) => void;
}) {
  const [libraryAssets, setLibraryAssets] = useState<LibraryAsset[]>([]);

  useEffect(() => {
    const controller = new AbortController();
    rpc<unknown>('library.list.all', {}, { signal: controller.signal })
      .then((raw) => {
        if (!controller.signal.aborted) setLibraryAssets(LibrarySchema.parse(raw).assets);
      })
      .catch(() => { /* 素材库未加载时仍可选当前工程图片 */ });
    return () => controller.abort();
  }, []);

  const charOptions = new Map<string, string>();
  const sceneOptions = new Map<string, string>();

  // 1) 当前已选素材优先
  const boundChar = cinema?.characterAsset;
  if (boundChar?.portrait?.id) charOptions.set(boundChar.portrait.id, `已选人物定妆图 · ${boundChar.name}`);
  if (boundChar?.design?.sheet) charOptions.set(boundChar.design.sheet, `已选人物设计图 · ${boundChar.name}`);
  for (const extra of cinema?.characterAssets ?? []) {
    if (extra.portrait?.id && !charOptions.has(extra.portrait.id)) {
      charOptions.set(extra.portrait.id, `已选人物定妆图 · ${extra.name}`);
    }
  }
  if (cinema?.sceneAsset?.image?.id) {
    sceneOptions.set(cinema.sceneAsset.image.id, `已选场景图 · ${cinema.sceneAsset.name}`);
  }

  // 2) 素材库里所有带图的人物与场景
  for (const a of libraryAssets) {
    if (a.kind === 'character') {
      if (a.portrait?.id && !charOptions.has(a.portrait.id)) {
        charOptions.set(a.portrait.id, `素材库人物 · ${a.name}`);
      } else if (a.design?.sheet && !charOptions.has(a.design.sheet)) {
        charOptions.set(a.design.sheet, `素材库设计图 · ${a.name}`);
      }
    } else if (a.kind === 'scene' && a.image?.id && !sceneOptions.has(a.image.id)) {
      sceneOptions.set(a.image.id, `素材库场景 · ${a.name}`);
    }
  }

  // 3) 当前工程已生成/导入的镜头图片
  shots.forEach((s, i) => {
    [...s.choices, s.placed].forEach(({ image, title }, j) => {
      if (!image) return;
      const version = j === s.choices.length ? '上片' : `候选 ${j + 1}`;
      const label = `本片第 ${i + 1} 镜 · ${version} · ${title}`;
      if (!charOptions.has(image.id)) charOptions.set(image.id, label);
      if (!sceneOptions.has(image.id)) sceneOptions.set(image.id, label);
    });
  });

  if (value && !charOptions.has(value)) charOptions.set(value, '已保存的角色参考图');
  if (sceneValue && !sceneOptions.has(sceneValue)) sceneOptions.set(sceneValue, '已保存的场景参考图');

  return (
    <div className="cinePickerGroup">
      <div className="cinePicker">
        <label htmlFor="cineRef">角色参考图</label>
        <select id="cineRef" name="reference" value={value ?? ''} onChange={event => change(event.target.value)}>
          <option value="">不上传角色参考图</option>
          {[...charOptions].map(([id, label]) => <option value={id} key={id}>{label}</option>)}
        </select>
        {!charOptions.size && <small>可在素材库生成/上传人物定妆图，或先生成镜头图片</small>}
        {value && (
          <figure className="cineReference">
            <img src={`/media/${value}.jpg`} alt="已选角色参考" />
            <figcaption>生图与 H3 视频（先按参考图生成首帧图）都会使用，保证跨镜头人物一致；3D 动画不上传</figcaption>
          </figure>
        )}
      </div>
      {changeScene && (
        <div className="cinePicker">
          <label htmlFor="cineSceneRef">场景参考图</label>
          <select id="cineSceneRef" name="sceneReference" value={sceneValue ?? ''}
            onChange={event => changeScene(event.target.value)}>
            <option value="">不上传场景参考图</option>
            {[...sceneOptions].map(([id, label]) => <option value={id} key={id}>{label}</option>)}
          </select>
          {!sceneOptions.size && <small>可在「素材库 → 场景 → 新建场景」用生图模型生成或上传场景图</small>}
          {sceneValue && (
            <figure className="cineReference">
              <img src={`/media/${sceneValue}.jpg`} alt="已选场景参考" />
              <figcaption>与角色参考图可同时发送，保持跨镜头场景一致</figcaption>
            </figure>
          )}
        </div>
      )}
    </div>
  );
}
