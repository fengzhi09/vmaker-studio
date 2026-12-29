import React, { useEffect, useRef, useState } from 'react';
import { FPS, layout, locate } from '@vmaker/shared';
import type { Scene, Shot, Style } from '@vmaker/shared';
import type { Editor } from './editor';
import { Icon, format } from './ui';
import { AiAskButton, AiMessages, useAiSuggest } from './AiSuggest';
import './Inspector.css';

export type Region = { id: string; local: number; x: number; y: number; w: number; h: number };
type FormState = { title: string; caption: string; style: Style; accent: string; seconds: string };
type Proposal = { targetId: string; patch: Partial<Scene>; frames?: number };
type ChatMessage = { id: string; role: 'user' | 'assistant'; text: string; proposal?: Proposal; status?: 'pending' | 'applied' | 'discarded' | 'failed' };
type ParsedCommand = { text: string; patch?: Partial<Scene>; frames?: number };

const STYLE_ACCENT: Record<Style, string> = { paper: '#f97316', night: '#8b5cf6', mint: '#10b981' };
const STYLE_LABEL: Record<Style, string> = { paper: '浅纸', night: '深夜', mint: '薄荷' };
const STYLE_OPTIONS: Style[] = ['paper', 'night', 'mint'];
const HIGHLIGHT_ACCENT = '#e11d48';
const HEX_RE = /^#[0-9a-fA-F]{6}$/;

function clampLocal(value: number, frames: number): number {
  return Math.min(Math.max(0, frames - 1), Math.max(0, Number.isFinite(value) ? Math.floor(value) : 0));
}
function secondsFromFrames(frames: number): string {
  return String(Number((frames / FPS).toFixed(2)));
}
function formFromShot(shot: Shot): FormState {
  const p = shot.placed;
  return { title: p.title, caption: p.caption, style: p.style, accent: p.accent, seconds: secondsFromFrames(shot.frames) };
}
function unquote(raw: string): string {
  let s = raw.trim();
  const pairs: Array<[string, string]> = [['「', '」'], ['『', '』'], ['【', '】'], ['“', '”'], ['‘', '’'], ['"', '"'], ["'", "'"]];
  for (const [open, close] of pairs) {
    if (s.startsWith(open)) {
      const end = s.lastIndexOf(close);
      if (end >= open.length) { s = s.slice(open.length, end); break; }
    }
  }
  return s.trim();
}
function shortenTitle(title: string): string | null {
  const text = title.trim();
  const cut = text.search(/[，,：:]/);
  if (cut < 2) return null;
  const head = text.slice(0, cut).trim();
  const tail = text.slice(cut + 1).trim();
  if (!tail) return null;
  const sentenceEnd = /[？?！!。]$/;
  if (head.length <= 16 && sentenceEnd.test(head)) return head;
  if (text[cut] === '：' || text[cut] === ':') return tail.length <= 16 ? tail : null;
  if (tail.length <= 16 && sentenceEnd.test(tail)) return tail;
  return head.length <= 16 ? head : null;
}
function formatPercent(value: number): string {
  return String(Number(value.toFixed(1)));
}

const PREFIX = '(?:(?:请|麻烦(?:你)?|帮我)\\s*)*(?:把|将)?\\s*';
const CHANGE_VERB = '(?:改为|改成|换成|换为|设为|设置为|修改为|修改成|写作|变成)';
const TITLE_RE = new RegExp('^' + PREFIX + '(?:画面)?标题\\s*' + CHANGE_VERB + '\\s*[:：]?\\s*([\\s\\S]+)$');
const TITLE_RE_ALT = new RegExp('^' + PREFIX + '(?:修改|改|换|设置)\\s*(?:画面)?标题\\s*(?:为|成|到)\\s*[:：]?\\s*([\\s\\S]+)$');
const CAPTION_RE = new RegExp('^' + PREFIX + '(?:画面)?(?:字幕|旁白|说明文字)\\s*' + CHANGE_VERB + '\\s*[:：]?\\s*([\\s\\S]+)$');
const CAPTION_RE_ALT = new RegExp('^' + PREFIX + '(?:修改|改|换|设置)\\s*(?:画面)?(?:字幕|旁白|说明文字)\\s*(?:为|成|到)\\s*[:：]?\\s*([\\s\\S]+)$');
const STYLE_RE = new RegExp('^' + PREFIX + '(?:切换|换|改|设置|设|使用|打开|切)\\s*(?:到|成|为)?\\s*(深夜|深色|夜间|浅纸|浅色|明亮|薄荷绿|薄荷)(?:风格|样式|模式)?\\s*[。.!！]?$');
const HIGHLIGHT_RE = new RegExp('^' + PREFIX + '(?:突出|强调|高亮)\\s*(?:主色|重点|主题色|强调色)?\\s*[。.!！]?$');
const DEFAULT_ACCENT_RE = new RegExp('^' + PREFIX + '(?:恢复|使用|用|重置)\\s*(?:为)?\\s*默认(?:主)?色\\s*[。.!！]?$');
const SHORTEN_RE = new RegExp('^' + PREFIX + '精简(?:一下)?\\s*标题\\s*[。.!！]?$');

