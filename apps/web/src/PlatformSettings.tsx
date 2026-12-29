import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { rpc } from './rpc';
import { XiaohongshuLogin, type XhsAccountStatus } from './XiaohongshuLogin';
import type { Account, Config, Platform } from './PublishPanel';
import './PlatformSettings.css';

type AuthPlatform = Exclude<Platform, 'xhs'>;

const ALL_PLATFORMS: readonly Platform[] = ['youtube', 'xhs', 'douyin', 'tiktok', 'bilibili', 'twitter'];
const AUTH_PLATFORMS: readonly AuthPlatform[] = ['youtube', 'douyin', 'tiktok', 'bilibili', 'twitter'];
const PLATFORM_LABEL: Record<AuthPlatform, string> = {
  youtube: 'YouTube',
  douyin: '抖音',
  tiktok: 'TikTok',
  bilibili: '哔哩哔哩',
  twitter: 'X（Twitter）',
};
const POLL_INTERVAL_MS = 4000;
const MAX_KEY_LENGTH = 4096;
const MAX_AUTH_CHARS = 2_000_000;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const AUTH_IMAGE_RE = /^data:image\/(?:png|jpe?g|webp);base64,[A-Za-z0-9+/=\s]+$/;

type AuthTarget = { kind: 'link'; href: string } | { kind: 'image'; src: string };
type AuthState =
  | { phase: 'idle' }
  | { phase: 'starting'; platform: AuthPlatform }
  | {
    phase: 'waiting';
    run: number;
    platform: AuthPlatform;
    sessionId: string;
    expiresAt: number;
    target: AuthTarget;
    instruction?: string;
    requiresSelection: boolean;
  }
  | { phase: 'expired'; platform: AuthPlatform }
  | { phase: 'completed'; platform: AuthPlatform; requiresSelection?: boolean }
  | { phase: 'error'; platform: AuthPlatform; message: string };

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function normalizeConfig(raw: Config): Config {
  const source = raw?.source === 'env' || raw?.source === 'file' ? raw.source : 'none';
  const accounts = Array.isArray(raw?.accounts)
    ? raw.accounts.filter((account): account is Account =>
      !!account && typeof account.accountId === 'string' && typeof account.name === 'string'
      && (ALL_PLATFORMS as readonly string[]).includes(account.platform))
      .map(account => ({
        ...account,
        ...(Array.isArray(account.privacyLevels)
          ? { privacyLevels: account.privacyLevels.filter((value): value is string => typeof value === 'string') }
          : {}),
      }))
    : [];
  return {
    configured: raw?.configured === true,
    source,
    accounts,
    ...(typeof raw?.warning === 'string' && raw.warning.trim() ? { warning: raw.warning } : {}),
  };
}

function sourceLabel(config: Config | null): string {
  if (!config) return '读取中';
  if (!config.configured) return '未配置';
  if (config.source === 'env') return '已配置 · 服务端环境变量';
  if (config.source === 'file') return '已配置 · 本机私有文件';
  return '已配置';
}

function parseAuthTarget(raw: unknown): AuthTarget | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > MAX_AUTH_CHARS) return null;
  if (value.startsWith('data:')) {
    return AUTH_IMAGE_RE.test(value) ? { kind: 'image', src: value } : null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return { kind: 'link', href: url.toString() };
  } catch {
    return null;
  }
}

type ParsedStart = {
  sessionId: string;
  expiresAt: number;
  target: AuthTarget;
  instruction?: string;
};

function parseAuthStart(raw: unknown): { ok: true; value: ParsedStart } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') return { ok: false, error: '授权服务返回的数据格式无效，请重试' };
  const data = raw as Record<string, unknown>;
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  if (!sessionId || sessionId.length > 512 || CONTROL_RE.test(sessionId)) {
    return { ok: false, error: '授权服务返回的会话无效，请重试' };
  }
  const target = parseAuthTarget(data.url);
  if (!target) return { ok: false, error: '授权服务返回的授权地址无效，请重试' };
  const expiresAt = typeof data.expiresAt === 'string' ? Date.parse(data.expiresAt) : NaN;
  if (!Number.isFinite(expiresAt)) return { ok: false, error: '授权服务返回的有效期无效，请重试' };
  const instruction = typeof data.instruction === 'string' ? data.instruction.trim().slice(0, 300) : '';
  return {
    ok: true,
    value: { sessionId, expiresAt, target, ...(instruction ? { instruction } : {}) },
  };
}

