import { useEffect, useId, useRef, useState } from 'react';
import { rpc } from './rpc';
import './XiaohongshuLogin.css';

export type XhsConnectionStatus =
  | { status: 'connected'; name?: string }
  | { status: 'offline' };
export type XhsAccountStatus = XhsConnectionStatus | { status: 'checking' };

export type XiaohongshuLoginProps = {
  mode?: 'settings' | 'publish';
  status?: XhsAccountStatus;
  active?: boolean;
  onConnected?: (account: { name?: string }) => void;
};

type LoginResponse =
  | { status: 'waiting'; image: string; expiresIn: number }
  | { status: 'connected'; name?: string };
type StatusResponse = { status: 'connected'; name?: string } | { status: 'offline' };
type Phase = 'idle' | 'starting' | 'waiting' | 'expired' | 'error';

const POLL_INTERVAL_MS = 4000;
const MAX_QR_CHARS = 2_000_000;
const QR_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+$/;

function normalizeName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, 120) : undefined;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function parseStatus(raw: unknown): StatusResponse {
  if (!raw || typeof raw !== 'object') throw new Error('本机小红书服务返回的状态格式无效');
  const data = raw as Record<string, unknown>;
  if (data.status === 'connected') {
    const name = normalizeName(data.name);
    return { status: 'connected', ...(name ? { name } : {}) };
  }
  if (data.status === 'offline') return { status: 'offline' };
  throw new Error('本机小红书服务返回的状态格式无效');
}

function parseLogin(raw: unknown): { ok: true; value: LoginResponse } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '本机小红书服务返回的登录结果格式无效，请重试' };
  const data = raw as Record<string, unknown>;
  if (data.status === 'connected') {
    const name = normalizeName(data.name);
    return { ok: true, value: { status: 'connected', ...(name ? { name } : {}) } };
  }
  if (data.status === 'waiting') {
    const image = typeof data.image === 'string' ? data.image.trim() : '';
    if (!image || image.length > MAX_QR_CHARS || !QR_IMAGE_RE.test(image)) {
      return { ok: false, error: '登录二维码格式无效，请重试' };
    }
    const expiresIn = data.expiresIn;
    if (typeof expiresIn !== 'number' || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      return { ok: false, error: '登录二维码有效期无效，请重试' };
    }
    return { ok: true, value: { status: 'waiting', image, expiresIn } };
  }
  return { ok: false, error: '本机小红书服务返回了未识别的登录状态，请重试' };
}

