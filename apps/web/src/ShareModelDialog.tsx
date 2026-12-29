import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import type { ModelAsset } from '@vmaker/shared';
import { errorText, useNativeDialog } from './projectUtils';
import { rpc } from './rpc';
import { Icon } from './ui';
import './ShareModelDialog.css';

const CREDIT_TIERS = [
  { value: 0, label: '免费', sub: '0 积分' },
  { value: 10, label: '10 积分', sub: '入门' },
  { value: 30, label: '30 积分', sub: '常用' },
  { value: 50, label: '50 积分', sub: '精选' },
  { value: 100, label: '100 积分', sub: '高精' },
  { value: 200, label: '200 积分', sub: '商用级' },
] as const;

const PRESET_TAGS = ['工业产品', '音乐MV舞台', '暗金棚拍', '暖光室内', '角色道具', '建筑场景'] as const;

function guessKind(asset: ModelAsset): 'model' | 'scene' {
  const n = asset.name;
  if (/场景|大厅|客房|标准间|房间|舞台|街角|庭院|室内|建筑|广场|展厅/.test(n)) return 'scene';
  if ((asset.spec.parts?.length ?? 0) >= 28) return 'scene';
  return 'model';
}

export type SharedCatalogResult = {
  id: string;
  name: string;
  creditsCost?: number;
};

