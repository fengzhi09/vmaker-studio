import { useEffect, useRef, useState } from 'react';
import { ModelSpecSchema, type ModelPart, type ModelSpec } from '@vmaker/shared';
import { errorText } from './projectUtils';
import './DraftStudio.css';

type Kind = 'scene' | 'character';

const SCENE_PRESETS: Record<string, { label: string; parts: ModelPart[] }> = {
  hotel: {
    label: '雨夜街角旅店',
    parts: [
      { name: '潮湿石板路面', shape: 'box', color: '#1b2430', position: [0, -0.1, 0], size: [12, 0.2, 10], rotation: [0, 0, 0], roughness: 0.3, metalness: 0.15 },
      { name: '旅店主立面建筑', shape: 'box', color: '#393230', position: [0, 2.6, -3.5], size: [7.6, 5.2, 1.4], rotation: [0, 0, 0], roughness: 0.78, metalness: 0.05 },
      { name: '暖黄玻璃大门', shape: 'box', color: '#f3b760', position: [0, 1.25, -2.75], size: [1.8, 2.5, 0.16], rotation: [0, 0, 0], roughness: 0.2, metalness: 0.1 },
      { name: '霓虹招牌灯箱', shape: 'box', color: '#58e0c0', position: [0, 3.65, -2.7], size: [3.4, 0.55, 0.2], rotation: [0, 0, 0], roughness: 0.25, metalness: 0.2 },
      { name: '左侧街角侧楼', shape: 'box', color: '#272c36', position: [-5.1, 2.3, -1.0], size: [2.2, 4.6, 5.2], rotation: [0, 0, 0], roughness: 0.8, metalness: 0.05 },
      { name: '右侧街角侧楼', shape: 'box', color: '#242a34', position: [5.1, 2.3, -1.0], size: [2.2, 4.6, 5.2], rotation: [0, 0, 0], roughness: 0.8, metalness: 0.05 },
      { name: '路灯灯柱', shape: 'cylinder', color: '#4c5664', position: [-2.8, 1.7, 0.4], size: [0.16, 3.4, 0.16], rotation: [0, 0, 0], roughness: 0.4, metalness: 0.6 },
      { name: '路灯暖光灯头', shape: 'sphere', color: '#ffd285', position: [-2.8, 3.45, 0.4], size: [0.42, 0.42, 0.42], rotation: [0, 0, 0], roughness: 0.15, metalness: 0.1 },
    ],
  },
  lobby: {
    label: '复古室内大堂',
    parts: [
      { name: '木质大厅地面', shape: 'box', color: '#3b2c22', position: [0, -0.1, 0], size: [11, 0.2, 9], rotation: [0, 0, 0], roughness: 0.5, metalness: 0.08 },
      { name: '主墙立面', shape: 'box', color: '#4b3f36', position: [0, 2.4, -3.4], size: [10.4, 4.8, 0.4], rotation: [0, 0, 0], roughness: 0.78, metalness: 0.04 },
      { name: '木质前台桌', shape: 'box', color: '#6b4730', position: [0, 0.55, -1.5], size: [3.8, 1.1, 0.9], rotation: [0, 0, 0], roughness: 0.55, metalness: 0.08 },
      { name: '左侧廊柱', shape: 'cylinder', color: '#594436', position: [-3.4, 2.3, -1.6], size: [0.42, 4.6, 0.42], rotation: [0, 0, 0], roughness: 0.6, metalness: 0.1 },
      { name: '右侧廊柱', shape: 'cylinder', color: '#594436', position: [3.4, 2.3, -1.6], size: [0.42, 4.6, 0.42], rotation: [0, 0, 0], roughness: 0.6, metalness: 0.1 },
      { name: '暖黄大堂吊灯', shape: 'sphere', color: '#ffcf78', position: [0, 3.7, -0.8], size: [0.75, 0.55, 0.75], rotation: [0, 0, 0], roughness: 0.2, metalness: 0.15 },
    ],
  },
  courtyard: {
    label: '江南庭院渡口',
    parts: [
      { name: '青石庭院地面', shape: 'box', color: '#36444e', position: [0, -0.1, 0], size: [12, 0.2, 10], rotation: [0, 0, 0], roughness: 0.55, metalness: 0.1 },
      { name: '白墙主立面', shape: 'box', color: '#dad6cc', position: [0, 2.1, -3.4], size: [8.4, 4.2, 0.45], rotation: [0, 0, 0], roughness: 0.85, metalness: 0.02 },
      { name: '黛瓦坡屋顶', shape: 'cone', color: '#2b313a', position: [0, 4.7, -3.4], size: [9.4, 1.6, 3.2], rotation: [0, 45, 0], roughness: 0.75, metalness: 0.05 },
      { name: '朱红木柱左', shape: 'cylinder', color: '#9c362e', position: [-2.6, 1.9, -2.3], size: [0.28, 3.8, 0.28], rotation: [0, 0, 0], roughness: 0.55, metalness: 0.06 },
      { name: '朱红木柱右', shape: 'cylinder', color: '#9c362e', position: [2.6, 1.9, -2.3], size: [0.28, 3.8, 0.28], rotation: [0, 0, 0], roughness: 0.55, metalness: 0.06 },
      { name: '暖红灯笼灯', shape: 'sphere', color: '#ff7048', position: [0, 3.2, -2.3], size: [0.46, 0.58, 0.46], rotation: [0, 0, 0], roughness: 0.2, metalness: 0.05 },
    ],
  },
};