function parseCommand(raw: string, shot: Shot): ParsedCommand {
  const body = raw.trim();
  const cur = shot.placed;
  const titleMatch = body.match(TITLE_RE) ?? body.match(TITLE_RE_ALT);
  if (titleMatch) {
    const value = unquote(titleMatch[1]);
    if (!value) return { text: '标题不能为空，请写成：把标题改为「新标题」。' };
    if (value.length > 32) return { text: '标题最多 32 个字符（当前 ' + value.length + ' 个），请缩短后再试。' };
    if (value === cur.title) return { text: '标题已经是「' + value + '」，无需修改。' };
    return { text: '建议将标题改为「' + value + '」\n原标题：「' + cur.title + '」\n点击“应用”后才会写入镜头。', patch: { title: value } };
  }
  const captionMatch = body.match(CAPTION_RE) ?? body.match(CAPTION_RE_ALT);
  if (captionMatch) {
    const value = unquote(captionMatch[1]);
    if (!value) return { text: '字幕不能为空，请写成：把字幕改为「新字幕」。' };
    if (value.length > 64) return { text: '字幕最多 64 个字符（当前 ' + value.length + ' 个），请缩短后再试。' };
    if (value === cur.caption) return { text: '字幕已经是「' + value + '」，无需修改。' };
    return { text: '建议将字幕改为「' + value + '」\n原字幕：「' + cur.caption + '」\n点击“应用”后才会写入镜头。', patch: { caption: value } };
  }
  const styleName = body.match(STYLE_RE)?.[1] ?? (/^(?:深色|深夜|浅色|浅纸|薄荷)$/.test(body) ? body : undefined);
  if (styleName) {
    const next: Style = styleName.includes('深') || styleName.includes('夜') ? 'night' : styleName.includes('浅') || styleName.includes('明') ? 'paper' : 'mint';
    if (next === cur.style) return { text: '当前已经是' + STYLE_LABEL[next] + '风格，无需切换。' };
    return { text: '建议切换为' + STYLE_LABEL[next] + '风格（原：' + STYLE_LABEL[cur.style] + '）\n点击“应用”后才会写入镜头。', patch: { style: next } };
  }
  if (HIGHLIGHT_RE.test(body)) {
    if (cur.accent.toLowerCase() === HIGHLIGHT_ACCENT) return { text: '当前主色已经是突出色 ' + HIGHLIGHT_ACCENT + '，无需重复设置。' };
    const now = cur.accent || '默认 ' + STYLE_ACCENT[cur.style];
    return { text: '建议将主色设为 ' + HIGHLIGHT_ACCENT + ' 以突出重点（当前：' + now + '）\n点击“应用”后才会写入镜头。', patch: { accent: HIGHLIGHT_ACCENT } };
  }
  if (DEFAULT_ACCENT_RE.test(body)) {
    const fallback = STYLE_ACCENT[cur.style];
    if (cur.accent.toLowerCase() === fallback.toLowerCase()) return { text: '当前主色已是默认色 ' + fallback + '，无需恢复。' };
    return { text: '建议恢复' + STYLE_LABEL[cur.style] + '风格的默认主色 ' + fallback + '（当前：' + (cur.accent || '未指定') + '）\n点击“应用”后才会写入镜头。', patch: { accent: fallback } };
  }
  if (SHORTEN_RE.test(body)) {
    const next = shortenTitle(cur.title);
    if (!next) return { text: '无法自动精简：标题里没有逗号或冒号隔出的完整短句，请明确输入短标题，例如：把标题改为「短标题」。' };
    if (next === cur.title) return { text: '标题已经很精简，无需再缩短。' };
    return { text: '建议精简标题为「' + next + '」\n原标题：「' + cur.title + '」\n点击“应用”后才会写入镜头。', patch: { title: next } };
  }
  if (/(标题|字幕|旁白|主色|颜色|风格|深色|浅纸|薄荷)/.test(body)) {
    return { text: '请给出明确指令，例如：把标题改为「新标题」、把字幕改为「新字幕」、切换深色、突出主色、精简标题。' };
  }
  return { text: '无法理解这条指令。这里是本地快捷指令，不调用模型；可试试：把标题改为「新标题」、把字幕改为「新字幕」、切换深色、突出主色。' };
}

