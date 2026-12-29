import React, { Fragment, useEffect, useRef, useState } from 'react';
import type { ImageAsset, Scene, Shot, Style } from '@vmaker/shared';
import type { Editor } from './editor';
import { Icon } from './ui';
import { rpc } from './rpc';
import { modelLabel, usageContext } from './usage';
import { attachImage } from './generation';
import { ImageReference } from './ImageReference';
import { imageParams, suggestedPrompt } from './cinemaPrompt';
import './AiSuggest.css';

export type RegionRef = { id: string; local: number; x: number; y: number; w: number; h: number };

type SuggestResult = { note?: unknown; patch?: unknown; prompt?: unknown };
type Patch = Partial<Pick<Scene, 'title' | 'caption' | 'style' | 'accent'>>;
type ImageState = { status: 'idle' | 'pending' | 'done' | 'error' | 'cancelled'; asset?: ImageAsset; error?: string };

export type AiMessage = {
  id: string;
  targetId: string;
  targetLabel: string;
  instruction: string;
  status: 'pending' | 'ready' | 'error' | 'cancelled';
  note: string;
  patch: Patch;
  prompt: string;
  error: string;
  applyError: string;
  applied: boolean;
  dismissed: boolean;
  image: ImageState;
};

const STYLE_NAME: Record<Style, string> = { paper: '浅纸', night: '深夜', mint: '薄荷' };
const LONE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const PATCH_KEYS: Array<keyof Patch> = ['title', 'caption', 'style', 'accent'];

function charLen(text: string): number {
  return Array.from(text).length;
}

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message.trim() : fallback;
}

function cleanRegion(r: RegionRef): { x: number; y: number; w: number; h: number } {
  const n = (v: number) => Math.min(100, Math.max(0, Math.round((Number.isFinite(v) ? v : 0) * 10) / 10));
  return { x: n(r.x), y: n(r.y), w: n(r.w), h: n(r.h) };
}

function cleanPrompt(raw: string): string {
  const text = raw.trim();
  if (charLen(text) <= 1500) return text;
  return Array.from(text).slice(0, 1500).join('');
}

function suggestionImage(msg: AiMessage, shots: Shot[]) {
  const index = shots.findIndex(shot => shot.id === msg.targetId);
  const target = shots[index];
  if (!target) return imageParams(msg.prompt);
  return imageParams(suggestedPrompt(msg.prompt, target, shots[index - 1]), target.cinema?.reference);
}

function sanitizePatch(raw: unknown): Patch {
  const out: Patch = {};
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as Record<string, unknown>;
  if (typeof r.title === 'string' && !LONE_RE.test(r.title)) {
    const len = charLen(r.title);
    if (len >= 1 && len <= 32) out.title = r.title;
  }
  if (typeof r.caption === 'string' && !LONE_RE.test(r.caption)) {
    const len = charLen(r.caption);
    if (len >= 1 && len <= 64) out.caption = r.caption;
  }
  if (r.style === 'paper' || r.style === 'night' || r.style === 'mint') out.style = r.style;
  if (typeof r.accent === 'string' && (r.accent === '' || HEX_RE.test(r.accent))) out.accent = r.accent;
  return out;
}

function regionKeyOf(region: RegionRef | null): string {
  return region ? [region.id, region.local, region.x, region.y, region.w, region.h].join('|') : '';
}

