import { useId, useState } from 'react';
import { OutfitSchema, type CharacterParts, type Outfit } from '@vmaker/shared';
import { fitOutfit, generateSheet, imageUrl, type Action, type Rows, type Run, type Sheet } from './characterParts';
import { OutfitSelect } from './PartSelect';
import { importVisual } from './shotCreation';
import { Icon } from './ui';

function OutfitSettings({ outfit, change, show }: {
  outfit: Outfit; change(outfit: Outfit): void; show(src: string, title: string): void;
}) {
  const uid = useId();
  const image = imageUrl(outfit.texture);
  return <>
    <div className="partLine">
      <button type="button" className="partFabric" onClick={() => show(image, '布料贴图')} aria-haspopup="dialog">
        <img src={image} alt="放大衣料贴图" />
      </button>
      <label htmlFor={uid + 'name'}>服装名称
        <input id={uid + 'name'} name="outfitName" type="text" maxLength={24} value={outfit.name}
          onChange={e => change({ ...outfit, name: e.target.value })}/>
      </label>
      <label htmlFor={uid + 'color'}>拼布
        <input type="color" id={uid + 'color'} name="color" value={outfit.color}
          onChange={e => change({ ...outfit, color: e.target.value })}/>
      </label>
      <label htmlFor={uid + 'trim'}>镶边
        <input type="color" id={uid + 'trim'} name="trim" value={outfit.trim}
          onChange={e => change({ ...outfit, trim: e.target.value })}/>
      </label>
    </div>
    <div className="partPair">
      {([['hem', '衣摆宽度', .85, 1.3], ['sleeve', '袖宽', .85, 1.3], ['fold', '褶皱', .7, 1.3], ['repeat', '纹理重复', .5, 3]] as const)
        .map(([key, label, min, max]) => <label key={key} htmlFor={uid + key}>{label} · {outfit[key].toFixed(2)} 倍
          <input type="range" id={uid + key} name={key} min={min} max={max} step=".01" value={outfit[key]}
            onChange={e => change({ ...outfit, [key]: e.target.valueAsNumber })}/>
        </label>)}
    </div>
    {!outfit.name.trim() && <p role="alert">请填写服装名称。</p>}
  </>;
}

type Fields = {
  projectId?: string; src: string; action: Action; style: Outfit['style']; outfit?: Outfit; rows: Rows;
  change(outfit?: Outfit): void; parts?: CharacterParts; run: Run; show(src: string, title: string): void;
};

export function OutfitFields({ projectId, src, action, style, outfit, rows, change, parts, run, show }: Fields) {
  const uid = useId();
  const [description, describe] = useState(outfit?.description ?? '');
  const [pending, keep] = useState<Sheet>();
  const template = pending ? 'data:image/jpeg;base64,' + pending.reference : outfit?.reference && imageUrl(outfit.reference);
  const design = pending?.sheet ?? outfit?.sheet;

  function upload(file: File) {
    run('正在导入衣料贴图', async signal => {
      const { image } = await importVisual(file, signal, 'texture');
      if (!image) throw new Error('衣料贴图需要图片，请换一张图片。');
      const name = Array.from(file.name.replace(/\.[^.]+$/, '').trim()).slice(0, 24).join('') || '新装';
      if (signal.aborted) return;
      change(OutfitSchema.parse({
        id: crypto.randomUUID(), name, style, texture: image.id,
        color: outfit?.color ?? '#e9deca', trim: outfit?.trim ?? '#a58655',
        hem: outfit?.hem, sleeve: outfit?.sleeve, fold: outfit?.fold, repeat: outfit?.repeat,
      }));
      describe('');
      keep(undefined);
      return '已导入贴图，可调整尺寸和纹理。';
    });
  }

  async function fit(input: Sheet, signal: AbortSignal) {
    const result = await fitOutfit(input, signal);
    if (signal.aborted) return;
    change(result);
    keep(undefined);
    return '已在本机拟合贴图和衣形，可对照总图微调。';
  }

  function generate() {
    run('正在渲染参考、生成换装总图并拟合', async signal => {
      const board = await generateSheet(projectId, src, action, style, rows, description.trim(), signal);
      if (signal.aborted) return;
      keep(board);
      return fit(board, signal);
    });
  }

  return <>
    <OutfitSelect outfit={outfit} style={style} parts={parts} change={next => {
      change(next); describe(next?.description ?? ''); keep(undefined);
    }}/>
    {outfit && <OutfitSettings outfit={outfit} change={change} show={show} />}
    {design && <div className="partSheets">
      {template && <button type="button" aria-haspopup="dialog" onClick={() => show(template, '骨模参考总图')}>
        <img src={template} alt="" />骨模参考
      </button>}
      <button type="button" aria-haspopup="dialog" onClick={() => show(imageUrl(design), '换装总图')}>
        <img src={imageUrl(design)} alt="" />换装总图
      </button>
    </div>}
    {pending && <button type="button" className="minor" onClick={() => run('本机正在重新拟合', signal => fit(pending, signal))}>
      用这张总图重试拟合 · 本机处理
    </button>}
    <label htmlFor={uid + 'file'}>本地导入布料贴图
      <input type="file" id={uid + 'file'} name="fabric" accept="image/png,image/jpeg,image/webp" onChange={ev => {
        const file = ev.target.files?.[0];
        ev.target.value = '';
        if (file) upload(file);
      }}/>
    </label>
    <label htmlFor={uid + 'prompt'}>描述新服装
      <textarea id={uid + 'prompt'} name="outfitPrompt" value={description} rows={2} maxLength={500}
        onChange={ev => describe(ev.target.value)} placeholder="墨青色丝绸，袖口和下摆绣暗金竹叶。" />
    </label>
    <p id={uid + 'fee'}>保留角色原有姿态生成换装总图（24 列 × {rows} 行）并自动拟合，调用 1 次生图模型。</p>
    <button type="button" className="assetPick" disabled={!description.trim()} aria-describedby={uid + 'fee'} onClick={generate}>
      <Icon name="spark"/>已选生图服务生成换装总图
    </button>
  </>;
}