export type InspectorDraft = {
  source: string;
  form: FormState;
  instruction: string;
  panel: 'ai' | 'props';
};

type InspectorProps = {
  draft: React.MutableRefObject<InspectorDraft | undefined>;
  e: Editor;
  region: Region | null;
  setRegion: (r: Region | null) => void;
  textPanel: React.ReactNode;
  motionPanel: React.ReactNode;
  objectPanel: React.ReactNode;
  onObjectTab(open: boolean): void;
  onMotionTab: (open: boolean) => void;
  onTextTab: (open: boolean) => void;
};

export function Inspector({ e, draft, region, setRegion, textPanel, onTextTab, motionPanel, onMotionTab, objectPanel, onObjectTab }: InspectorProps) {
  const loc = locate(e.project.shots, e.frame);
  const shot = e.project.shots[loc.index];
  const shotId = shot.id;
  const placed = shot.placed;
  const frames = shot.frames;

  // 切页只暂存当前镜头输入。工程或上片信息改变时不能用旧草稿覆盖新值。
  const source = JSON.stringify([e.project.id, shotId, frames, placed.title, placed.caption, placed.style, placed.accent]);
  const [initial] = useState(() => draft.current?.source === source ? draft.current : undefined);
  const [basePanel, setPanel] = useState(initial?.panel ?? 'ai');
  const panel = objectPanel ? 'objects' : textPanel ? 'text' : motionPanel ? 'motion' : basePanel;
  const [form, setForm] = useState<FormState>(() => initial?.form ?? formFromShot(shot));
  const [error, setError] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [instruction, setInstruction] = useState(initial?.instruction ?? '');
  const msgSeq = useRef(0);
  const logRef = useRef<HTMLDivElement | null>(null);
  const ai = useAiSuggest(e, shotId, region);

  useEffect(() => {
    if (draft.current?.source === source) return;
    setForm(formFromShot(shot));
    setError('');
  }, [source]);

  useEffect(() => {
    draft.current = { source, form, instruction, panel: basePanel };
  }, [source, form, instruction, basePanel, draft]);

  const regionKey = region ? [region.id, region.local, region.x, region.y, region.w, region.h].join('|') : '';
  useEffect(() => {
    if (regionKey) setPanel('ai');
  }, [regionKey]);

  useEffect(() => {
    const el = logRef.current;
    if (el && panel === 'ai' && (messages.length > 0 || ai.count > 0 || ai.busy)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages, ai.count, ai.busy, panel]);

  const pushMessage = (message: Omit<ChatMessage, 'id'>) => {
    msgSeq.current += 1;
    const id = 'inspector-msg-' + msgSeq.current;
    setMessages((list) => [...list, { ...message, id }]);
  };

  const refIndex = region ? e.project.shots.findIndex((item) => item.id === region.id) : -1;
  const refShot = refIndex >= 0 ? e.project.shots[refIndex] : null;
  const refLocal = region && refShot ? clampLocal(region.local, refShot.frames) : 0;
  const refGlobal = region && refShot ? layout(e.project.shots)[refIndex].start + refLocal : 0;
  const referenceText = !region
    ? ''
    : refShot
      ? '引用：镜头 ' + (refIndex + 1) + ' · ' + format(refGlobal) + ' · 框选 ' + formatPercent(region.w) + '%×' + formatPercent(region.h) + '%'
      : '引用的镜头已不存在';
  const referenceTitle = refShot ? '定位到引用画面（镜头 ' + (refIndex + 1) + '，' + format(refGlobal) + '）' : '引用的镜头已不存在，请移除引用';

  const jumpToRegion = () => {
    if (!region) return;
    const idx = e.project.shots.findIndex((item) => item.id === region.id);
    if (idx < 0) { e.toast('引用的镜头已不存在，请移除引用'); return; }
    const start = layout(e.project.shots)[idx].start;
    e.setFrame(start + clampLocal(region.local, e.project.shots[idx].frames));
    setRegion({ ...region });
    setPanel('ai');
  };

  const runInstruction = (raw: string) => {
    const body = raw.trim();
    if (!body) { e.toast('请输入修改要求'); return; }
    pushMessage({ role: 'user', text: body });
    const targetId = region ? region.id : shotId;
    const target = e.project.shots.find((item) => item.id === targetId);
    if (!target) {
      pushMessage({ role: 'assistant', text: region ? '无法执行：引用的镜头已不存在，请移除引用或重新框选。' : '无法执行：当前镜头已不存在。' });
      return;
    }
    const parsed = parseCommand(body, target);
    if (parsed.patch) {
      pushMessage({ role: 'assistant', text: parsed.text, proposal: { targetId: target.id, patch: parsed.patch, frames: parsed.frames }, status: 'pending' });
    } else {
      pushMessage({ role: 'assistant', text: parsed.text });
    }
  };

  const submitInstruction = () => {
    const body = instruction.trim();
    if (!body) { e.toast('请输入修改要求'); return; }
    runInstruction(body);
    setInstruction('');
  };

  const setStatus = (messageId: string, status: ChatMessage['status']) => {
    setMessages((list) => list.map((item) => (item.id === messageId ? { ...item, status } : item)));
  };

  const applyProposal = (messageId: string) => {
    const message = messages.find((item) => item.id === messageId);
    if (!message?.proposal || message.status !== 'pending') return;
    const proposal = message.proposal;
    if (!e.project.shots.some((item) => item.id === proposal.targetId)) {
      setStatus(messageId, 'failed');
      pushMessage({ role: 'assistant', text: '应用失败：目标镜头已不存在，可能已被删除，未修改任何镜头。' });
      e.toast('目标镜头已不存在');
      return;
    }
    try {
      if (proposal.frames === undefined) e.placeEdit(proposal.targetId, proposal.patch);
      else e.placeEdit(proposal.targetId, proposal.patch, proposal.frames);
      setStatus(messageId, 'applied');
      e.toast('已应用修改');
    } catch (err) {
      const reason = err instanceof Error ? err.message : '未知错误';
      setStatus(messageId, 'failed');
      pushMessage({ role: 'assistant', text: '应用失败：' + reason });
      e.toast('应用失败：' + reason);
    }
  };

  const discardProposal = (messageId: string) => {
    setMessages((list) => list.map((item) => (item.id === messageId && item.status === 'pending' ? { ...item, status: 'discarded' } : item)));
  };

  const defaultAccent = STYLE_ACCENT[form.style];
  const colorValue = HEX_RE.test(form.accent) ? form.accent.toLowerCase() : defaultAccent;
  const parsedSeconds = Number(form.seconds.trim());
  const durationHint = form.seconds.trim() !== '' && Number.isFinite(parsedSeconds) && parsedSeconds >= 1 && parsedSeconds <= 60
    ? Math.min(1800, Math.max(30, Math.round(parsedSeconds * FPS))) + ' 帧'
    : '1~60 秒';

  const changeStyle = (next: Style) => {
    setForm((prev) => {
      const wasDefault = prev.accent === '' || prev.accent.toLowerCase() === STYLE_ACCENT[prev.style].toLowerCase();
      return { ...prev, style: next, accent: wasDefault ? STYLE_ACCENT[next] : prev.accent };
    });
    if (error) setError('');
  };

  const resetAccent = () => {
    setForm((prev) => ({ ...prev, accent: STYLE_ACCENT[prev.style] }));
    if (error) setError('');
  };

  const saveProps = () => {
    const target = e.project.shots.find((item) => item.id === shotId);
    if (!target) { e.toast('当前镜头已不存在'); return; }
    const title = form.title.trim();
    const caption = form.caption.trim();
    let problem = '';
    if (!title) problem = '画面标题不能为空';
    else if (title.length > 32) problem = '画面标题最多 32 个字符';
    else if (!caption) problem = '画面字幕不能为空';
    else if (caption.length > 64) problem = '画面字幕最多 64 个字符';
    let nextFrames = target.frames;
    if (!problem) {
      const seconds = Number(form.seconds.trim());
      if (form.seconds.trim() === '' || !Number.isFinite(seconds) || seconds < 1 || seconds > 60) problem = '时长需为 1~60 秒';
      else nextFrames = Math.min(1800, Math.max(30, Math.round(seconds * FPS)));
    }
    if (!problem && form.accent !== '' && !HEX_RE.test(form.accent)) problem = '主色需为 #rrggbb 格式';
    if (problem) { setError(problem); e.toast(problem); return; }
    try {
      e.placeEdit(target.id, { title, caption, style: form.style, accent: form.accent }, nextFrames);
    } catch (err) {
      const reason = err instanceof Error ? err.message : '应用失败';
      setError(reason);
      e.toast(reason);
      return;
    }
    setError('');
    setForm({ title, caption, style: form.style, accent: form.accent, seconds: secondsFromFrames(nextFrames) });
    e.toast('已应用到本镜头');
  };

  return (
    <aside className="inspector">
      <div className="panels" role="tablist" aria-label="侧栏面板">
        <button type="button" role="tab" data-panel="ai" aria-selected={panel === 'ai'} className={panel === 'ai' ? 'active' : undefined} onClick={() => { onObjectTab(false); onTextTab(false); onMotionTab(false); setPanel('ai'); }}>
          <Icon name="spark" />助手
        </button>
        <button type="button" role="tab" data-panel="props" aria-selected={panel === 'props'} className={panel === 'props' ? 'active' : undefined} onClick={() => { onObjectTab(false); onTextTab(false); onMotionTab(false); setPanel('props'); }}>
          <Icon name="sliders" />属性
        </button>
        <button type="button" role="tab" id="objectTab" data-panel="objects" aria-selected={panel === 'objects'}
          className={panel === 'objects' ? 'active' : undefined} onClick={() => onObjectTab(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5m-9 5v10" /></svg>对象
        </button>
        <button type="button" role="tab" id="textTab" data-panel="text" aria-selected={panel === 'text'}
          className={panel === 'text' ? 'active' : undefined} onClick={() => { onObjectTab(false); if (!textPanel) onTextTab(true); }}>
          <Icon name="text" />文字
        </button>
        <button type="button" role="tab" id="motionTab" aria-selected={panel === 'motion'}
          className={panel === 'motion' ? 'active' : undefined} onClick={() => { onObjectTab(false); onMotionTab(true); }}>
          <Icon name="image" />画面
        </button>
      </div>

      {placed.animation?.live && <div className="liveStatus">
        <strong>3D 实时场景</strong>
        <span>{e.playing ? '多轨同步播放' : '暂停可点选对象'}</span>
      </div>}
      {objectPanel}
      {motionPanel}
      {textPanel}
      <div id="aiPanel" hidden={panel !== 'ai'}>
        <div id="messages" role="log" aria-label="助手对话" ref={logRef}>
          <div className="intro">
            <div className="welcome"><Icon name="spark" />想改画面里的哪一处？</div>
            <p>框选预览里的区域，再输入明确指令。这里是本地快捷指令，不调用模型；点“应用”后才会修改镜头。也可以切换到“属性”直接编辑。</p>
          </div>
          {messages.map((message) => (
            <div key={message.id} className={'msg ' + message.role}>
              <div className="msgText">{message.text}</div>
              {message.proposal && message.status === 'pending' && (
                <div className="suggestionActions">
                  <button type="button" className="applySuggestion" onClick={() => applyProposal(message.id)}><Icon name="check" />应用</button>
                  <button type="button" className="dismissSuggestion" onClick={() => discardProposal(message.id)}>放弃</button>
                </div>
              )}
              {message.proposal && message.status === 'applied' && <div className="suggestionActions"><span className="msgStatus">已应用</span></div>}
              {message.proposal && message.status === 'discarded' && <div className="suggestionActions"><span className="msgStatus">已放弃，未修改画面</span></div>}
              {message.proposal && message.status === 'failed' && <div className="suggestionActions"><span className="msgStatus failed">未应用</span></div>}
            </div>
          ))}
          <AiMessages e={e} ai={ai} />
        </div>
        <div className="composer">
          <div className="suggestions">
            <button type="button" data-prompt="突出重点" onClick={() => runInstruction('突出重点')}><Icon name="sun" />突出重点</button>
            <button type="button" data-prompt="切换深色" onClick={() => runInstruction('切换深色')}><Icon name="moon" />切换深色</button>
            <button type="button" data-prompt="精简标题" onClick={() => runInstruction('精简标题')}><Icon name="short" />精简标题</button>
          </div>
          <div className="chatBox">
            <div id="reference" className="reference" hidden={!region}>
              <button type="button" id="refJump" title={referenceTitle} onClick={jumpToRegion} disabled={!refShot}>{referenceText}</button>
              <button type="button" className="icon" id="refClear" title="移除引用" aria-label="移除引用" onClick={() => setRegion(null)}><Icon name="close" /></button>
            </div>
            <textarea
              id="instruction"
              rows={2}
              aria-label="修改要求"
              placeholder="例如：把标题改为「新标题」"
              value={instruction}
              onChange={(ev) => setInstruction(ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); submitInstruction(); }
              }}
            />
            <div className="chatTools">
              <span className="simulation">本地快捷指令</span>
              <AiAskButton ai={ai} instruction={instruction} onSent={() => setInstruction('')} />
              <button type="button" id="ask" className="icon primary" aria-label="发送" title="发送（Ctrl/⌘+Enter）" onClick={submitInstruction}><Icon name="up" /></button>
            </div>
          </div>
        </div>
      </div>

      <div id="propsPanel" hidden={panel !== 'props'}>
        <label>
          画面标题
          <input
            type="text"
            id="propTitle"
            maxLength={32}
            required
            value={form.title}
            onChange={(ev) => { setForm((prev) => ({ ...prev, title: ev.target.value })); if (error) setError(''); }}
          />
        </label>
        <label>
          画面字幕
          <textarea
            id="propCaption"
            maxLength={64}
            rows={3}
            required
            value={form.caption}
            onChange={(ev) => { setForm((prev) => ({ ...prev, caption: ev.target.value })); if (error) setError(''); }}
          />
        </label>
        <label>
          视觉样式
          <select id="propStyle" value={form.style} onChange={(ev) => changeStyle(ev.target.value as Style)}>
            {STYLE_OPTIONS.map((style) => <option key={style} value={style}>{STYLE_LABEL[style]}</option>)}
          </select>
        </label>
        <label>
          时长（秒）
          <div className="durationRow">
            <input
              type="number"
              id="propDuration"
              min={1}
              max={60}
              step={0.1}
              value={form.seconds}
              onChange={(ev) => { setForm((prev) => ({ ...prev, seconds: ev.target.value })); if (error) setError(''); }}
            />
            <span className="propHint">{durationHint}</span>
          </div>
        </label>
        <div className="propField">
          <label htmlFor="propAccent">主色</label>
          <div className="accentRow">
            <input
              type="color"
              id="propAccent"
              value={colorValue}
              aria-label="主色"
              onChange={(ev) => { setForm((prev) => ({ ...prev, accent: ev.target.value })); if (error) setError(''); }}
            />
            <span className="accentValue">{form.accent || '默认 ' + defaultAccent}</span>
          </div>
          <div className="accentActions">
            <span className="propHint">默认色：{defaultAccent}</span>
            <button type="button" id="resetAccent" className="minor" title="恢复当前风格的默认主色，保存后生效" onClick={resetAccent}>恢复默认色</button>
          </div>
        </div>
        {error && <p className="propError" role="alert">{error}</p>}
        <button type="button" id="saveProps" className="primary" onClick={saveProps}>应用到本镜头</button>
        <p className="propHint">修改后点击“应用到本镜头”保存；切换镜头会载入对应镜头的内容。</p>
      </div>
    </aside>
  );
}