export function ShareModelDialog({
  asset,
  defaultScene = '',
  close,
  onShared,
}: {
  asset: ModelAsset;
  defaultScene?: string;
  close(): void;
  onShared?(item: SharedCatalogResult): void;
}) {
  const uid = useId();
  const review = asset.spec.review;
  const [name, setName] = useState(asset.name);
  const [kind, setKind] = useState<'model' | 'scene'>(() => guessKind(asset));
  const [sceneName, setSceneName] = useState(defaultScene.trim().slice(0, 60));
  const [tags, setTags] = useState<string[]>(() => (review?.tags ?? []).slice(0, 8));
  const [tagInput, setTagInput] = useState('');
  const [creditsCost, setCreditsCost] = useState<number>(() => (review && review.score >= 8.5 ? 30 : 10));
  const [description, setDescription] = useState(() => review?.comment?.trim() || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [needLogin, setNeedLogin] = useState(false);
  const busyRef = useRef(false);
  const dialog = useNativeDialog(close);

  function addTag(raw: string) {
    const cleaned = raw.trim().replace(/^#/, '').slice(0, 24);
    if (!cleaned) return;
    setTags(prev => (prev.includes(cleaned) || prev.length >= 8 ? prev : [...prev, cleaned]));
    setTagInput('');
  }

  function removeTag(target: string) {
    setTags(prev => prev.filter(t => t !== target));
  }

  function onTagKeyDown(ev: KeyboardEvent<HTMLInputElement>) {
    if (ev.key === 'Enter' || ev.key === ',' || ev.key === '，') {
      ev.preventDefault();
      addTag(tagInput);
    }
  }

  function openTeamSettings() {
    dialog.current?.close();
    const btn = document.getElementById('musicSettings');
    if (btn) btn.click();
  }

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    if (busyRef.current) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError('请填写模型名称。');
      return;
    }
    const finalTags = tagInput.trim()
      ? Array.from(new Set([...tags, tagInput.trim().replace(/^#/, '').slice(0, 24)])).slice(0, 8)
      : tags;
    const fallbackDesc = [
      trimmedName,
      sceneName.trim() ? `适用场景：${sceneName.trim()}` : '',
      finalTags.length ? `标签：${finalTags.join('、')}` : '',
    ].filter(Boolean).join(' · ');
    const finalDesc = description.trim() || fallbackDesc || trimmedName;

    busyRef.current = true;
    setBusy(true);
    setError('');
    setNeedLogin(false);
    try {
      const hasRawSrc = !!asset.spec.base?.src && /^[a-f0-9]{64}$/.test(asset.spec.base.src);
      const reply = await rpc<{ item?: SharedCatalogResult }>('team.catalog.share', {
        ...(hasRawSrc ? { src: asset.spec.base!.src } : { spec: asset.spec }),
        name: trimmedName,
        kind,
        sceneName: sceneName.trim(),
        tags: finalTags,
        creditsCost,
        description: finalDesc,
        ...(review?.score !== undefined ? { m4Score: review.score } : {}),
      });
      const item = reply?.item ?? { id: '', name: trimmedName, creditsCost };
      onShared?.(item);
      dialog.current?.close();
    } catch (err) {
      const msg = errorText(err);
      setError(msg);
      if (/登录|UNAUTHORIZED|401/.test(msg)) setNeedLogin(true);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  const m4Good = review && review.score >= 8;

  return (
    <dialog
      ref={dialog}
      className="shareModelDialog"
      aria-labelledby={uid}
      onCancel={ev => { if (busy) ev.preventDefault(); }}
    >
      <header className="shareModelHead">
        <div>
          <h2 id={uid}>一键分享建模至服务区</h2>
          <p className="shareModelSub">按模型名称、所属场景与标签发布，制定积分兑换档位。</p>
        </div>
        <button type="button" className="icon" aria-label="关闭分享窗口" disabled={busy} onClick={() => dialog.current?.close()}>
          <Icon name="close" />
        </button>
      </header>

      <form className="shareModelBody" noValidate onSubmit={submit}>
        {review && (
          <div className={'shareM4Banner' + (m4Good ? ' good' : '')}>
            <span className="shareM4Score">★ M4 评价 {review.score.toFixed(1)} / 10</span>
            <span className="shareM4Note">
              {review.comment || (m4Good ? '四视角视觉评分优异，推荐上架共享' : '已完成四视角审查')}
            </span>
          </div>
        )}

        <div className="shareRowTwo">
          <label className="shareField">
            <span>模型名称</span>
            <input
              type="text"
              required
              maxLength={120}
              disabled={busy}
              value={name}
              placeholder="例如：极锋S9磁悬浮剃须刀"
              onChange={ev => setName(ev.target.value)}
            />
          </label>
          <div className="shareField">
            <span>分类</span>
            <div className="shareKindPills" role="group" aria-label="素材分类">
              <button
                type="button"
                aria-pressed={kind === 'model'}
                disabled={busy}
                onClick={() => setKind('model')}
              >3D 模型</button>
              <button
                type="button"
                aria-pressed={kind === 'scene'}
                disabled={busy}
                onClick={() => setKind('scene')}
              >3D 场景</button>
            </div>
          </div>
        </div>

        <label className="shareField">
          <span>所属场景（便于按场景检索）</span>
          <input
            type="text"
            maxLength={60}
            disabled={busy}
            value={sceneName}
            placeholder="例如：暗金科技棚拍 / 暖光民谣舞台 / 湖畔旅店二楼"
            onChange={ev => setSceneName(ev.target.value)}
          />
        </label>

        <div className="shareField">
          <span>标签（最多 8 个，回车或逗号添加）</span>
          <div className="shareTagRow">
            {tags.map(tag => (
              <span key={tag} className="shareTagChip">
                #{tag}
                <button type="button" aria-label={'移除标签 ' + tag} disabled={busy} onClick={() => removeTag(tag)}>×</button>
              </span>
            ))}
            {tags.length < 8 && (
              <input
                type="text"
                className="shareTagInput"
                maxLength={24}
                disabled={busy}
                value={tagInput}
                placeholder={tags.length ? '继续添加标签…' : '输入标签按回车'}
                onChange={ev => setTagInput(ev.target.value)}
                onKeyDown={onTagKeyDown}
                onBlur={() => { if (tagInput.trim()) addTag(tagInput); }}
              />
            )}
          </div>
          <div className="sharePresetTags">
            {PRESET_TAGS.map(preset => {
              const active = tags.includes(preset);
              return (
                <button
                  key={preset}
                  type="button"
                  className={active ? 'active' : ''}
                  disabled={busy || (!active && tags.length >= 8)}
                  onClick={() => active ? removeTag(preset) : addTag(preset)}
                >
                  {active ? '✓ ' : '+ '}{preset}
                </button>
              );
            })}
          </div>
        </div>

        <div className="shareField">
          <span>收费档位（积分扣费）</span>
          <div className="shareTierGrid" role="group" aria-label="积分收费档位">
            {CREDIT_TIERS.map(tier => (
              <button
                key={tier.value}
                type="button"
                aria-pressed={creditsCost === tier.value}
                disabled={busy}
                onClick={() => setCreditsCost(tier.value)}
              >
                <strong>{tier.label}</strong>
                <small>{tier.sub}</small>
              </button>
            ))}
          </div>
          <small className="shareHint">
            {creditsCost === 0
              ? '免费共享给所有用户下载；你本人永久保留下载权限。'
              : `买家使用 ${creditsCost} 积分兑换后可永久下载，创作者自动获得 ${Math.floor(creditsCost * 0.7)} 积分（70% 分成）。`}
          </small>
        </div>

        <label className="shareField">
          <span>简介（可选）</span>
          <textarea
            rows={2}
            maxLength={500}
            disabled={busy}
            value={description}
            placeholder="简述建模亮点、材质细节或适用镜头，留空自动按名称与场景补齐"
            onChange={ev => setDescription(ev.target.value)}
          />
        </label>

        {error && (
          <div className="shareErrorBox" role="alert">
            <span>{error}</span>
            {needLogin && (
              <button type="button" className="shareLoginLink" onClick={openTeamSettings}>
                前往登录（设置 → 团队设置）
              </button>
            )}
          </div>
        )}

        <footer className="shareFooter">
          <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" className="primary" disabled={busy || !name.trim()}>
            {busy ? '打包并上传至服务区…' : creditsCost === 0 ? '一键免费分享上架' : `按 ${creditsCost} 积分一键上架`}
          </button>
        </footer>
      </form>
    </dialog>
  );
}
