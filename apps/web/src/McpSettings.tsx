import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { McpTokenGeneratedSchema, McpTokenStatusSchema } from '@vmaker/shared';
import { rpc } from './rpc';

const DOCS_URL = 'https://fengzhi09.github.io/vmaker-studio/mcp.html';
const COPY_FEEDBACK_MS = 2400;

type McpTokenStatus = { revision: number; configured: boolean };
type StatusState =
  | { kind: 'loading' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready'; revision: number; configured: boolean };
type Busy = null | 'refresh' | 'generate' | 'revoke';
type Confirm = null | 'regenerate' | 'revoke';
type Notice = { kind: 'info' | 'error' | 'warn'; text: string };
type StatusResult =
  | ({ ok: true } & McpTokenStatus)
  | { ok: false; aborted?: boolean; message: string };

function messageOf(err: unknown): string {
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return '请求失败，请稍后重试';
}

function isConflictError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if ((err as { code?: unknown }).code === 'CONFLICT') return true;
  return /冲突|修订|revision|已更新，请刷新/i.test(err.message);
}

function currentPort(): string {
  if (typeof location === 'undefined') return '5288';
  return location.port || (location.protocol === 'https:' ? '443' : '80');
}

export function McpSettings() {
  const id = useId();
  const headingId = id + '-mcp-heading';
  const tokenInputId = id + '-mcp-token';
  const port = currentPort();
  const endpoint = 'ws://127.0.0.1:' + port + '/mcp/ws';
  const configTemplate = [
    '{',
    '  "mcpServers": {',
    '    "vmaker": {',
    '      "command": "node",',
    '      "args": ["/绝对路径/vmaker-mcp/server.mjs"],',
    '      "env": {',
    '        "VMAKER_V5_PORT": "' + port + '",',
    '        "VMAKER_MCP_TOKEN": "<粘贴生成的令牌，仅保存在本机客户端>"',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');

  const rootRef = useRef<HTMLElement>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const keepInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(false);
  const busyRef = useRef(false);
  const opAbortRef = useRef<AbortController | null>(null);
  const tokenRevisionRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | undefined>(undefined);
  const templateTimerRef = useRef<number | undefined>(undefined);
  const selectPendingRef = useRef(false);
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  const [status, setStatus] = useState<StatusState>({ kind: 'loading' });
  const [busy, setBusy] = useState<Busy>(null);
  const [confirm, setConfirm] = useState<Confirm>(null);
  const [hasToken, setHasToken] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [copyFeedback, setCopyFeedback] = useState('');
  const [copyFailed, setCopyFailed] = useState(false);
  const [templateCopy, setTemplateCopy] = useState<{ kind: 'ok' | 'fail'; text: string } | null>(null);

  const attachTokenInput = useCallback((el: HTMLInputElement | null) => {
    inputRef.current = el;
    if (el) keepInputRef.current = el;
  }, []);

  function clearCopyTimer() {
    if (copyTimerRef.current !== undefined) {
      window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = undefined;
    }
  }

  function clearTemplateTimer() {
    if (templateTimerRef.current !== undefined) {
      window.clearTimeout(templateTimerRef.current);
      templateTimerRef.current = undefined;
    }
  }

  function clearTemplateFeedback() {
    clearTemplateTimer();
    if (mountedRef.current) setTemplateCopy(null);
  }

  function clearTokenCopyFeedback() {
    clearCopyTimer();
    if (mountedRef.current) {
      setCopyFeedback('');
      setCopyFailed(false);
    }
  }

  function clearToken() {
    const el = keepInputRef.current;
    if (el) el.value = '';
    tokenRevisionRef.current = null;
    selectPendingRef.current = false;
    clearCopyTimer();
    if (mountedRef.current) {
      setHasToken(false);
      setRevealed(false);
      setCopyFeedback('');
      setCopyFailed(false);
    }
  }

  async function requestStatus(signal: AbortSignal): Promise<StatusResult> {
    try {
      const raw = await rpc<unknown>('mcp.token.status', {}, { signal });
      const parsed = McpTokenStatusSchema.safeParse(raw);
      if (!parsed.success) return { ok: false, message: '服务端返回的令牌状态格式无效' };
      return { ok: true, revision: parsed.data.revision, configured: parsed.data.configured };
    } catch (err) {
      if (signal.aborted) return { ok: false, aborted: true, message: '请求已取消' };
      return { ok: false, message: messageOf(err) };
    }
  }

  function applyStatus(next: McpTokenStatus, checkShownToken: boolean): boolean {
    let cleared = false;
    if (checkShownToken && tokenRevisionRef.current !== null
      && (!next.configured || next.revision !== tokenRevisionRef.current)) {
      clearToken();
      cleared = true;
    }
    setStatus({ kind: 'ready', revision: next.revision, configured: next.configured });
    return cleared;
  }

  function beginBusy(kind: Exclude<Busy, null>): AbortController | null {
    if (busyRef.current) return null;
    busyRef.current = true;
    const controller = new AbortController();
    opAbortRef.current = controller;
    setBusy(kind);
    return controller;
  }

  function endBusy(controller: AbortController) {
    if (opAbortRef.current === controller) opAbortRef.current = null;
    busyRef.current = false;
    if (mountedRef.current) setBusy(null);
  }

  useEffect(() => {
    mountedRef.current = true;
    const controller = new AbortController();
    const dialog = rootRef.current?.closest('dialog');
    const onDialogClose = () => {
      const el = keepInputRef.current;
      if (el) el.value = '';
      tokenRevisionRef.current = null;
      selectPendingRef.current = false;
      clearCopyTimer();
      clearTemplateTimer();
      if (mountedRef.current) {
        setHasToken(false);
        setRevealed(false);
        setCopyFeedback('');
        setCopyFailed(false);
        setTemplateCopy(null);
      }
    };
    dialog?.addEventListener('close', onDialogClose);
    void requestStatus(controller.signal).then(res => {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (res.ok) setStatus({ kind: 'ready', revision: res.revision, configured: res.configured });
      else if (!res.aborted) setStatus({ kind: 'failed', message: res.message });
    });
    return () => {
      mountedRef.current = false;
      controller.abort();
      opAbortRef.current?.abort();
      busyRef.current = false;
      const el = keepInputRef.current;
      if (el) el.value = '';
      keepInputRef.current = null;
      tokenRevisionRef.current = null;
      selectPendingRef.current = false;
      clearCopyTimer();
      clearTemplateTimer();
      dialog?.removeEventListener('close', onDialogClose);
    };
  }, []);

  useEffect(() => {
    if (confirm) cancelBtnRef.current?.focus();
  }, [confirm]);

  useEffect(() => {
    if (!revealed || !selectPendingRef.current) return;
    selectPendingRef.current = false;
    const el = keepInputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, [revealed]);

  async function refresh() {
    if (busyRef.current) return;
    const controller = beginBusy('refresh');
    if (!controller) return;
    setNotice(null);
    setConfirm(null);
    if (status.kind === 'failed') setStatus({ kind: 'loading' });
    try {
      const res = await requestStatus(controller.signal);
      if (!mountedRef.current || controller.signal.aborted) return;
      if (res.ok) {
        const cleared = applyStatus(res, true);
        if (cleared) setNotice({ kind: 'warn', text: '令牌状态已在其他窗口变化，当前显示的令牌已清除。' });
      } else if (!res.aborted) {
        if (status.kind === 'failed') setStatus({ kind: 'failed', message: res.message });
        else setNotice({ kind: 'error', text: '刷新失败：' + res.message + '。请稍后重试。' });
      }
    } finally {
      endBusy(controller);
    }
  }

  async function generate() {
    if (status.kind !== 'ready' || busyRef.current) return;
    const revision = status.revision;
    const controller = beginBusy('generate');
    if (!controller) return;
    setConfirm(null);
    setNotice(null);
    clearToken();
    try {
      const raw = await rpc<unknown>('mcp.token.generate', { revision }, { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted) return;
      const parsed = McpTokenGeneratedSchema.safeParse(raw);
      if (!parsed.success) {
        setNotice({ kind: 'error', text: '服务端返回的令牌格式无效，未显示令牌。请刷新状态后重试。' });
        return;
      }
      const input = keepInputRef.current;
      if (!input) {
        setNotice({ kind: 'error', text: '无法显示新令牌，请刷新页面后重试。' });
        return;
      }
      input.value = parsed.data.token;
      tokenRevisionRef.current = parsed.data.revision;
      setCopyFeedback('');
      setCopyFailed(false);
      setStatus({ kind: 'ready', revision: parsed.data.revision, configured: true });
      setHasToken(true);
      setRevealed(false);
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (isConflictError(err)) {
        const res = await requestStatus(controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        if (res.ok) {
          applyStatus(res, true);
          setNotice({ kind: 'error', text: '令牌状态已变化（版本冲突），已刷新最新状态，请确认后重试。' });
        } else if (!res.aborted) {
          setNotice({ kind: 'error', text: '令牌状态已变化（版本冲突），且刷新状态失败：' + res.message + '。请点「刷新」后重试。' });
        }
      } else {
        setNotice({ kind: 'error', text: '生成令牌失败：' + messageOf(err) + '。请重试或刷新状态。' });
      }
    } finally {
      endBusy(controller);
    }
  }

  async function revoke() {
    if (status.kind !== 'ready' || busyRef.current) return;
    const revision = status.revision;
    const controller = beginBusy('revoke');
    if (!controller) return;
    setConfirm(null);
    setNotice(null);
    try {
      const raw = await rpc<unknown>('mcp.token.revoke', { revision }, { signal: controller.signal });
      if (!mountedRef.current || controller.signal.aborted) return;
      const parsed = McpTokenStatusSchema.safeParse(raw);
      if (!parsed.success || parsed.data.configured) {
        clearToken();
        setNotice({ kind: 'error', text: '服务端返回的撤销结果格式无效，已清除显示的令牌，请刷新状态确认。' });
        return;
      }
      clearToken();
      setStatus({ kind: 'ready', revision: parsed.data.revision, configured: false });
      setNotice({ kind: 'info', text: '令牌已撤销，MCP 桥接需要新令牌才能连接。' });
    } catch (err) {
      if (!mountedRef.current || controller.signal.aborted) return;
      if (isConflictError(err)) {
        const res = await requestStatus(controller.signal);
        if (!mountedRef.current || controller.signal.aborted) return;
        if (res.ok) {
          applyStatus(res, true);
          setNotice({ kind: 'error', text: '令牌状态已变化（版本冲突），已刷新最新状态，请确认后重试。' });
        } else if (!res.aborted) {
          setNotice({ kind: 'error', text: '令牌状态已变化（版本冲突），且刷新状态失败：' + res.message + '。请点「刷新」后重试。' });
        }
      } else {
        setNotice({ kind: 'error', text: '撤销令牌失败：' + messageOf(err) + '。原令牌可能仍有效，请重试或刷新状态。' });
      }
    } finally {
      endBusy(controller);
    }
  }

  function toggleReveal() {
    if (!hasToken) return;
    setRevealed(prev => !prev);
  }

  async function copyToken() {
    const input = keepInputRef.current;
    const value = input?.value ?? '';
    if (!value) return;
    clearTemplateFeedback();
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持剪贴板');
      await navigator.clipboard.writeText(value);
      if (!mountedRef.current || keepInputRef.current?.value !== value) return;
      clearCopyTimer();
      setCopyFailed(false);
      setCopyFeedback('已复制令牌');
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = undefined;
        if (mountedRef.current) setCopyFeedback('');
      }, COPY_FEEDBACK_MS);
    } catch {
      if (!mountedRef.current || keepInputRef.current?.value !== value) return;
      clearCopyTimer();
      setCopyFailed(true);
      setCopyFeedback('复制失败，已显示并选中令牌，请按 Ctrl+C 手动复制。');
      if (revealed) {
        const el = keepInputRef.current;
        if (el) {
          el.focus();
          el.select();
        }
      } else {
        selectPendingRef.current = true;
        setRevealed(true);
      }
    }
  }

  async function copyConfigTemplate() {
    clearTokenCopyFeedback();
    try {
      if (!navigator.clipboard?.writeText) throw new Error('当前环境不支持剪贴板');
      await navigator.clipboard.writeText(configTemplate);
      if (!mountedRef.current) return;
      clearTemplateTimer();
      setTemplateCopy({ kind: 'ok', text: '已复制配置模板' });
      templateTimerRef.current = window.setTimeout(() => {
        templateTimerRef.current = undefined;
        if (mountedRef.current) setTemplateCopy(null);
      }, COPY_FEEDBACK_MS);
    } catch {
      if (!mountedRef.current) return;
      clearTemplateTimer();
      setTemplateCopy({ kind: 'fail', text: '复制失败，请手动选择下方配置模板复制。' });
    }
  }

  const configured = status.kind === 'ready' && status.configured;
  const working = busy !== null;

  return <section className="mcpSettings" ref={rootRef} aria-labelledby={headingId}>
    <div className="mcpHead">
      <div className="mcpTitle">
        <h2 id={headingId}>MCP 访问令牌</h2>
        <p className="mcpMeta">当前端口 <code>{port}</code><span className="providerBadge">3D 资产市场、团队能力 · Coming soon</span></p>
      </div>
      <a className="providerCardLink mcpDocsLink" href={DOCS_URL} target="_blank" rel="noreferrer noopener">MCP 使用指南</a>
    </div>

    <div className="mcpPanel">
      {status.kind === 'loading' && <p role="status">正在读取 MCP 令牌状态…</p>}
      {status.kind === 'failed' && <>
        <p className="providerError" role="alert">读取令牌状态失败：{status.message}</p>
        <div className="mcpActions">
          <button type="button" className="minor" disabled={working} onClick={() => void refresh()}>
            {busy === 'refresh' ? '正在刷新…' : '重试读取'}
          </button>
        </div>
      </>}
      {status.kind === 'ready' && <>
        <div className="mcpStatusRow">
          <span className={'providerBadge ' + (configured ? 'ok' : 'pending')}>{configured ? '已生成' : '未生成'}</span>
        </div>
        <div className="mcpActions">
          {configured ? <>
            <button type="button" className="primary" disabled={working}
              onClick={() => { setNotice(null); setConfirm('regenerate'); }}>
              {busy === 'generate' ? '正在生成…' : '重新生成'}
            </button>
            <button type="button" className="minor mcpDanger" disabled={working}
              onClick={() => { setNotice(null); setConfirm('revoke'); }}>
              {busy === 'revoke' ? '正在撤销…' : '撤销令牌'}
            </button>
          </> : <button type="button" className="primary" disabled={working} onClick={() => void generate()}>
            {busy === 'generate' ? '正在生成…' : '生成令牌'}
          </button>}
          <button type="button" className="minor" disabled={working} onClick={() => void refresh()}>
            {busy === 'refresh' ? '正在刷新…' : '刷新'}
          </button>
          <button type="button" className="minor" onClick={() => void copyConfigTemplate()}>复制配置模板</button>
        </div>
        {templateCopy && <p className={'mcpCopyFeedback' + (templateCopy.kind === 'fail' ? ' failed' : '')}
          role={templateCopy.kind === 'fail' ? 'alert' : 'status'}>{templateCopy.text}</p>}
        {confirm && <div className="mcpConfirm" role="group"
          aria-label={confirm === 'regenerate' ? '确认重新生成令牌' : '确认撤销令牌'}>
          <p className="providerWarn"><span>{confirm === 'regenerate'
            ? '重新生成会立即让旧令牌失效，并只显示一次新令牌。确定重新生成？'
            : '撤销后本机 MCP 客户端将立即无法连接，直到生成新令牌。确定撤销令牌？'}</span></p>
          <div className="mcpActions">
            <button type="button" className="minor" disabled={working} ref={cancelBtnRef}
              onClick={() => setConfirm(null)}>取消</button>
            <button type="button" className={confirm === 'revoke' ? 'minor mcpDanger' : 'primary'} disabled={working}
              onClick={() => { if (confirm === 'regenerate') void generate(); else void revoke(); }}>
              {confirm === 'regenerate'
                ? (busy === 'generate' ? '正在生成…' : '确认重新生成')
                : (busy === 'revoke' ? '正在撤销…' : '确认撤销')}
            </button>
          </div>
        </div>}
        <div className="mcpTokenBlock" hidden={!hasToken}>
          <label htmlFor={tokenInputId}>新令牌（仅显示一次）</label>
          <div className="mcpTokenRow">
            <input id={tokenInputId} ref={attachTokenInput} className="mcpTokenInput"
              type={revealed ? 'text' : 'password'} readOnly autoComplete="off"
              spellCheck={false} autoCorrect="off" autoCapitalize="none" />
            <button type="button" className="minor" aria-pressed={revealed} onClick={toggleReveal}>
              {revealed ? '隐藏令牌' : '显示令牌'}
            </button>
            <button type="button" className="minor" onClick={() => void copyToken()}>复制令牌</button>
          </div>
          {copyFeedback && <p className={'mcpCopyFeedback' + (copyFailed ? ' failed' : '')}
            role={copyFailed ? 'alert' : 'status'}>{copyFeedback}</p>}
        </div>
      </>}
      {notice && <p className={notice.kind === 'error' ? 'providerError' : notice.kind === 'warn' ? 'providerWarn' : 'mcpNotice'}
        role={notice.kind === 'info' ? 'status' : 'alert'}>{notice.text}</p>}
    </div>

    <div className="mcpInfo">
      <div className="mcpInfoCard">
        <h3>快速接入（Node.js 24）</h3>
        <ol className="mcpSteps">
          <li>点「复制配置模板」并粘贴到 MCP 客户端，模板不含真实令牌，再把令牌填入 <code>VMAKER_MCP_TOKEN</code>。</li>
          <li>端口由环境变量 <code>VMAKER_V5_PORT</code> 指定（默认 5288，Docker 宿主默认 5388）。</li>
        </ol>
        <pre className="mcpConfig" aria-label="MCP 客户端配置模板">{configTemplate}</pre>
        <p className="providerHint">内部连接地址（仅桥接内部使用，不是 MCP server 地址，请勿粘贴到客户端）：<code>{endpoint}</code></p>
      </div>
      <details className="mcpInfoCard mcpDetails">
        <summary>安全提示</summary>
        <ul className="mcpSafety">
          <li>令牌只在生成后显示一次；页面不会把明文写入浏览器存储、日志或网址。</li>
          <li>不要把令牌提交到 Git、发到聊天或写入公开配置，只在本机受信任客户端使用。</li>
          <li>怀疑泄露时立即「重新生成」或「撤销令牌」，旧令牌会立即失效。</li>
          <li>桥接仅限本机回环地址；切换标签或页面不会自动生成或撤销令牌。</li>
        </ul>
      </details>
    </div>
  </section>;
}