const CHAR_PRESETS: Record<string, { label: string; parts: ModelPart[] }> = {
  detective: {
    label: '风衣侦探',
    parts: [
      { name: '头部', shape: 'sphere', color: '#e6c2a8', position: [0, 1.56, 0], size: [0.24, 0.28, 0.24], rotation: [0, 0, 0], roughness: 0.65, metalness: 0.02 },
      { name: '短发剪影', shape: 'sphere', color: '#23262d', position: [0, 1.64, -0.02], size: [0.26, 0.18, 0.26], rotation: [0, 0, 0], roughness: 0.85, metalness: 0.02 },
      { name: '风衣躯干', shape: 'cylinder', color: '#3b434f', position: [0, 1.0, 0], size: [0.44, 0.86, 0.28], rotation: [0, 0, 0], roughness: 0.78, metalness: 0.05 },
      { name: '左臂', shape: 'cylinder', color: '#3b434f', position: [-0.31, 1.12, 0], size: [0.13, 0.62, 0.13], rotation: [0, 0, 8], roughness: 0.78, metalness: 0.05 },
      { name: '右臂', shape: 'cylinder', color: '#3b434f', position: [0.31, 1.12, 0], size: [0.13, 0.62, 0.13], rotation: [0, 0, -8], roughness: 0.78, metalness: 0.05 },
      { name: '左腿', shape: 'cylinder', color: '#23272f', position: [-0.12, 0.36, 0], size: [0.14, 0.72, 0.15], rotation: [0, 0, 0], roughness: 0.82, metalness: 0.03 },
      { name: '右腿', shape: 'cylinder', color: '#23272f', position: [0.12, 0.36, 0], size: [0.14, 0.72, 0.15], rotation: [0, 0, 0], roughness: 0.82, metalness: 0.03 },
      { name: '旧皮箱道具', shape: 'box', color: '#6b452d', position: [0.46, 0.66, 0.05], size: [0.14, 0.34, 0.44], rotation: [0, 0, 0], roughness: 0.55, metalness: 0.12 },
    ],
  },
  robe: {
    label: '古风长袍',
    parts: [
      { name: '头部', shape: 'sphere', color: '#ebd0bc', position: [0, 1.54, 0], size: [0.23, 0.27, 0.23], rotation: [0, 0, 0], roughness: 0.62, metalness: 0.02 },
      { name: '高束发髻', shape: 'sphere', color: '#1b1d22', position: [0, 1.72, -0.04], size: [0.14, 0.14, 0.14], rotation: [0, 0, 0], roughness: 0.82, metalness: 0.02 },
      { name: '上身长袍', shape: 'cylinder', color: '#dce4ea', position: [0, 1.12, 0], size: [0.38, 0.56, 0.24], rotation: [0, 0, 0], roughness: 0.75, metalness: 0.04 },
      { name: '长裙摆', shape: 'cone', color: '#ced8e2', position: [0, 0.46, 0], size: [0.68, 0.92, 0.52], rotation: [0, 0, 0], roughness: 0.78, metalness: 0.04 },
      { name: '腰带饰品', shape: 'torus', color: '#2e5984', position: [0, 0.92, 0], size: [0.36, 0.36, 0.14], rotation: [90, 0, 0], roughness: 0.5, metalness: 0.15 },
      { name: '广袖左', shape: 'cylinder', color: '#dce4ea', position: [-0.30, 1.12, 0], size: [0.16, 0.58, 0.16], rotation: [0, 0, 12], roughness: 0.76, metalness: 0.04 },
      { name: '广袖右', shape: 'cylinder', color: '#dce4ea', position: [0.30, 1.12, 0], size: [0.16, 0.58, 0.16], rotation: [0, 0, -12], roughness: 0.76, metalness: 0.04 },
      { name: '暖黄提灯', shape: 'sphere', color: '#ffcb6b', position: [0.46, 0.82, 0.15], size: [0.18, 0.24, 0.18], rotation: [0, 0, 0], roughness: 0.2, metalness: 0.1 },
    ],
  },
};

