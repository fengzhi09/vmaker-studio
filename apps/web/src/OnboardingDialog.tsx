import React, { useEffect, useId, useState } from 'react';
import { LibrarySchema } from '@vmaker/shared';
import { rpc } from './rpc';
import { Icon } from './ui';
import { useNativeDialog } from './projectUtils';
import './OnboardingDialog.css';

type GuideRole = 'creator' | 'developer';

type Readiness = {
  modelReady: boolean;
  modelSummary: string;
  assetCount: number;
};

type Props = {
  projectCount: number;
  initialRole?: GuideRole;
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenLibrary: () => void;
  onOpenCreate: (preset: 'mv' | 'product') => void;
  onOpenDemoTab: () => void;
  onToast: (message: string) => void;
};

export function OnboardingDialog({
  projectCount,
  initialRole = 'creator',
  onClose,
  onOpenSettings,
  onOpenLibrary,
  onOpenCreate,
  onOpenDemoTab,
  onToast,
}: Props) {
  const ref = useNativeDialog(onClose);
  const uid = useId();
  const [role, setRole] = useState<GuideRole>(initialRole);
  const [readiness, setReadiness] = useState<Readiness>({
    modelReady: false,
    modelSummary: '正在检查模型配置…',
    assetCount: 0,
  });

  useEffect(() => {
    const controller = new AbortController();
    Promise.allSettled([
      rpc<{ image?: string | null; tts?: string | null; video?: string | null }>('media.ai.status', {}, { signal: controller.signal }),
      rpc<unknown>('library.list.all', {}, { signal: controller.signal }),
    ]).then(([aiRes, libRes]) => {
      if (controller.signal.aborted) return;
      let modelReady = false;
      let modelSummary = '未配置模型密钥（仍可离线剪辑导出）';
      if (aiRes.status === 'fulfilled' && aiRes.value) {
        const names = [aiRes.value.image, aiRes.value.tts, aiRes.value.video].filter((v): v is string => Boolean(v));
        if (names.length > 0) {
          modelReady = true;
          modelSummary = names.slice(0, 3).join(' · ');
        }
      }
      let assetCount = 0;
      if (libRes.status === 'fulfilled') {
        const parsed = LibrarySchema.safeParse(libRes.value);
        if (parsed.success) assetCount = parsed.data.assets.length;
      }
      setReadiness({ modelReady, modelSummary, assetCount });
    });
    return () => controller.abort();
  }, []);

  const hostOrigin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:5288';
  const wsOrigin = typeof window !== 'undefined'
    ? `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`
    : 'ws://127.0.0.1:5288/ws';

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      onToast(`已复制${label}`);
    } catch {
      onToast(`请手动复制：${text}`);
    }
  }

  function act(fn: () => void) {
    ref.current?.close();
    fn();
  }

  return (
    <dialog id="onboardingDialog" className="obDialog" ref={ref} aria-labelledby={uid}>
      <header>
        <div className="obHeadLeft">
          <h1 id={uid}>新手与开发者导引</h1>
          <div className="obRoleSwitch" role="tablist" aria-label="切换导引视角">
            <button type="button" role="tab" aria-selected={role === 'creator'} onClick={() => setRole('creator')}>
              创作者路线
            </button>
            <button type="button" role="tab" aria-selected={role === 'developer'} onClick={() => setRole('developer')}>
              开发者速览
            </button>
          </div>
        </div>
        <button type="button" className="icon" aria-label="关闭导引" onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </header>

      {role === 'creator' ? (
        <div className="obBody">
          <p className="obLead">按目标直达——不用在一张大表单里反复翻找，每条路线 2–4 步即可开拍，浏览与配置绝不静默扣费。</p>
          <div className="obRouteGrid">
            <article className="obRouteCard mint">
              <span className="obBadge">路线 A · 高复用</span>
              <h2>制作音乐 MV</h2>
              <p>单舞台 + 3D 主唱骨骼一次建好，导入或生成歌曲后直接按乐句出片，整张专辑反复复用。</p>
              <button type="button" className="primary" onClick={() => act(() => onOpenCreate('mv'))}>
                <Icon name="plus" />立即新建音乐 MV
              </button>
            </article>
            <article className="obRouteCard amber">
              <span className="obBadge amber">路线 B · 商业棚拍</span>
              <h2>产品创意渲染</h2>
              <p>AI 声明式建模 + MiniMax-M4 四视角实拍自审零穿模，搭配暗金棚拍、旋转微距与旁白成片。</p>
              <button type="button" className="primary" onClick={() => act(() => onOpenCreate('product'))}>
                <Icon name="spark" />立即新建产品广告
              </button>
            </article>
          </div>

          <div className="obChecklist" aria-label="当前工作台就绪状态">
            <div className="obCheckItem">
              <span className={readiness.modelReady ? 'obDot ok' : 'obDot warn'} />
              <div>
                <strong>1. 模型与平台</strong>
                <small>{readiness.modelSummary}</small>
              </div>
              <button type="button" className="minor" onClick={() => act(onOpenSettings)}>
                {readiness.modelReady ? '检查设置' : '去配置'}
              </button>
            </div>
            <div className="obCheckItem">
              <span className={readiness.assetCount > 0 ? 'obDot ok' : 'obDot'} />
              <div>
                <strong>2. 素材与 3D 资产</strong>
                <small>{readiness.assetCount > 0 ? `已沉淀 ${readiness.assetCount} 项可复用素材` : '默认 0 预制，按需创建角色定妆图或产品 3D'}</small>
              </div>
              <button type="button" className="minor" onClick={() => act(onOpenLibrary)}>去素材库</button>
            </div>
            <div className="obCheckItem">
              <span className={projectCount > 0 ? 'obDot ok' : 'obDot'} />
              <div>
                <strong>3. 编辑台精修与导出</strong>
                <small>支持 3D 画面点选角色/部件、1 键删人、侧栏 `‹ ›` 切集与 720p 有声 MP4 导出</small>
              </div>
              <button type="button" className="minor" onClick={() => act(onOpenDemoTab)}>看示例空间</button>
            </div>
          </div>
        </div>
      ) : (
        <div className="obBody">
          <p className="obLead">Local-First 单机工作台 + 独立 SQLite Relay，跨 ARM64 / x86_64 零 Godot/Blender 依赖。</p>
          <div className="obDevGrid">
            <article className="obDevCard">
              <h3>实时本机接口</h3>
              <div className="obCodeRow">
                <code>{wsOrigin}</code>
                <button type="button" className="minor" onClick={() => void copy(wsOrigin, 'WS 地址')}>复制</button>
              </div>
              <div className="obCodeRow">
                <code>curl -sf {hostOrigin}/health</code>
                <button type="button" className="minor" onClick={() => void copy(`curl -sf ${hostOrigin}/health`, '健康检查')}>复制</button>
              </div>
              <p>业务走同源 WebSocket JSON-RPC；媒体与 GLB 按内容 SHA-256 寻址并支持 HTTP Range。</p>
            </article>
            <article className="obDevCard">
              <h3>部署与全量验证</h3>
              <div className="obCodeRow">
                <code>docker compose up -d --build</code>
                <button type="button" className="minor" onClick={() => void copy('docker compose up -d --build', 'Docker 命令')}>复制</button>
              </div>
              <div className="obCodeRow">
                <code>mkdir -p tmp &amp;&amp; TMPDIR="$PWD/tmp" pnpm verify:release</code>
                <button type="button" className="minor" onClick={() => void copy('mkdir -p tmp && TMPDIR="$PWD/tmp" pnpm verify:release', '回归命令')}>复制</button>
              </div>
              <p>完整架构、RPC 契约与不变量见 <code>README.md</code>、<code>AGENTS.md</code> 与 <code>doc/developer-guide.md</code>。</p>
            </article>
          </div>
          <div className="obTechTags">
            <span>React 18 + Vite</span>
            <span>Node 24 + Zod</span>
            <span>Three.js + Rapier3D</span>
            <span>three-vrm + Quarks</span>
            <span>M4 4-View Visual Review</span>
            <span>Per-Frame Pick Atlas</span>
            <span>SQLite Relay</span>
          </div>
        </div>
      )}
    </dialog>
  );
}