type ParsedStatus = { status: 'pending' | 'completed' | 'failed'; requiresSelection?: boolean };

function parseAuthStatus(raw: unknown): ParsedStatus | null {
  if (!raw || typeof raw !== 'object') return null;
  const data = raw as Record<string, unknown>;
  if (data.status !== 'pending' && data.status !== 'completed' && data.status !== 'failed') return null;
  return {
    status: data.status,
    ...(data.requiresSelection === true ? { requiresSelection: true } : {}),
  };
}

export function PlatformSettings({ onBack }: { onBack?: () => void } = {}) {
  const uid = useId();
  const id = (name: string) => uid + '-' + name;
  const mountedRef = useRef(true);
  const loadingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const loadConfigRef = useRef<(manual: boolean) => Promise<void>>(() => Promise.resolve());
  const keyBusyRef = useRef(false);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const startingRef = useRef<AuthPlatform | null>(null);

  const [config, setConfig] = useState<Config | null>(null);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [configError, setConfigError] = useState('');
  const [configNotice, setConfigNotice] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState('');
  const [keyOpen, setKeyOpen] = useState(false);
  const [auth, setAuth] = useState<AuthState>({ phase: 'idle' });
  const [remaining, setRemaining] = useState(0);

  const loadConfig = useCallback(async (manual: boolean) => {
    if (loadingRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    loadingRef.current = true;
    refreshQueuedRef.current = false;
    if (mountedRef.current) {
      setLoadingConfig(true);
      setConfigError('');
      if (manual) setConfigNotice('');
    }
    try {
      const raw = await rpc<Config>('publish.settings.get', {});
      if (!mountedRef.current) return;
      setConfig(normalizeConfig(raw));
      if (manual) setConfigNotice('账号状态已刷新');
    } catch (err) {
      if (!mountedRef.current) return;
      setConfigError(errorText(err, '读取发布账号失败，请重试'));
    } finally {
      loadingRef.current = false;
      if (mountedRef.current) setLoadingConfig(false);
      if (refreshQueuedRef.current) {
        refreshQueuedRef.current = false;
        if (mountedRef.current) void loadConfigRef.current(false);
      }
    }
  }, []);
  loadConfigRef.current = loadConfig;

  const halt = useCallback(() => {
    seqRef.current += 1;
    startingRef.current = null;
    controllerRef.current?.abort();
    controllerRef.current = null;
    if (pollTimerRef.current !== null) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const cancelAuth = useCallback(() => {
    halt();
    setRemaining(0);
    setAuth({ phase: 'idle' });
  }, [halt]);

  useEffect(() => {
    mountedRef.current = true;
    void loadConfig(false);
    return () => {
      mountedRef.current = false;
      halt();
    };
  }, [loadConfig, halt]);

  function expireAuth(run: number, platform: AuthPlatform) {
    if (seqRef.current !== run) return;
    halt();
    setRemaining(0);
    setAuth({ phase: 'expired', platform });
  }

  function schedulePoll(
    run: number,
    platform: AuthPlatform,
    sessionId: string,
    deadline: number,
    controller: AbortController,
  ) {
    if (seqRef.current !== run || controller.signal.aborted) return;
    const delay = Math.max(0, Math.min(POLL_INTERVAL_MS, deadline - Date.now()));
    pollTimerRef.current = window.setTimeout(() => {
      pollTimerRef.current = null;
      void pollStatus(run, platform, sessionId, deadline, controller);
    }, delay);
  }

  async function pollStatus(
    run: number,
    platform: AuthPlatform,
    sessionId: string,
    deadline: number,
    controller: AbortController,
  ) {
    if (seqRef.current !== run || controller.signal.aborted) return;
    if (Date.now() >= deadline) {
      expireAuth(run, platform);
      return;
    }
    let raw: unknown;
    try {
      raw = await rpc<unknown>('publish.auth.status', { platform, sessionId }, { signal: controller.signal });
    } catch (err) {
      if (seqRef.current !== run || controller.signal.aborted || isAbortError(err)) return;
      halt();
      setRemaining(0);
      setAuth({ phase: 'error', platform, message: errorText(err, '查询授权状态失败，请重试') });
      return;
    }
    if (seqRef.current !== run || controller.signal.aborted) return;
    const parsed = parseAuthStatus(raw);
    if (!parsed) {
      halt();
      setRemaining(0);
      setAuth({ phase: 'error', platform, message: '授权服务返回的状态格式无效，请重试' });
      return;
    }
    if (parsed.status === 'completed') {
      halt();
      setRemaining(0);
      setAuth({
        phase: 'completed',
        platform,
        ...(parsed.requiresSelection ? { requiresSelection: true } : {}),
      });
      void loadConfigRef.current(false);
      return;
    }
    if (parsed.status === 'failed') {
      halt();
      setRemaining(0);
      setAuth({ phase: 'error', platform, message: '授权未完成或已失败，请重新尝试' });
      return;
    }
    if (Date.now() >= deadline) {
      expireAuth(run, platform);
      return;
    }
    const selection = parsed.requiresSelection === true;
    setAuth(prev => prev.phase === 'waiting' && prev.sessionId === sessionId
      ? (prev.requiresSelection === selection ? prev : { ...prev, requiresSelection: selection })
      : prev);
    schedulePoll(run, platform, sessionId, deadline, controller);
  }

  async function startBind(platform: AuthPlatform) {
    if (startingRef.current === platform) return;
    if (!config) {
      if (configError) {
        setAuth({ phase: 'error', platform, message: '读取发布账号配置失败，请先刷新账号后重试' });
      }
      return;
    }
    if (!config.configured) {
      setKeyOpen(true);
      setKeyError('请先填写并保存 AiToEarn API Key，再绑定平台账号');
      window.setTimeout(() => keyInputRef.current?.focus(), 0);
      return;
    }
    cancelAuth();
    setKeyError('');
    setConfigNotice('');
    const run = seqRef.current;
    const controller = new AbortController();
    controllerRef.current = controller;
    startingRef.current = platform;
    setAuth({ phase: 'starting', platform });
    let raw: unknown;
    try {
      raw = await rpc<unknown>('publish.auth.start', { platform }, { signal: controller.signal });
    } catch (err) {
      if (seqRef.current !== run || controller.signal.aborted || isAbortError(err)) return;
      startingRef.current = null;
      controllerRef.current = null;
      setAuth({ phase: 'error', platform, message: errorText(err, '无法获取授权信息，请重试') });
      return;
    }
    if (seqRef.current !== run || controller.signal.aborted) return;
    startingRef.current = null;
    const parsed = parseAuthStart(raw);
    if (!parsed.ok) {
      controllerRef.current = null;
      setAuth({ phase: 'error', platform, message: parsed.error });
      return;
    }
    if (parsed.value.expiresAt <= Date.now()) {
      controllerRef.current = null;
      setRemaining(0);
      setAuth({ phase: 'expired', platform });
      return;
    }
    setAuth({
      phase: 'waiting',
      run,
      platform,
      sessionId: parsed.value.sessionId,
      expiresAt: parsed.value.expiresAt,
      target: parsed.value.target,
      ...(parsed.value.instruction ? { instruction: parsed.value.instruction } : {}),
      requiresSelection: false,
    });
    schedulePoll(run, platform, parsed.value.sessionId, parsed.value.expiresAt, controller);
  }

  function focusKey(message: string) {
    setKeyError(message);
    keyInputRef.current?.focus();
  }

  async function saveKey(clear: boolean) {
    if (keyBusyRef.current) return;
    const value = clear ? '' : apiKey.trim();
    if (!clear) {
      if (!value) {
        focusKey('请输入 AiToEarn API Key');
        return;
      }
      if (value.length > MAX_KEY_LENGTH || CONTROL_RE.test(value)) {
        focusKey('API Key 格式无效：不能包含控制字符且不能超过 4096 个字符');
        return;
      }
    }
    if (auth.phase !== 'idle' || startingRef.current) cancelAuth();
    keyBusyRef.current = true;
    setKeyBusy(true);
    setKeyError('');
    setConfigNotice('');
    try {
      const raw = await rpc<Config>('publish.settings.save', { apiKey: value });
      if (!mountedRef.current) return;
      setConfig(normalizeConfig(raw));
      setApiKey('');
      setConfigNotice(clear ? '已清除本机保存的 AiToEarn Key' : '已保存 AiToEarn Key，不会回显密钥');
    } catch (err) {
      if (!mountedRef.current) return;
      setKeyError(errorText(err, clear ? '清除 Key 失败，请重试' : '保存 Key 失败，请重试'));
    } finally {
      keyBusyRef.current = false;
      if (mountedRef.current) setKeyBusy(false);
    }
  }

  function handleKeySubmit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    void saveKey(false);
  }

  const handleXhsConnected = useCallback(() => {
    void loadConfigRef.current(true);
  }, []);

  const waitingRun = auth.phase === 'waiting' ? auth.run : 0;
  const waitingPlatform = auth.phase === 'waiting' ? auth.platform : null;
  const waitingSessionId = auth.phase === 'waiting' ? auth.sessionId : '';
  const waitingExpiresAt = auth.phase === 'waiting' ? auth.expiresAt : 0;

  useEffect(() => {
    if (!waitingPlatform || !waitingExpiresAt) {
      setRemaining(0);
      return;
    }
    const platform = waitingPlatform;
    const deadline = waitingExpiresAt;
    let timer = 0;
    const tick = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) {
        expireAuth(waitingRun, platform);
        return;
      }
      setRemaining(Math.ceil(ms / 1000));
      timer = window.setTimeout(tick, Math.min(1000, ms));
    };
    tick();
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingPlatform, waitingRun, waitingSessionId, waitingExpiresAt]);

  const accounts = config?.accounts ?? [];
  const xhsAccounts = accounts.filter(account => account.platform === 'xhs');
  const xhsName = xhsAccounts[0]?.name?.trim() || xhsAccounts[0]?.accountId;
  const xhsStatus: XhsAccountStatus = !config
    ? { status: configError ? 'offline' : 'checking' }
    : xhsAccounts.length > 0
      ? { status: 'connected', ...(xhsName ? { name: xhsName } : {}) }
      : { status: 'offline' };

  const authLabel = auth.phase === 'idle' ? '' : PLATFORM_LABEL[auth.platform];

  return (
    <div className="platformSettings">
      {onBack && <div className="platformBackBar">
        <button type="button" className="minor" onClick={onBack}>← 返回发布</button>
      </div>}
      <div className="platformToolbar">
        <h2>发布平台账号</h2>
        <span className={'platformStatusBadge' + (config?.configured ? ' ok' : ' warn')}>
          AiToEarn：{sourceLabel(config)}
        </span>
        <button
          type="button"
          className="minor"
          onClick={() => void loadConfig(true)}
          disabled={loadingConfig}
        >
          {loadingConfig ? '正在检查…' : '刷新账号'}
        </button>
      </div>
      <p className="platformIntro">按需选择一个平台绑定账号；授权完成后返回来源稿件，不会自动上传或发布作品。未授权时不会上传作品。</p>
      {configError && <p className="platformError" role="alert">{configError}</p>}
      {config?.warning && <p className="platformWarn" role="status">{config.warning}</p>}
      {configNotice && <p className="platformNotice" role="status">{configNotice}</p>}

      <section aria-label="平台选择">
        <p className="platformHint">先选择要发布的目标平台，再查看对应连接方式。</p>
      </section>

      <section aria-label="小红书本机连接">
        <XiaohongshuLogin mode="publish" status={xhsStatus} onConnected={handleXhsConnected} />
      </section>

      <details className="platformKeyDetails" open={keyOpen}
        onToggle={ev => { const next = ev.currentTarget.open; if (next !== keyOpen) setKeyOpen(next); }}>
        <summary>连接器设置 · AiToEarn API Key（需要绑定其他平台时再展开）</summary>
      <section className="platformKey" aria-labelledby={id('key-title')}>
        <div className="platformKeyHead">
          <h3 id={id('key-title')}>AiToEarn API Key</h3>
          <span className="platformHint">统一用于以下 5 个平台的账号授权。</span>
        </div>
        <form className="platformKeyForm" onSubmit={handleKeySubmit} aria-label="配置 AiToEarn API Key">
          <label htmlFor={id('api-key')}>
            AiToEarn API Key
            <input
              id={id('api-key')}
              ref={keyInputRef}
              type="password"
              name="aitoearn-api-key"
              value={apiKey}
              onChange={ev => {
                setApiKey(ev.target.value);
                if (keyError) setKeyError('');
                if (auth.phase !== 'idle' || startingRef.current) cancelAuth();
              }}
              placeholder={config?.configured ? '输入新 Key 以替换；不会显示已保存的 Key' : '粘贴 AiToEarn Open Platform API Key'}
              autoComplete="off"
              spellCheck={false}
              disabled={keyBusy}
              aria-invalid={keyError ? true : undefined}
              aria-describedby={keyError ? id('key-error') : id('key-hint')}
            />
          </label>
          <button type="submit" className="minor" disabled={keyBusy || !apiKey.trim()}>
            {keyBusy ? '保存中…' : '保存 Key'}
          </button>
          <button
            type="button"
            className="minor"
            onClick={() => void saveKey(true)}
            disabled={keyBusy || config?.source !== 'file'}
            title={config?.source === 'env' ? '当前 Key 由服务端环境变量 AITOEARN_API_KEY 提供，需在服务端修改' : undefined}
          >
            {keyBusy ? '处理中…' : '清除 Key'}
          </button>
        </form>
        {keyError && <p className="platformError" id={id('key-error')} role="alert">{keyError}</p>}
        <p className="platformHint" id={id('key-hint')}>
          {config?.source === 'env'
            ? '当前使用服务端环境变量 AITOEARN_API_KEY；清除只删除本机保存的文件，不改环境变量。'
            : 'Key 只保存在本机后端私有配置或服务端环境变量 AITOEARN_API_KEY，不会回显或写入浏览器存储。'}
        </p>
        <div className="platformLinks">
          <a href="https://aitoearn.cn/" target="_blank" rel="noopener noreferrer">AiToEarn 官网管理平台授权</a>
        </div>
      </section>
      </details>

      <section aria-label="选择要绑定的平台">
        <div className="platformGrid">
          {AUTH_PLATFORMS.map(platform => {
            const list = accounts.filter(account => account.platform === platform);
            const connected = list.length > 0;
            const starting = auth.phase === 'starting' && auth.platform === platform;
            const active = auth.phase === 'waiting' && auth.platform === platform;
            const statusText = config ? (connected ? '已连接' : '未绑定') : configError ? '读取失败' : '读取中';
            return (
              <div
                className={'platformCard' + (connected ? ' connected' : '') + (active ? ' active' : '')}
                data-platform={platform}
                key={platform}
              >
                <div className="platformCardHead">
                  <h3>{PLATFORM_LABEL[platform]}</h3>
                  <span className={'platformBadge' + (connected ? ' ok' : ' warn')}>{statusText}</span>
                  <button
                    type="button"
                    className="minor"
                    onClick={() => void startBind(platform)}
                    disabled={starting || (loadingConfig && !config)}
                  >
                    {starting ? '正在获取…' : connected ? '添加账号' : '绑定账号'}
                  </button>
                </div>
                {list.length === 0 ? (
                  <p className="platformEmpty">
                    {config ? '暂无已授权账号' : configError ? '账号读取失败，请刷新重试' : '正在读取账号…'}
                  </p>
                ) : (
                  <ul className="platformAccounts">
                    {list.map(account => (
                      <li key={account.accountId} title={account.name || account.accountId}>
                        {account.name || account.accountId}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {auth.phase !== 'idle' && (
        <section
          className="platformAuth"
          aria-label="平台授权"
          data-auth-phase={auth.phase}
          data-auth-platform={auth.platform}
        >
          {auth.phase === 'starting' && (
            <>
              <div className="platformAuthHead">
                <h3>正在获取 {authLabel} 授权信息…</h3>
                <button type="button" className="minor" onClick={cancelAuth}>取消</button>
              </div>
              <p className="platformHint" role="status">正在向 AiToEarn 请求授权链接或二维码。</p>
            </>
          )}

          {auth.phase === 'waiting' && (
            <>
              <div className="platformAuthHead">
                <h3>正在授权：{authLabel}</h3>
                <span className="platformBadge pending">等待中</span>
                <button type="button" className="minor" onClick={cancelAuth}>取消</button>
              </div>
              <div className="platformAuthBody">
                {auth.target.kind === 'image' && (
                  <img
                    className="platformAuthQr"
                    src={auth.target.src}
                    alt={authLabel + ' 授权二维码'}
                    width={160}
                    height={160}
                  />
                )}
                <div className="platformAuthInfo">
                  {auth.instruction && <p className="platformAuthInstruction">{auth.instruction}</p>}
                  {auth.target.kind === 'link' ? (
                    <>
                      <p>
                        点击下方按钮打开 {authLabel} 官方授权页面，在官方页面完成登录与授权后回到本页，状态会自动更新。授权完成后将返回来源稿件，成片与草稿保留。
                      </p>
                      <a
                        className="platformAuthLink"
                        href={auth.target.href}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        打开 {authLabel} 官方授权页面
                      </a>
                      <p className="platformHint">本工具不会自动跳转，也不会代你登录或操作账号。</p>
                    </>
                  ) : (
                    <>
                      <p>请使用 {authLabel} App 扫描二维码，并在手机上确认授权。</p>
                      <p className="platformHint">二维码仅用于本次授权，不会写入日志或浏览器存储。</p>
                    </>
                  )}
                  {auth.requiresSelection && (
                    <p className="platformWarn" role="status">
                      请在官方授权页选择要绑定的账号，再回到本页等待授权完成。
                    </p>
                  )}
                  <p className="platformMeta" role="status">等待授权结果… 约 {remaining} 秒后过期</p>
                </div>
              </div>
            </>
          )}

          {auth.phase === 'expired' && (
            <>
              <div className="platformAuthHead">
                <h3>{authLabel} 授权已过期</h3>
                <button type="button" className="minor" onClick={() => void startBind(auth.platform)}>重试</button>
                <button type="button" className="minor" onClick={cancelAuth}>关闭</button>
              </div>
              <p className="platformHint">授权链接或二维码已失效，请点击“重试”重新获取。</p>
            </>
          )}

          {auth.phase === 'error' && (
            <>
              <div className="platformAuthHead">
                <h3>{authLabel} 授权未完成</h3>
                <button type="button" className="minor" onClick={() => void startBind(auth.platform)}>重试</button>
                <button type="button" className="minor" onClick={cancelAuth}>关闭</button>
              </div>
              <p className="platformError" role="alert">{auth.message}</p>
            </>
          )}

          {auth.phase === 'completed' && (
            <>
              <div className="platformAuthHead">
                <h3>{authLabel} 授权已完成</h3>
                <span className="platformBadge ok">已连接</span>
                <button type="button" className="minor" onClick={cancelAuth}>关闭</button>
              </div>
              <p className="platformNotice" role="status">
                {auth.requiresSelection ? '已按官方授权页的选择完成授权，账号列表已刷新。' : '账号列表已刷新，可在上方查看已连接账号。'}
              </p>
            </>
          )}
        </section>
      )}
    </div>
  );
}