export function useAiSuggest(e: Editor, shotId: string, region: RegionRef | null) {
  const [messages, setMessages] = useState<AiMessage[]>([]);
  const eRef = useRef(e);
  const shotRef = useRef(shotId);
  const regionRef = useRef(region);
  const messagesRef = useRef(messages);
  eRef.current = e;
  shotRef.current = shotId;
  regionRef.current = region;
  messagesRef.current = messages;

  const seq = useRef(0);
  const suggestRef = useRef<{ id: string; ctrl: AbortController } | null>(null);
  const imageRef = useRef<{ id: string; ctrl: AbortController } | null>(null);
  const regionKey = regionKeyOf(region);
  const ctx = [e.project.id, shotId, regionKey].join('##');
  const ctxRef = useRef({ ctx, projectId: e.project.id, shotId, regionKey });

  const currentCtx = () => [eRef.current.project.id, shotRef.current, regionKeyOf(regionRef.current)].join('##');

  const patchMessage = (id: string, fn: (m: AiMessage) => AiMessage) => {
    setMessages((list) => list.map((m) => (m.id === id ? fn(m) : m)));
  };

  const cancelSuggest = (reason?: string) => {
    const active = suggestRef.current;
    if (!active) return;
    suggestRef.current = null;
    active.ctrl.abort();
    if (reason) patchMessage(active.id, (m) => (m.status === 'pending' ? { ...m, status: 'cancelled', error: reason } : m));
  };

  const cancelImage = (reason?: string) => {
    const active = imageRef.current;
    if (!active) return;
    imageRef.current = null;
    active.ctrl.abort();
    if (reason) {
      patchMessage(active.id, (m) =>
        m.image.status === 'pending' ? { ...m, image: { status: 'cancelled', error: reason } } : m,
      );
    }
  };

  useEffect(() => {
    const prev = ctxRef.current;
    if (prev.ctx === ctx) return;
    ctxRef.current = { ctx, projectId: e.project.id, shotId, regionKey };
    if (prev.projectId !== e.project.id) {
      cancelSuggest();
      cancelImage();
      setMessages([]);
      return;
    }
    if (prev.shotId !== shotId) {
      cancelSuggest('已切换镜头，本次 AI 建议请求已取消，未修改镜头。');
      cancelImage('已切换镜头，本次生图请求已取消，未加入候选。');
    } else if (prev.regionKey !== regionKey) {
      cancelSuggest('框选区域已变化，本次 AI 建议请求已取消，未修改镜头。');
    }
  }, [ctx, e.project.id, shotId, regionKey]);

  useEffect(
    () => () => {
      suggestRef.current?.ctrl.abort();
      imageRef.current?.ctrl.abort();
      suggestRef.current = null;
      imageRef.current = null;
    },
    [],
  );

  const askAi = (raw: string): boolean => {
    const body = raw.trim();
    if (!body) {
      eRef.current.toast('请输入修改要求，再点“问 AI”');
      return false;
    }
    if (suggestRef.current) {
      eRef.current.toast('AI 建议正在生成，请稍候');
      return false;
    }
    const cur = eRef.current;
    const reg = regionRef.current;
    const targetId = reg ? reg.id : shotRef.current;
    const idx = cur.project.shots.findIndex((s) => s.id === targetId);
    const id = 'ai-msg-' + (seq.current += 1);
    const base: AiMessage = {
      id,
      targetId,
      targetLabel: idx >= 0 ? '镜头 ' + (idx + 1) : '引用的镜头',
      instruction: body,
      status: 'pending',
      note: '',
      patch: {},
      prompt: '',
      error: '',
      applyError: '',
      applied: false,
      dismissed: false,
      image: { status: 'idle' },
    };
    if (idx < 0) {
      const why = reg ? '引用的镜头已不存在，请移除引用或重新框选。' : '当前镜头已不存在。';
      setMessages((list) => [...list, { ...base, status: 'error', error: why }]);
      return true;
    }
    const target = cur.project.shots[idx];
    const params: Record<string, unknown> = {
      ...usageContext(cur.project.id, idx),
      title: target.placed.title,
      caption: target.placed.caption,
      instruction: body,
      style: target.placed.style,
    };
    if (reg) params.region = cleanRegion(reg);
    const ctrl = new AbortController();
    const capturedCtx = currentCtx();
    const capturedProject = cur.project.id;
    suggestRef.current = { id, ctrl };
    setMessages((list) => [...list, base]);
    rpc<SuggestResult>('media.ai.suggest', params, { signal: ctrl.signal })
      .then((res) => {
        if (suggestRef.current?.id === id) suggestRef.current = null;
        if (ctrl.signal.aborted) return;
        if (currentCtx() !== capturedCtx || eRef.current.project.id !== capturedProject) {
          patchMessage(id, (m) =>
            m.status === 'pending' ? { ...m, status: 'cancelled', error: '已切换镜头或项目，本次 AI 结果未应用。' } : m,
          );
          return;
        }
        if (!res || typeof res !== 'object') {
          patchMessage(id, (m) => ({ ...m, status: 'error', error: 'AI 返回的建议格式无效，未修改镜头。' }));
          return;
        }
        const note = typeof res.note === 'string' ? res.note.trim() : '';
        const patch = sanitizePatch(res.patch);
        const prompt = typeof res.prompt === 'string' ? cleanPrompt(res.prompt) : '';
        patchMessage(id, (m) =>
          m.status === 'pending'
            ? { ...m, status: 'ready', note: note || 'AI 已返回建议，请核对后决定是否应用。', patch, prompt }
            : m,
        );
      })
      .catch((err: unknown) => {
        if (suggestRef.current?.id === id) suggestRef.current = null;
        if (ctrl.signal.aborted) return;
        const reason = messageOf(err, '未知错误');
        patchMessage(id, (m) =>
          m.status === 'pending'
            ? { ...m, status: 'error', error: 'AI 建议失败：' + reason + '。未修改任何镜头。' }
            : m,
        );
      });
    return true;
  };

  const applySuggestion = (id: string) => {
    const cur = eRef.current;
    const msg = messagesRef.current.find((m) => m.id === id);
    if (!msg || msg.status !== 'ready' || msg.applied || msg.dismissed) return;
    const target = cur.project.shots.find((s) => s.id === msg.targetId);
    if (!target) {
      patchMessage(id, (m) => ({ ...m, applyError: '目标镜头已不存在，无法应用本次建议。' }));
      cur.toast('目标镜头已不存在');
      return;
    }
    if (!PATCH_KEYS.some((k) => msg.patch[k] !== undefined)) {
      cur.toast('这条建议没有可应用的画面修改');
      return;
    }
    try {
      cur.placeEdit(msg.targetId, msg.patch);
      patchMessage(id, (m) => ({ ...m, applied: true, applyError: '' }));
      cur.toast('已应用 AI 建议到' + msg.targetLabel);
    } catch (err) {
      const reason = messageOf(err, '应用失败');
      patchMessage(id, (m) => ({ ...m, applyError: '应用失败：' + reason + '。未修改镜头。' }));
      cur.toast('应用失败：' + reason);
    }
  };

  const dismissSuggestion = (id: string) => {
    patchMessage(id, (m) => (m.status === 'ready' && !m.applied && !m.dismissed ? { ...m, dismissed: true } : m));
  };

  const generateImage = (id: string) => {
    if (imageRef.current) {
      eRef.current.toast('已有图片正在生成，请稍候');
      return;
    }
    const cur = eRef.current;
    const msg = messagesRef.current.find((m) => m.id === id);
    if (!msg || msg.status !== 'ready' || msg.dismissed) return;
    if (!msg.prompt) {
      cur.toast('这条建议没有可用于生图的提示词');
      return;
    }
    if (msg.image.status === 'pending' || msg.image.status === 'done') return;
    const index = cur.project.shots.findIndex(s => s.id === msg.targetId);
    if (index < 0) {
      patchMessage(id, (m) => ({ ...m, image: { status: 'error', error: '目标镜头已不存在，无法生成图片候选。' } }));
      cur.toast('目标镜头已不存在，无法生成图片候选');
      return;
    }
    const ctrl = new AbortController();
    const capturedProject = cur.project.id;
    const capturedShot = shotRef.current;
    const params = { ...suggestionImage(msg, cur.project.shots), ...usageContext(capturedProject, index) };
    imageRef.current = { id, ctrl };
    patchMessage(id, (m) => ({ ...m, image: { status: 'pending' } }));
    rpc<ImageAsset>('media.image.generate', params, { signal: ctrl.signal })
      .then((asset) => {
        if (imageRef.current?.id === id) imageRef.current = null;
        if (ctrl.signal.aborted) return;
        if (eRef.current.project.id !== capturedProject || shotRef.current !== capturedShot) {
          patchMessage(id, (m) =>
            m.image.status === 'pending'
              ? { ...m, image: { status: 'cancelled', error: '已切换镜头或项目，生成的图片未写入候选。' } }
              : m,
          );
          return;
        }
        const editor = eRef.current;
        if (
          !asset ||
          typeof asset !== 'object' ||
          typeof asset.id !== 'string' ||
          !asset.id ||
          typeof asset.model !== 'string' ||
          typeof asset.prompt !== 'string'
        ) {
          patchMessage(id, (m) => ({ ...m, image: { status: 'error', error: '图片生成返回的数据无效，未添加候选。' } }));
          return;
        }
        if (!editor.project.shots.some((s) => s.id === msg.targetId)) {
          patchMessage(id, (m) => ({ ...m, image: { status: 'error', error: '目标镜头已不存在，图片候选未写入。' } }));
          return;
        }
        try {
          const next = attachImage(editor.project, msg.targetId, asset);
          if (next !== editor.project) editor.commit(next);
          patchMessage(id, (m) => ({ ...m, image: { status: 'done', asset } }));
          editor.toast('图片候选已生成并选中，尚未替换已上片画面');
        } catch (err) {
          const reason = messageOf(err, '写入失败');
          patchMessage(id, (m) => ({ ...m, image: { status: 'error', error: '图片已生成但写入候选失败：' + reason } }));
          editor.toast('图片候选写入失败：' + reason);
        }
      })
      .catch((err: unknown) => {
        if (imageRef.current?.id === id) imageRef.current = null;
        if (ctrl.signal.aborted) return;
        const reason = messageOf(err, '未知错误');
        patchMessage(id, (m) =>
          m.image.status === 'pending'
            ? { ...m, image: { status: 'error', error: '图片生成失败：' + reason + '。已有候选和镜头内容未更改。' } }
            : m,
        );
      });
  };

  return {
    messages,
    askAi,
    applySuggestion,
    dismissSuggestion,
    generateImage,
    busy: messages.some((m) => m.status === 'pending'),
    generating: messages.some((m) => m.image.status === 'pending'),
    count: messages.length,
  };
}