async function uploadCanvasJpeg(canvas: HTMLCanvasElement, signal: AbortSignal): Promise<string> {
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => b ? resolve(b) : reject(new Error('导出草稿图失败')), 'image/jpeg', 0.92);
  });
  const response = await fetch('/media/import', {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: blob,
    signal,
  });
  const data = await response.json();
  if (!response.ok || !data?.image?.id) throw new Error(data?.error || '草稿图上传失败');
  return String(data.image.id);
}

export function DraftStudio({ kind, spec, onChange, onExported, disabled }: {
  kind: Kind;
  spec?: ModelSpec;
  onChange: (next: ModelSpec) => void;
  onExported: (imageId: string, spec: ModelSpec) => void;
  disabled?: boolean;
}) {
  const presets = kind === 'scene' ? SCENE_PRESETS : CHAR_PRESETS;
  const firstKey = Object.keys(presets)[0]!;
  const currentSpec: ModelSpec = spec && spec.parts.length > 0 ? spec : { parts: presets[firstKey].parts };
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [angle, setAngle] = useState(kind === 'scene' ? 24 : 18);
  const [pitch, setPitch] = useState(kind === 'scene' ? 16 : 8);
  const [exporting, setExporting] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ x: number; y: number; angle: number; pitch: number } | null>(null);

  useEffect(() => {
    if (!spec || spec.parts.length === 0) onChange({ parts: presets[firstKey].parts });
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || typeof window.previewModel !== 'function') return;
    let active = true;
    Promise.resolve()
      .then(() => window.previewModel(canvas, currentSpec, [pitch, angle, 0]))
      .catch((err) => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [currentSpec, angle, pitch]);

  const activePart = currentSpec.parts[selectedIdx] ?? currentSpec.parts[0];

  function updatePart(patch: Partial<ModelPart>) {
    const nextParts = currentSpec.parts.map((p, i) => (i === selectedIdx ? { ...p, ...patch } : p));
    const parsed = ModelSpecSchema.safeParse({ parts: nextParts });
    if (parsed.success) onChange(parsed.data);
  }

  function addPart() {
    if (currentSpec.parts.length >= 64) return;
    const part: ModelPart = {
      name: kind === 'scene' ? `建筑体块 ${currentSpec.parts.length + 1}` : `配件 ${currentSpec.parts.length + 1}`,
      shape: 'box',
      color: '#74e8c5',
      position: [0, 1.2, 0],
      size: kind === 'scene' ? [1.6, 1.8, 1.6] : [0.3, 0.3, 0.3],
      rotation: [0, 0, 0],
      roughness: 0.65,
      metalness: 0.1,
    };
    const nextParts = [...currentSpec.parts, part];
    onChange({ parts: nextParts });
    setSelectedIdx(nextParts.length - 1);
  }

  function removePart() {
    if (currentSpec.parts.length <= 1) return;
    const nextParts = currentSpec.parts.filter((_, i) => i !== selectedIdx);
    onChange({ parts: nextParts });
    setSelectedIdx(Math.max(0, selectedIdx - 1));
  }

  async function exportThreeViewSheet() {
    if (exporting || disabled) return;
    if (typeof window.previewModel !== 'function') {
      setError('三维预览引擎尚未就绪，请稍候重试。');
      return;
    }
    setExporting(true);
    setError('');
    setStatus('正在从 Three.js 渲染三视图草稿…');
    const controller = new AbortController();
    try {
      const views: Array<{ label: string; rot: [number, number, number] }> = kind === 'scene'
        ? [
          { label: '正视立面草稿', rot: [4, 0, 0] },
          { label: '侧视纵深草稿', rot: [12, 42, 0] },
          { label: '俯视布局草稿', rot: [72, 0, 0] },
        ]
        : [
          { label: '正面三视图草稿', rot: [2, 0, 0] },
          { label: '侧面三视图草稿', rot: [2, 90, 0] },
          { label: '背面三视图草稿', rot: [2, 180, 0] },
        ];
      const cellCanvas = document.createElement('canvas');
      cellCanvas.width = 420;
      cellCanvas.height = 560;
      const out = document.createElement('canvas');
      out.width = 1280;
      out.height = 720;
      const ctx = out.getContext('2d')!;
      ctx.fillStyle = '#0e131a';
      ctx.fillRect(0, 0, 1280, 720);

      for (let i = 0; i < views.length; i += 1) {
        await window.previewModel(cellCanvas, currentSpec, views[i].rot);
        const x = 14 + i * 422;
        ctx.drawImage(cellCanvas, x, 20, 408, 680);
        ctx.strokeStyle = '#2c3540';
        ctx.lineWidth = 2;
        ctx.strokeRect(x, 20, 408, 680);
      }

      const imageId = await uploadCanvasJpeg(out, controller.signal);
      setStatus('已导出三视图草稿，可直接点下方按钮生成 All-in-One 总设计图！');
      onExported(imageId, currentSpec);
    } catch (err) {
      setError(errorText(err));
      setStatus('');
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="draftStudio">
      <div className="draftBar">
        <div className="draftPresets">
          {Object.entries(presets).map(([key, preset]) => (
            <button
              key={key}
              type="button"
              className="minor"
              disabled={disabled || exporting}
              onClick={() => { onChange({ parts: preset.parts }); setSelectedIdx(0); setStatus(''); }}
            >
              {preset.label}
            </button>
          ))}
        </div>
        <div className="draftAngles">
          <button type="button" className="minor" onClick={() => { setPitch(14); setAngle(26); }}>透视</button>
          <button type="button" className="minor" onClick={() => { setPitch(2); setAngle(0); }}>正视</button>
          <button type="button" className="minor" onClick={() => { setPitch(2); setAngle(90); }}>侧视</button>
          <button type="button" className="minor" onClick={() => { setPitch(74); setAngle(0); }}>俯视</button>
        </div>
      </div>

      <div className="draftBody">
        <div
          className="draftViewport"
          title="按住鼠标拖动旋转 Three.js 草稿视角"
          onPointerDown={(ev) => {
            ev.currentTarget.setPointerCapture(ev.pointerId);
            dragRef.current = { x: ev.clientX, y: ev.clientY, angle, pitch };
          }}
          onPointerMove={(ev) => {
            if (!dragRef.current) return;
            const dx = ev.clientX - dragRef.current.x;
            const dy = ev.clientY - dragRef.current.y;
            setAngle(Math.round(dragRef.current.angle + dx * 0.6));
            setPitch(Math.max(-45, Math.min(82, Math.round(dragRef.current.pitch + dy * 0.45))));
          }}
          onPointerUp={() => { dragRef.current = null; }}
        >
          <canvas ref={canvasRef} width={560} height={315} aria-label="Three.js 3D 草稿画布" />
          <span className="draftTip">拖动旋转预览 · 视角 {angle}° / 俯仰 {pitch}°</span>
        </div>

        {activePart && (
          <div className="draftControls">
            <div className="draftPartRow">
              <select
                aria-label="选择草稿体块"
                value={selectedIdx}
                disabled={disabled || exporting}
                onChange={(ev) => setSelectedIdx(Number(ev.target.value))}
              >
                {currentSpec.parts.map((p, i) => (
                  <option key={i} value={i}>{i + 1}. {p.name}</option>
                ))}
              </select>
              <button type="button" className="minor" disabled={disabled || exporting} onClick={addPart}>+ 体块</button>
              <button type="button" className="minor" disabled={disabled || exporting || currentSpec.parts.length <= 1} onClick={removePart}>删</button>
            </div>
            <div className="draftPropGrid">
              <label>形状
                <select value={activePart.shape} disabled={disabled || exporting}
                  onChange={(ev) => updatePart({ shape: ev.target.value as ModelPart['shape'] })}>
                  <option value="box">长方体</option>
                  <option value="cylinder">圆柱</option>
                  <option value="sphere">球体</option>
                  <option value="cone">圆锥</option>
                  <option value="torus">圆环</option>
                </select>
              </label>
              <label>颜色
                <input type="color" value={activePart.color} disabled={disabled || exporting}
                  onChange={(ev) => updatePart({ color: ev.target.value })} />
              </label>
              <label>宽 X
                <input type="number" step="any" min="0.01" max="30" value={activePart.size[0]} disabled={disabled || exporting}
                  onChange={(ev) => updatePart({ size: [Math.max(0.01, Number(ev.target.value) || 0.5), activePart.size[1], activePart.size[2]] })} />
              </label>
              <label>高 Y
                <input type="number" step="any" min="0.01" max="30" value={activePart.size[1]} disabled={disabled || exporting}
                  onChange={(ev) => updatePart({ size: [activePart.size[0], Math.max(0.01, Number(ev.target.value) || 0.5), activePart.size[2]] })} />
              </label>
              <label>深 Z
                <input type="number" step="any" min="0.01" max="30" value={activePart.size[2]} disabled={disabled || exporting}
                  onChange={(ev) => updatePart({ size: [activePart.size[0], activePart.size[1], Math.max(0.01, Number(ev.target.value) || 0.5)] })} />
              </label>
              <label>位置 Z
                <input type="number" step="any" min="-30" max="30" value={activePart.position[2]} disabled={disabled || exporting}
                  onChange={(ev) => updatePart({ position: [activePart.position[0], activePart.position[1], Number(ev.target.value) || 0] })} />
              </label>
            </div>
          </div>
        )}
      </div>

      <div className="draftFooter">
        <button type="button" className="minor" disabled={disabled || exporting} onClick={() => void exportThreeViewSheet()}>
          {exporting ? '正在导出三视图草稿…' : '导出 Three.js 三视图草稿（用于生成 All-in-One 设计图）'}
        </button>
        {status && <span className="draftOk" role="status">{status}</span>}
        {error && <span className="draftErr" role="alert">{error}</span>}
      </div>
    </div>
  );
}