export function XiaohongshuLogin({
  mode = 'settings',
  status: externalStatus,
  active = true,
  onConnected,
}: XiaohongshuLoginProps) {
  const uid = useId();
  const bodyId = uid + '-body';
  const [remoteStatus, setRemoteStatus] = useState<XhsAccountStatus>({ status: 'checking' });
  const [publishOverride, setPublishOverride] = useState<{ key: string; status: XhsAccountStatus } | null>(null);
  const [statusError, setStatusError] = useState('');
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [qr, setQr] = useState('');
  const [expiresAt, setExpiresAt] = useState(0);
  const [remaining, setRemaining] = useState(0);
  const [error, setError] = useState('');
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const external = externalStatus ?? { status: 'offline' as const };
  const externalKey = external.status + '\0' + ('name' in external ? external.name ?? '' : '');
  const externalKeyRef = useRef(externalKey);
  externalKeyRef.current = externalKey;

  function clearPollTimer() {
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }

  function stopPending() {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    clearPollTimer();
  }

  function closePanel() {
    stopPending();
    setOpen(false);
    setPhase('idle');
    setQr('');
    setExpiresAt(0);
    setRemaining(0);
    setError('');
  }

  function markConnected(name?: string) {
    const clean = normalizeName(name);
    const info: { name?: string } = clean ? { name: clean } : {};
    if (mode === 'settings') setRemoteStatus({ status: 'connected', ...info });
    stopPending();
    setOpen(false);
    setPhase('idle');
    setQr('');
    setExpiresAt(0);
    setRemaining(0);
    setError('');
    onConnectedRef.current?.(info);
  }

  function expire(run: number) {
    if (seqRef.current !== run) return;
    stopPending();
    setPhase('expired');
    setQr('');
    setExpiresAt(0);
    setRemaining(0);
    setError('');
  }

  function schedulePoll(run: number, controller: AbortController, deadline: number) {
    if (seqRef.current !== run || controller.signal.aborted) return;
    const delay = Math.max(0, Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    pollTimerRef.current = window.setTimeout(() => {
      pollTimerRef.current = null;
      void pollStatus(run, controller, deadline);
    }, delay);
  }

  async function pollStatus(run: number, controller: AbortController, deadline: number) {
    if (seqRef.current !== run || controller.signal.aborted) return;
    if (Date.now() >= deadline) {
      expire(run);
      return;
    }
    let raw: unknown;
    try {
      raw = await rpc<unknown>('publish.xhs.status', {}, { signal: controller.signal });
    } catch (err) {
      if (seqRef.current !== run || controller.signal.aborted || isAbortError(err)) return;
      clearPollTimer();
      setPhase('error');
      setQr('');
      setExpiresAt(0);
      setRemaining(0);
      setError(errorText(err, '查询扫码状态失败，请重试'));
      return;
    }
    if (seqRef.current !== run || controller.signal.aborted) return;
    if (Date.now() >= deadline) {
      expire(run);
      return;
    }
    let parsed: StatusResponse;
    try {
      parsed = parseStatus(raw);
    } catch (err) {
      clearPollTimer();
      setPhase('error');
      setQr('');
      setExpiresAt(0);
      setRemaining(0);
      setError(errorText(err, '查询扫码状态失败，请重试'));
      return;
    }
    if (parsed.status === 'connected') {
      markConnected(parsed.name);
      return;
    }
    if (Date.now() >= deadline) {
      expire(run);
      return;
    }
    schedulePoll(run, controller, deadline);
  }

  async function startLogin() {
    stopPending();
    const run = seqRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    setOpen(true);
    setPhase('starting');
    setError('');
    setQr('');
    setExpiresAt(0);
    setRemaining(0);
    let raw: unknown;
    try {
      raw = await rpc<unknown>('publish.xhs.login', {}, { signal: controller.signal });
    } catch (err) {
      if (seqRef.current !== run || controller.signal.aborted || isAbortError(err)) return;
      setPhase('error');
      setQr('');
      setError(errorText(err, '无法获取小红书登录二维码，请重试'));
      return;
    }
    if (seqRef.current !== run || controller.signal.aborted) return;
    const parsed = parseLogin(raw);
    if (!parsed.ok) {
      setPhase('error');
      setQr('');
      setError(parsed.error);
      return;
    }
    if (parsed.value.status === 'connected') {
      markConnected(parsed.value.name);
      return;
    }
    const deadline = Date.now() + parsed.value.expiresIn * 1000;
    setQr(parsed.value.image);
    setExpiresAt(deadline);
    setPhase('waiting');
    schedulePoll(run, controller, deadline);
  }

  async function refreshStatus() {
    stopPending();
    const run = seqRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    setStatusError('');
    let raw: unknown;
    try {
      raw = await rpc<unknown>('publish.xhs.status', {}, { signal: controller.signal });
    } catch (err) {
      if (seqRef.current !== run || controller.signal.aborted || isAbortError(err)) return;
      const message = errorText(err, '读取小红书连接状态失败');
      setStatusError(message);
      if (mode === 'settings') setRemoteStatus({ status: 'offline' });
      else setPublishOverride({ key: externalKeyRef.current, status: { status: 'offline' } });
      return;
    }
    if (seqRef.current !== run || controller.signal.aborted) return;
    let parsed: StatusResponse;
    try {
      parsed = parseStatus(raw);
    } catch (err) {
      const message = errorText(err, '读取小红书连接状态失败');
      setStatusError(message);
      if (mode === 'settings') setRemoteStatus({ status: 'offline' });
      else setPublishOverride({ key: externalKeyRef.current, status: { status: 'offline' } });
      return;
    }
    if (mode === 'settings') setRemoteStatus(parsed);
    else setPublishOverride({ key: externalKeyRef.current, status: parsed });
  }

  function handleToggle() {
    if (open) closePanel();
    else if (effective.status === 'connected') void refreshStatus();
    else void startLogin();
  }

  useEffect(() => {
    setPublishOverride(null);
  }, [externalKey, mode]);

  useEffect(() => {
    if (mode !== 'settings') return;
    const controller = new AbortController();
    let cancelled = false;
    const run = seqRef.current;
    rpc<unknown>('publish.xhs.status', {}, { signal: controller.signal })
      .then(raw => {
        if (cancelled || seqRef.current !== run) return;
        try {
          setRemoteStatus(parseStatus(raw));
          setStatusError('');
        } catch (err) {
          setRemoteStatus({ status: 'offline' });
          setStatusError(errorText(err, '读取小红书连接状态失败'));
        }
      })
      .catch(err => {
        if (cancelled || seqRef.current !== run || isAbortError(err)) return;
        setRemoteStatus({ status: 'offline' });
        setStatusError(errorText(err, '读取小红书连接状态失败'));
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [mode]);

  useEffect(() => {
    if (active) return;
    stopPending();
    setOpen(false);
    setPhase('idle');
    setQr('');
    setExpiresAt(0);
    setRemaining(0);
    setError('');
  }, [active]);

  useEffect(() => () => {
    seqRef.current += 1;
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (phase !== 'waiting' || !expiresAt) {
      setRemaining(0);
      return;
    }
    let timer = 0;
    const update = () => {
      const ms = expiresAt - Date.now();
      if (ms <= 0) {
        setRemaining(0);
        expire(seqRef.current);
        return;
      }
      setRemaining(Math.ceil(ms / 1000));
      timer = window.setTimeout(update, Math.min(1000, ms));
    };
    update();
    return () => window.clearTimeout(timer);
  }, [phase, expiresAt]);

  const effective: XhsAccountStatus = mode === 'publish'
    ? (publishOverride && publishOverride.key === externalKey ? publishOverride.status : external)
    : remoteStatus;
  const connected = effective.status === 'connected';
  const statusLabel = effective.status === 'checking'
    ? '正在检查状态…'
    : connected
      ? '已连接' + (effective.name ? '：' + effective.name : '')
      : '未连接';
  const toggleLabel = open ? '收起' : connected ? '刷新状态' : '小红书登录';

  return (
    <section className={'xhsLogin' + (open ? ' open' : '')} aria-label="小红书登录">
      <div className="xhsLoginHead">
        <h2 className="xhsLoginTitle">小红书</h2>
        <span
          className={'xhsLoginBadge ' + (connected ? 'ok' : effective.status === 'checking' ? 'pending' : 'warn')}
          role="status"
          aria-live="polite"
        >
          {statusLabel}
        </span>
        <button
          type="button"
          className="xhsLoginBtn"
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={handleToggle}
        >
          {toggleLabel}
        </button>
      </div>
      {statusError && !open && <p className="xhsLoginNote" role="alert">{statusError}</p>}
      {open && (
        <div className="xhsLoginBody" id={bodyId}>
          {phase === 'starting' && (
            <p className="xhsLoginText" role="status">正在获取登录二维码…</p>
          )}
          {phase === 'waiting' && qr && (
            <div className="xhsLoginScan">
              <img className="xhsLoginQr" src={qr} alt="小红书登录二维码" width={180} height={180} />
              <div className="xhsLoginInfo">
                <p className="xhsLoginText">请用小红书 App 扫码，并在手机上确认登录。</p>
                <p className="xhsLoginMeta">二维码约 {remaining} 秒后过期</p>
                <div className="xhsLoginActions">
                  <button type="button" className="xhsLoginAction" onClick={() => void startLogin()}>刷新二维码</button>
                  <button type="button" className="xhsLoginAction" onClick={closePanel}>取消</button>
                </div>
                <p className="xhsLoginNote">二维码仅用于本次扫码，不会写入日志或浏览器存储。</p>
              </div>
            </div>
          )}
          {phase === 'expired' && (
            <>
              <p className="xhsLoginText" role="status">二维码已过期，请刷新后重新扫码。</p>
              <div className="xhsLoginActions">
                <button type="button" className="xhsLoginAction" onClick={() => void startLogin()}>刷新二维码</button>
                <button type="button" className="xhsLoginAction" onClick={closePanel}>取消</button>
              </div>
            </>
          )}
          {phase === 'error' && (
            <>
              <p className="xhsLoginError" role="alert">{error}</p>
              <div className="xhsLoginActions">
                <button type="button" className="xhsLoginAction" onClick={() => void startLogin()}>重试</button>
                <button type="button" className="xhsLoginAction" onClick={closePanel}>取消</button>
              </div>
            </>
          )}
          {phase !== 'error' && phase !== 'waiting' && (
            <p className="xhsLoginNote">二维码仅用于本次扫码，不会写入日志或浏览器存储。</p>
          )}
        </div>
      )}
    </section>
  );
}