export type AiController = ReturnType<typeof useAiSuggest>;

export function AiAskButton({ ai, instruction, onSent }: { ai: AiController; instruction: string; onSent: () => void }) {
  return (
    <button
      type="button"
      id="askAi"
      className="askAi"
      disabled={ai.busy}
      title={ai.busy ? 'AI 建议正在生成，请稍候' : '请求 AI 修改建议'}
      onClick={() => {
        if (ai.askAi(instruction)) onSent();
      }}
    >
      <Icon name="spark" />
      {ai.busy ? 'AI 思考中…' : '问 AI'}
    </button>
  );
}

function formatValue(key: keyof Patch, value: string): string {
  if (key === 'style') return STYLE_NAME[value as Style] ?? value;
  if (key === 'accent') return value === '' ? '默认色' : value;
  return value === '' ? '（空）' : value;
}

export function AiMessages({ e, ai }: { e: Editor; ai: AiController }) {
  return (
    <div className="aiLog" aria-label="问 AI 记录">
      <div className="aiHint">
        <div className="aiHintTitle">AI 导演助手</div>
        <p>输入修改想法，AI 会给出字幕、风格和配图建议；确认应用后才会改动当前镜头。</p>
      </div>
      {ai.messages.map((m) => {
        const target = e.project.shots.find((s) => s.id === m.targetId);
        const placed = target?.placed;
        const image = suggestionImage(m, e.project.shots);
        const hasPatch = PATCH_KEYS.some((k) => m.patch[k] !== undefined);
        const changed = !!placed && PATCH_KEYS.some((k) => m.patch[k] !== undefined && m.patch[k] !== placed[k]);
        const canApply = m.status === 'ready' && hasPatch && changed && !!target && !m.applied && !m.dismissed;
        return (
          <Fragment key={m.id}>
            <div className="msg user">
              <div className="msgText">{m.instruction}</div>
            </div>
            <div className="msg assistant">
              {m.status === 'pending' && (
                <div className="msgText aiStatus">正在思考修改建议…</div>
              )}
              {m.status === 'error' && (
                <div className="msgText msgStatus failed" role="alert">
                  {m.error}
                </div>
              )}
              {m.status === 'cancelled' && (
                <div className="msgText msgStatus failed">{m.error || '请求已取消，未修改镜头。'}</div>
              )}
              {m.status === 'ready' && (
                <>
                  <div className="msgText">{m.note}</div>
                  <div className="aiCard">
                    <div className="aiMeta">建议目标：{m.targetLabel}（确认后才会应用）</div>
                    {hasPatch ? (
                      <div className="aiRows">
                        {PATCH_KEYS.map((key) => {
                          const next = m.patch[key];
                          if (next === undefined) return null;
                          const prev = placed ? formatValue(key, placed[key]) : '（镜头缺失）';
                          const label = key === 'title' ? '标题' : key === 'caption' ? '字幕' : key === 'style' ? '风格' : '主色';
                          return (
                            <div key={key} className="aiRow">
                              <span className="aiRowLabel">{label}</span>
                              <span className="aiRowVal">
                                {!m.applied && (
                                  <>
                                    <span className="aiOld">{prev}</span>
                                    <span className="aiArrow">→</span>
                                  </>
                                )}
                                <strong>{formatValue(key, next)}</strong>
                              </span>
                            </div>
                          );
                        })}
                      </div>
                    ) : (
                      <div className="aiMeta">这条建议没有画面字段修改。</div>
                    )}
                    {!target && m.status === 'ready' && <div className="aiError" role="alert">目标镜头已不存在，无法应用本次建议。</div>}
                    {m.applyError && <div className="aiError" role="alert">{m.applyError}</div>}
                    {hasPatch && target && !changed && !m.applied && !m.dismissed && (
                      <div className="aiMeta">建议内容与当前镜头一致，无需应用。</div>
                    )}
                    {hasPatch && target && !m.applied && !m.dismissed && (
                      <div className="suggestionActions">
                        <button type="button" className="applySuggestion" disabled={!canApply} onClick={() => ai.applySuggestion(m.id)}>
                          <Icon name="check" />应用建议到本镜头
                        </button>
                        <button type="button" className="dismissSuggestion" onClick={() => ai.dismissSuggestion(m.id)}>
                          放弃
                        </button>
                      </div>
                    )}
                    {m.applied && <div className="suggestionActions"><span className="msgStatus">已应用到{m.targetLabel}（可撤销）</span></div>}
                    {m.dismissed && <div className="suggestionActions"><span className="msgStatus">已放弃，未修改画面</span></div>}
                    {m.prompt && !m.dismissed && (
                      <div className="aiPrompt">
                        <div className="aiPromptHead">配图提示词</div>
                        <div className="aiPromptText">{m.image.asset?.prompt ?? image.prompt}</div>
                        {m.image.status !== 'done' && m.image.status !== 'pending' && <ImageReference id={image.reference} />}
                        {(m.image.status === 'idle' || m.image.status === 'error' || m.image.status === 'cancelled') && (
                          <button
                            type="button"
                            className="aiImgBtn"
                            disabled={ai.generating}
                            title="按当前提示词生成新候选图"
                            onClick={() => ai.generateImage(m.id)}
                          >
                            {image.reference && '参考原图并'}{m.image.status === 'idle' ? '生成图片候选' : '重新生成候选'}
                          </button>
                        )}
                        {m.image.status === 'pending' && (
                          <div className="aiImgStatus">正在生成图片候选…</div>
                        )}
                        {m.image.status === 'done' && m.image.asset && (
                          <div className="aiImgStatus">
                            已生成新候选（{modelLabel(m.image.asset.model)}），可在镜头卡片确认上片。
                          </div>
                        )}
                        {m.image.status === 'error' && (
                          <div className="aiImgStatus failed" role="alert">{m.image.error}</div>
                        )}
                        {m.image.status === 'cancelled' && (
                          <div className="aiImgStatus failed" role="alert">{m.image.error || '生图请求已取消，未加入候选。'}</div>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}
