import React, { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import { rpc } from './rpc';
import { XiaohongshuLogin, type XhsAccountStatus } from './XiaohongshuLogin';
import { PlatformSettings } from './PlatformSettings';
import './PublishPanel.css';

export type Platform = 'youtube' | 'xhs' | 'douyin' | 'tiktok' | 'bilibili' | 'twitter';
export type Account = { platform: Platform; accountId: string; name: string; privacyLevels?: string[] };
export type Config = { configured: boolean; source: 'env' | 'file' | 'none'; accounts: Account[]; warning?: string };
export type RowStatus = 'submitted' | 'pending' | 'action' | 'success' | 'failed' | 'unknown';
export type Row = { platform: Platform; accountId: string; status: RowStatus; message: string; url?: string };
export type Receipt = { flowId?: string; results: Row[] };
type Target = { platform: Platform; accountId: string; option?: Record<string, unknown> };

const PLATFORMS: readonly Platform[] = ['youtube', 'xhs', 'douyin', 'tiktok', 'bilibili', 'twitter'];
const PLATFORM_LABEL: Record<Platform, string> = {
  youtube: 'YouTube',
  xhs: '小红书（本机 MCP）',
  douyin: '抖音',
  tiktok: 'TikTok',
  bilibili: '哔哩哔哩',
  twitter: 'X（Twitter）',
};
const STATUS_LABEL: Record<RowStatus, string> = {
  submitted: '已提交',
  pending: '处理中',
  action: '待操作',
  success: '成功',
  failed: '失败',
  unknown: '状态未知',
};
const STATUSES: readonly RowStatus[] = ['submitted', 'pending', 'action', 'success', 'failed', 'unknown'];
const XHS_VISIBILITIES = ['公开可见', '仅自己可见', '仅互关好友可见'] as const;
const TIKTOK_PRIVACY_VALUES = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY', 'FOLLOWER_OF_CREATOR'] as const;
const TIKTOK_PRIVACY_LABEL: Record<string, string> = {
  PUBLIC_TO_EVERYONE: '所有人可见',
  MUTUAL_FOLLOW_FRIENDS: '互关好友可见',
  SELF_ONLY: '仅自己可见',
  FOLLOWER_OF_CREATOR: '创作者粉丝可见',
};
const YOUTUBE_PRIVACY_LABEL: Record<string, string> = {
  private: '私密（仅自己可见）',
  unlisted: '不公开列出（仅链接可见）',
  public: '公开（所有人可见）',
};
const EXPORT_URL_RE = /^\/exports\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.mp4$/;
const POLL_INTERVAL_MS = 3000;
const MAX_AUTO_POLLS = 5;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

function accountKey(account: Pick<Account, 'platform' | 'accountId'>): string {
  return account.platform + ':' + account.accountId;
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function makeRequestId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, ch => {
    const r = Math.floor(Math.random() * 16);
    return (ch === 'x' ? r : (r % 4) + 8).toString(16);
  });
}

function isRowStatus(value: unknown): value is RowStatus {
  return typeof value === 'string' && (STATUSES as readonly string[]).includes(value);
}

function normalizeConfig(raw: Config): Config {
  const source = raw?.source === 'env' || raw?.source === 'file' ? raw.source : 'none';
  const accounts = Array.isArray(raw?.accounts)
    ? raw.accounts.filter((account): account is Account =>
      !!account && typeof account.accountId === 'string' && typeof account.name === 'string'
      && (PLATFORMS as readonly string[]).includes(account.platform))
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

function normalizeReceipt(raw: Receipt | undefined): Receipt {
  const results = Array.isArray(raw?.results)
    ? raw.results.filter(row => !!row && typeof row.accountId === 'string' && typeof row.platform === 'string')
      .map(row => ({
        ...row,
        status: isRowStatus(row.status) ? row.status : 'unknown',
        message: typeof row.message === 'string' ? row.message : '',
        ...(typeof row.url === 'string' && row.url.trim() ? { url: row.url } : {}),
      }))
    : [];
  return {
    ...(typeof raw?.flowId === 'string' && raw.flowId ? { flowId: raw.flowId } : {}),
    results,
  };
}

function safeHref(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    if (url.username || url.password) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

function hasTrackableAi(rows: Row[]): boolean {
  return rows.some(row => row.platform !== 'xhs' && row.status !== 'success' && row.status !== 'failed');
}

export function mergeStatusReceipt(prev: Receipt | null, next: Receipt): Receipt {
  if (!prev) return next;
  const results: Row[] = prev.results.map(row => {
    if (row.platform === 'xhs') return row;
    const updated = next.results.find(item => item.platform === row.platform && item.accountId === row.accountId);
    return updated ?? row;
  });
  for (const row of next.results) {
    if (row.platform === 'xhs') continue;
    if (!results.some(item => item.platform === row.platform && item.accountId === row.accountId)) {
      results.push(row);
    }
  }
  return {
    ...(next.flowId ?? prev.flowId ? { flowId: next.flowId ?? prev.flowId } : {}),
    results,
  };
}

function tiktokPrivacyOptions(account: Account): string[] {
  if (Array.isArray(account.privacyLevels)) return account.privacyLevels.filter(value => !!value);
  return [...TIKTOK_PRIVACY_VALUES];
}

function tiktokPrivacyText(value: string): string {
  return TIKTOK_PRIVACY_LABEL[value] ?? '其他可见范围';
}

function rowLinkLabel(status: RowStatus): string {
  if (status === 'action') return '打开待操作链接（手机确认）';
  if (status === 'success') return '查看作品';
  return '打开相关链接';
}

function sourceLabel(config: Config | null): string {
  if (!config) return '读取中';
  if (!config.configured) return '未配置';
  if (config.source === 'env') return '已配置 · 服务端环境变量';
  if (config.source === 'file') return '已配置 · 本机私有文件';
  return '已配置';
}

export type PublishPanelProps = {
  exportUrl?: string;
  defaultTitle?: string;
};

export function PublishPanel({ exportUrl, defaultTitle = '' }: PublishPanelProps) {
  const uid = useId();
  const id = (name: string) => uid + '-' + name;
  const panelRef = useRef<HTMLDivElement>(null);
  const formRef = useRef<HTMLFormElement>(null);
  const keyInputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLElement>(null);
  const autoCollapsedRef = useRef(false);
  const mountedRef = useRef(true);
  const loadingRef = useRef(false);
  const refreshQueuedRef = useRef(false);
  const loadConfigRef = useRef<(manual: boolean) => Promise<void>>(() => Promise.resolve());
  const keyBusyRef = useRef(false);
  const submittingRef = useRef(false);
  const refreshingRef = useRef(false);
  const requestIdRef = useRef('');
  const exportUrlRef = useRef(exportUrl);
  exportUrlRef.current = exportUrl;
  const lastExportUrlRef = useRef(exportUrl);

  const [config, setConfig] = useState<Config | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [loadingConfig, setLoadingConfig] = useState(false);
  const [configError, setConfigError] = useState('');
  const [configNotice, setConfigNotice] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [keyBusy, setKeyBusy] = useState(false);
  const [keyError, setKeyError] = useState('');
  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const [title, setTitle] = useState(defaultTitle);
  const [body, setBody] = useState('');
  const [aiDeclared, setAiDeclared] = useState(false);
  const [ytPrivacy, setYtPrivacy] = useState('private');
  const [xhsVisibility, setXhsVisibility] = useState<string>(XHS_VISIBILITIES[0]);
  const [biliTid, setBiliTid] = useState('');
  const [dyPrivate, setDyPrivate] = useState('');
  const [ttPrivacy, setTtPrivacy] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [focusNonce, setFocusNonce] = useState(0);
  const [submitError, setSubmitError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<Receipt | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState('');
  const [autoPolls, setAutoPolls] = useState(0);
  const [pageVisible, setPageVisible] = useState(true);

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
      setConfigError(errorMessage(err, '读取发布账号失败，请重试'));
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

  useEffect(() => {
    const container = panelRef.current?.closest<HTMLElement>('[role="tabpanel"]');
    if (!container) return;
    const sync = () => setPageVisible(!container.hidden);
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(container, { attributes: true, attributeFilter: ['hidden'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadConfig(false);
    return () => {
      mountedRef.current = false;
    };
  }, [loadConfig]);

  useEffect(() => {
    if (lastExportUrlRef.current === exportUrl) return;
    lastExportUrlRef.current = exportUrl;
    setReceipt(null);
    setSubmitError('');
    setRefreshError('');
    setAutoPolls(0);
    requestIdRef.current = '';
  }, [exportUrl]);

  useEffect(() => {
    if (!config || autoCollapsedRef.current) return;
    autoCollapsedRef.current = true;
    if ((config.configured && !config.warning) || config.accounts.length === 0) setSettingsOpen(false);
  }, [config]);

  useEffect(() => {
    if (!config) return;
    const validKeys = new Set(config.accounts.map(accountKey));
    setSelectedKeys(prev => {
      const next = prev.filter(key => validKeys.has(key));
      return next.length === prev.length ? prev : next;
    });
    setTtPrivacy(prev => {
      const next: Record<string, string> = {};
      for (const [key, value] of Object.entries(prev)) if (validKeys.has(key)) next[key] = value;
      return Object.keys(next).length === Object.keys(prev).length ? prev : next;
    });
  }, [config]);

  useEffect(() => {
    if (!focusNonce) return;
    formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [focusNonce]);

  useEffect(() => {
    if (!receipt) return;
    resultsRef.current?.scrollIntoView({ block: 'nearest' });
  }, [receipt !== null]);

  const accounts = config?.accounts ?? [];
  const selectedAccounts = useMemo(
    () => accounts.filter(account => selectedKeys.includes(accountKey(account))),
    [accounts, selectedKeys],
  );
  const selectedPlatforms = useMemo(() => new Set(selectedAccounts.map(account => account.platform)), [selectedAccounts]);
  const bodyOptional = selectedAccounts.length > 0
    && selectedAccounts.every(account => account.platform === 'youtube' || account.platform === 'twitter');
  const selectedTiktok = selectedAccounts.filter(account => account.platform === 'tiktok');
  const xhsAccounts = accounts.filter(account => account.platform === 'xhs');
  const xhsName = xhsAccounts[0]?.name?.trim() || xhsAccounts[0]?.accountId;
  const xhsStatus: XhsAccountStatus = !config
    ? { status: 'checking' }
    : xhsAccounts.length > 0
      ? { status: 'connected', ...(xhsName ? { name: xhsName } : {}) }
      : { status: 'offline' };
  const handleXhsConnected = useCallback(() => {
    if (mountedRef.current) void loadConfig(false);
  }, [loadConfig]);

  function markDirty() {
    requestIdRef.current = '';
    setSubmitError('');
  }

  async function saveKey(clear: boolean) {
    if (keyBusyRef.current) return;
    const value = clear ? '' : apiKey.trim();
    if (!clear) {
      if (!value) {
        setKeyError('请输入 AiToEarn API Key');
        keyInputRef.current?.focus();
        return;
      }
      if (value.length > 4096 || CONTROL_RE.test(value)) {
        setKeyError('API Key 格式无效：不能包含控制字符且不能超过 4096 个字符');
        keyInputRef.current?.focus();
        return;
      }
    }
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
      setKeyError(errorMessage(err, clear ? '清除 Key 失败，请重试' : '保存 Key 失败，请重试'));
    } finally {
      keyBusyRef.current = false;
      if (mountedRef.current) setKeyBusy(false);
    }
  }

  function handleKeySubmit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    void saveKey(false);
  }

  function toggleAccount(account: Account, checked: boolean) {
    const key = accountKey(account);
    setSelectedKeys(prev => checked
      ? (prev.includes(key) ? prev : [...prev, key])
      : prev.filter(item => item !== key));
    setErrors(prev => {
      if (!prev.targets) return prev;
      const next = { ...prev };
      delete next.targets;
      return next;
    });
    markDirty();
  }

  function validateAndBuild(): { payload?: { url: string; title: string; body: string; targets: Target[]; requestId: string }; errors?: Record<string, string> } {
    const nextErrors: Record<string, string> = {};
    const trimmedTitle = title.trim();
    const trimmedBody = body.trim();
    if (!trimmedTitle) nextErrors.title = '请填写发布标题';
    if (!trimmedBody && !bodyOptional) nextErrors.body = '请填写发布正文';
    if (!exportUrl || !EXPORT_URL_RE.test(exportUrl)) nextErrors.exportUrl = '请先在“导出”页签导出成片，再发布';
    if (selectedAccounts.length === 0) nextErrors.targets = '请至少勾选一个已授权账号';
    let tid: number | undefined;
    if (selectedPlatforms.has('bilibili')) {
      const raw = biliTid.trim();
      const parsed = Number(raw);
      if (!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed <= 0) {
        nextErrors.biliTid = '请填写有效的 B 站分区编号（正整数，例如 138）';
      } else {
        tid = parsed;
      }
    }
    for (const account of selectedTiktok) {
      const key = accountKey(account);
      const options = tiktokPrivacyOptions(account);
      const value = ttPrivacy[key] ?? '';
      if (options.length === 0) nextErrors['tiktok:' + key] = '该 TikTok 账号没有可用的可见范围选项';
      else if (!value || !options.includes(value)) nextErrors['tiktok:' + key] = '请为这个 TikTok 账号选择可见范围（无默认）';
    }
    if (Object.keys(nextErrors).length > 0) return { errors: nextErrors };
    const targets: Target[] = selectedAccounts.map(account => {
      const base = { platform: account.platform, accountId: account.accountId };
      if (account.platform === 'youtube') {
        return { ...base, option: { privacyStatus: ytPrivacy, containsSyntheticMedia: aiDeclared } };
      }
      if (account.platform === 'xhs') {
        return { ...base, option: { is_ai_generated: aiDeclared, visibility: xhsVisibility } };
      }
      if (account.platform === 'bilibili') {
        return { ...base, option: { tid: tid as number, copyright: 1 } };
      }
      if (account.platform === 'tiktok') {
        return { ...base, option: { privacy_level: ttPrivacy[accountKey(account)], is_aigc: aiDeclared } };
      }
      if (account.platform === 'douyin') {
        return { ...base, ...(dyPrivate !== '' ? { option: { private_status: Number(dyPrivate) } } : {}) };
      }
      return { ...base, option: { made_with_ai: aiDeclared } };
    });
    if (!requestIdRef.current) requestIdRef.current = makeRequestId();
    return {
      payload: {
        url: exportUrl as string,
        title: trimmedTitle,
        body: trimmedBody,
        targets,
        requestId: requestIdRef.current,
      },
    };
  }

  async function handleSubmit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    if (submittingRef.current || receipt) return;
    setSubmitError('');
    const built = validateAndBuild();
    if (built.errors) {
      setErrors(built.errors);
      setFocusNonce(nonce => nonce + 1);
      return;
    }
    setErrors({});
    const payload = built.payload;
    if (!payload) return;
    submittingRef.current = true;
    setSubmitting(true);
    const sentUrl = payload.url;
    try {
      const raw = await rpc<Receipt>('publish.send', payload);
      if (!mountedRef.current) return;
      if (exportUrlRef.current !== sentUrl) {
        setSubmitError('成片已更新，上一次提交的回执未显示；请先到发布平台核对，避免重复发送。');
        return;
      }
      setReceipt(normalizeReceipt(raw));
      setAutoPolls(0);
      setRefreshError('');
    } catch (err) {
      if (!mountedRef.current) return;
      setSubmitError(errorMessage(err, '提交发布失败，未自动重试；请确认状态后再手动操作'));
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }

  const refreshStatus = useCallback(async (flowId: string) => {
    if (!flowId || refreshingRef.current) return;
    refreshingRef.current = true;
    if (mountedRef.current) {
      setRefreshing(true);
      setRefreshError('');
    }
    try {
      const raw = await rpc<Receipt>('publish.status', { flowId });
      if (!mountedRef.current) return;
      setReceipt(prev => mergeStatusReceipt(prev, normalizeReceipt(raw)));
    } catch (err) {
      if (!mountedRef.current) return;
      setRefreshError(errorMessage(err, '刷新进度失败，状态未确认，请稍后再试'));
      setAutoPolls(MAX_AUTO_POLLS);
    } finally {
      refreshingRef.current = false;
      if (mountedRef.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!receipt?.flowId) return;
    if (autoPolls >= MAX_AUTO_POLLS) return;
    if (!hasTrackableAi(receipt.results)) return;
    const flowId = receipt.flowId;
    const timer = window.setTimeout(() => {
      setAutoPolls(count => count + 1);
      void refreshStatus(flowId);
    }, POLL_INTERVAL_MS);
    return () => window.clearTimeout(timer);
  }, [receipt, autoPolls, refreshStatus]);

  const exportReady = !!exportUrl && EXPORT_URL_RE.test(exportUrl);
  const anyError = Object.values(errors)[0];
  const trackable = receipt ? hasTrackableAi(receipt.results) : false;
  const pollNote = !receipt?.flowId
    ? ''
    : refreshing
      ? '正在查询 Flow 进度…'
      : refreshError
        ? ''
        : trackable && autoPolls >= MAX_AUTO_POLLS
          ? '已自动检查 ' + MAX_AUTO_POLLS + ' 次并停止，可点击“刷新进度”手动查询。'
          : trackable
            ? '提交后最多自动检查 ' + MAX_AUTO_POLLS + ' 次，也可手动刷新。'
            : '';

  const backToPublish = () => {
    setShowSettings(false);
    void loadConfig(false);
  };

  if (showSettings) {
    return (
      <div className="publishPanel" ref={panelRef}>
        <p className="publishHint publishSettingsNote" role="note">
          授权完成后点击「返回发布」，已导出的成片和已填写内容都会保留；未授权时不会上传或发布。
        </p>
        <PlatformSettings onBack={backToPublish} />
      </div>
    );
  }

  return (
    <div className="publishPanel" ref={panelRef}>
      {accounts.length > 0 ? (<section className="publishSettings" aria-labelledby={id('settings-title')}>
        <div className="publishSectionHead">
          <h2 id={id('settings-title')}>发布账号与连接</h2>
          <span className={'publishStatusBadge' + (config?.configured ? ' ok' : ' warn')}>
            AiToEarn：{sourceLabel(config)}
          </span>
          <button
            type="button"
            className="minor"
            id={id('refresh-accounts')}
            onClick={() => void loadConfig(true)}
            disabled={loadingConfig}
          >
            {loadingConfig ? '正在检查…' : '刷新账号'}
          </button>
        </div>
        {configError && <p className="publishError" role="alert">{configError}</p>}
        {config?.warning && <p className="publishWarn" role="status">{config.warning}</p>}
        {configNotice && <p className="publishNotice" role="status">{configNotice}</p>}
        <XiaohongshuLogin mode="publish" status={xhsStatus} active={pageVisible} onConnected={handleXhsConnected} />
        <details
          className="publishSettingsDetails"
          open={settingsOpen}
          onToggle={ev => {
            const next = ev.currentTarget.open;
            if (next !== settingsOpen) setSettingsOpen(next);
          }}
        >
          <summary>{config?.configured ? 'API Key 与平台授权设置' : '配置 API Key 与平台授权'}</summary>
          <div className="publishSettingsBody">
        <form className="publishKeyForm" onSubmit={handleKeySubmit} aria-label="配置 AiToEarn API Key">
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
            id={id('clear-key')}
            onClick={() => void saveKey(true)}
            disabled={keyBusy || config?.source !== 'file'}
            title={config?.source === 'env' ? '当前 Key 由服务端环境变量 AITOEARN_API_KEY 提供，需在服务端修改' : undefined}
          >
            {keyBusy ? '处理中…' : '清除 Key'}
          </button>
        </form>
        {keyError && <p className="publishError" id={id('key-error')} role="alert">{keyError}</p>}
        <p className="publishHint" id={id('key-hint')}>
          Key 只保存在本机后端私有配置或服务端环境变量 AITOEARN_API_KEY，不会回显或写入浏览器存储。
          {config?.source === 'env' ? '当前使用环境变量；清除只删除本机文件。' : ''}
        </p>
        <div className="publishLinks">
          <a href="https://aitoearn.cn/" target="_blank" rel="noopener noreferrer">AiToEarn 官网管理平台账号授权</a>
          <a href="https://github.com/xpzouying/xiaohongshu-mcp" target="_blank" rel="noopener noreferrer">xiaohongshu-mcp 开源项目</a>
        </div>
        <p className="publishHint">
          <b>小红书本机 MCP：</b>点击上方“小红书登录”，用小红书 App 扫码并在手机上确认；登录成功后账号会自动出现在下方列表。登录由本机开源 xiaohongshu-mcp（默认 http://127.0.0.1:18060）提供，本工具不读取浏览器 Cookie，也不保存登录凭据或二维码。
          {xhsAccounts.length === 0 && (!!config || !!configError) && (
            <>
              {' '}连接不可用时，可前往{' '}
              <a href="https://creator.xiaohongshu.com/" target="_blank" rel="noopener noreferrer">小红书创作中心</a>{' '}
              手动发布作为备选；本工具不会自动发送，也不会代你登录或宣称登录成功。
            </>
          )}
        </p>
          </div>
        </details>
      </section>) : (
        <section className="publishSettings publishAccountGate" aria-labelledby={id('settings-title')}>
          <div className="publishSectionHead">
            <h2 id={id('settings-title')}>选择发布账号</h2>
            <span className={'publishStatusBadge' + (config?.configured ? ' ok' : ' warn')}>
              AiToEarn：{sourceLabel(config)}
            </span>
            <button type="button" className="minor" id={id('refresh-accounts')} onClick={() => void loadConfig(true)} disabled={loadingConfig}>
              {loadingConfig ? '正在检查…' : '刷新账号'}
            </button>
          </div>
          {configError && <p className="publishError" role="alert">{configError}</p>}
          {config?.warning && <p className="publishWarn" role="status">{config.warning}</p>}
          {configNotice && <p className="publishNotice" role="status">{configNotice}</p>}
          {!config && !configError && <p className="publishHint" role="status">正在读取可用账号…</p>}
          {(!!config || !!configError) && <div className="publishNoAccountCard" role="status">
            <strong>当前没有可用账号</strong>
            <span>先在平台设置或下方小红书登录连接账号；授权完成后返回本视频，成片会保留。未授权前不会显示或发送稿件。</span>
            <button type="button" className="primary" id={id('open-platform-settings')} onClick={() => setShowSettings(true)}>
              前往平台设置
            </button>
          </div>}
          {(!!config || !!configError) && (
            <XiaohongshuLogin mode="publish" status={xhsStatus} active={pageVisible} onConnected={handleXhsConnected} />
          )}
        </section>
      )}
      {accounts.length > 0 && <form className="publishCompose" ref={formRef} onSubmit={handleSubmit} noValidate aria-labelledby={id('compose-title')}>
        <div className="publishSectionHead">
          <h2 id={id('compose-title')}>发布内容</h2>
          <span className={'publishTargetBadge' + (exportReady ? '' : ' warn')}>
            {exportReady ? '成片已就绪' : '尚未导出成片'}
          </span>
        </div>
        {!exportReady && (
          <p className="publishWarn" role="status">
            尚未导出成片。请先在“导出”页签导出 MP4；现在可以先配置账号、检查授权和选项。
          </p>
        )}
        {exportUrl && !exportReady && (
          <p className="publishError" role="alert">成片地址不符合发布要求，请重新导出。</p>
        )}

        <fieldset className="publishAccountsFieldset" aria-describedby={id('accounts-hint')}>
          <legend>选择要发布的账号 · 已选 {selectedAccounts.length} 个</legend>
          <p className="publishHint" id={id('accounts-hint')}>
            仅已授权账号可选择，未授权或未连接时禁用；不会自动上传，点击底部按钮才会提交。
          </p>
          <div className="publishPlatformGrid">
            {PLATFORMS.map(platform => {
              const list = accounts.filter(account => account.platform === platform);
              return (
                <div className="publishPlatformGroup" key={platform} data-platform={platform}>
                  <div className="publishPlatformTitle">{PLATFORM_LABEL[platform]}</div>
                  {list.length === 0 ? (
                    <label className={'publishAccountRow disabled' + (configError ? ' error' : '')}>
                      <input
                        type="checkbox"
                        disabled
                        checked={false}
                        onChange={() => undefined}
                        aria-label={platform === 'xhs'
                          ? '小红书 未登录，请点击上方小红书登录'
                          : PLATFORM_LABEL[platform] + ' 未授权，请先在 AiToEarn 官网绑定'}
                      />
                      <span className="publishAccountName">
                        {configError ? '读取失败' : platform === 'xhs' ? '未登录' : '未授权'}
                      </span>
                    </label>
                  ) : list.map(account => {
                    const key = accountKey(account);
                    const checked = selectedKeys.includes(key);
                    return (
                      <label className={'publishAccountRow' + (checked ? ' selected' : '')} key={key}>
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={submitting || !!receipt}
                          aria-label={account.name || account.accountId}
                          onChange={ev => toggleAccount(account, ev.target.checked)}
                        />
                        <span className="publishAccountName" title={account.name || account.accountId}>{account.name || account.accountId}</span>
                        {platform === 'xhs' && <span className="publishTag">本机</span>}
                      </label>
                    );
                  })}
                </div>
              );
            })}
          </div>
          {errors.targets && <p className="publishError" id={id('targets-error')} role="alert">{errors.targets}</p>}
        </fieldset>

        <div className="publishContentFields">
          <div className="publishField">
            <label htmlFor={id('title')}>
              标题
              <input
                id={id('title')}
                value={title}
                onChange={ev => {
                  setTitle(ev.target.value);
                  if (errors.title) setErrors(prev => { const next = { ...prev }; delete next.title; return next; });
                  markDirty();
                }}
                placeholder="发布标题"
                disabled={submitting || !!receipt}
                aria-invalid={errors.title ? true : undefined}
                aria-describedby={errors.title ? id('title-error') : undefined}
              />
            </label>
            {errors.title && <p className="publishError" id={id('title-error')} role="alert">{errors.title}</p>}
          </div>
          <div className="publishField">
            <label htmlFor={id('body')}>
              正文
              <textarea
                id={id('body')}
                rows={2}
                value={body}
                onChange={ev => {
                  setBody(ev.target.value);
                  if (errors.body) setErrors(prev => { const next = { ...prev }; delete next.body; return next; });
                  markDirty();
                }}
                placeholder={bodyOptional ? '仅选 YouTube / X 时正文可留空，填写则作为作品描述' : '发布正文或作品描述'}
                disabled={submitting || !!receipt}
                aria-invalid={errors.body ? true : undefined}
                aria-describedby={errors.body ? id('body-error') : undefined}
              />
            </label>
            {errors.body && <p className="publishError" id={id('body-error')} role="alert">{errors.body}</p>}
          </div>
        </div>

        <fieldset className="publishOptions" aria-describedby={id('options-hint')}>
          <legend>平台选项（随已选账号显示）</legend>
          {selectedPlatforms.size === 0 ? (
            <p className="publishHint" id={id('options-hint')}>勾选账号后显示对应平台选项。</p>
          ) : (
            <>
              <div className="publishOptionGrid">
                {selectedPlatforms.has('youtube') && (
                  <div className="publishOptionRow">
                    <label htmlFor={id('yt-privacy')}>
                      YouTube 可见范围
                      <select
                        id={id('yt-privacy')}
                        value={ytPrivacy}
                        onChange={ev => { setYtPrivacy(ev.target.value); markDirty(); }}
                        disabled={submitting || !!receipt}
                      >
                        {['private', 'unlisted', 'public'].map(value => (
                          <option key={value} value={value}>{YOUTUBE_PRIVACY_LABEL[value]}</option>
                        ))}
                      </select>
                    </label>
                  </div>
                )}
                {selectedPlatforms.has('xhs') && (
                  <div className="publishOptionRow">
                    <label htmlFor={id('xhs-visibility')}>
                      小红书可见范围
                      <select
                        id={id('xhs-visibility')}
                        value={xhsVisibility}
                        onChange={ev => { setXhsVisibility(ev.target.value); markDirty(); }}
                        disabled={submitting || !!receipt}
                      >
                        {XHS_VISIBILITIES.map(value => <option key={value} value={value}>{value}</option>)}
                      </select>
                    </label>
                  </div>
                )}
                {selectedPlatforms.has('bilibili') && (
                  <div className="publishOptionRow">
                    <label htmlFor={id('bili-tid')}>
                      B 站分区编号（数字，必填）
                      <input
                        id={id('bili-tid')}
                        type="number"
                        inputMode="numeric"
                        min={1}
                        step={1}
                        value={biliTid}
                        onChange={ev => {
                          setBiliTid(ev.target.value);
                          if (errors.biliTid) setErrors(prev => { const next = { ...prev }; delete next.biliTid; return next; });
                          markDirty();
                        }}
                        placeholder="填写数字分区编号，例如 138"
                        disabled={submitting || !!receipt}
                        aria-invalid={errors.biliTid ? true : undefined}
                        aria-describedby={errors.biliTid ? id('bili-tid-error') : id('options-hint')}
                      />
                    </label>
                  </div>
                )}
                {selectedPlatforms.has('douyin') && (
                  <div className="publishOptionRow">
                    <label htmlFor={id('dy-private')}>
                      抖音可见范围
                      <select
                        id={id('dy-private')}
                        value={dyPrivate}
                        onChange={ev => { setDyPrivate(ev.target.value); markDirty(); }}
                        disabled={submitting || !!receipt}
                      >
                        <option value="">平台默认（不指定）</option>
                        <option value="0">全部人可见</option>
                        <option value="1">仅自己可见</option>
                        <option value="2">好友可见</option>
                      </select>
                    </label>
                  </div>
                )}
                {selectedTiktok.map(account => {
                  const key = accountKey(account);
                  const options = tiktokPrivacyOptions(account);
                  const error = errors['tiktok:' + key];
                  return (
                    <div className="publishOptionRow" key={key}>
                      <label htmlFor={id('tt-' + key)}>
                        {(account.name || account.accountId)} 的 TikTok 可见范围（必选，无默认）
                        <select
                          id={id('tt-' + key)}
                          value={ttPrivacy[key] ?? ''}
                          onChange={ev => {
                            const value = ev.target.value;
                            setTtPrivacy(prev => ({ ...prev, [key]: value }));
                            if (error) setErrors(prev => { const next = { ...prev }; delete next['tiktok:' + key]; return next; });
                            markDirty();
                          }}
                          disabled={submitting || !!receipt || options.length === 0}
                          aria-invalid={error ? true : undefined}
                          aria-describedby={error ? id('tt-error-' + key) : id('options-hint')}
                        >
                          <option value="">请选择可见范围（必选）</option>
                          {options.map(value => <option key={value} value={value}>{tiktokPrivacyText(value)}</option>)}
                        </select>
                      </label>
                      {error && <p className="publishError" id={id('tt-error-' + key)} role="alert">{error}</p>}
                    </div>
                  );
                })}
              </div>
              {errors.biliTid && <p className="publishError" id={id('bili-tid-error')} role="alert">{errors.biliTid}</p>}
              <label className="publishCheckline" htmlFor={id('ai-declared')}>
                <input
                  id={id('ai-declared')}
                  type="checkbox"
                  checked={aiDeclared}
                  onChange={ev => { setAiDeclared(ev.target.checked); markDirty(); }}
                  disabled={submitting || !!receipt}
                />
                <span>AI 生成 / 合成内容声明（如实勾选）</span>
              </label>
              <p className="publishHint" id={id('options-hint')}>
                勾选后：YouTube、TikTok、X 会声明作品含 AI 生成 / 合成内容；小红书会同步标注，并在正文末尾自动追加“含 AI 生成内容”（已有该说明时不重复追加）。不勾选：按未声明 AI 内容提交，小红书正文不会追加。B 站会以原创投稿。
              </p>
            </>
          )}
        </fieldset>

        <div className="publishDestination" aria-live="polite">
          <b>将发送到</b>
          {selectedAccounts.length > 0 ? (
            <ul>
              {selectedAccounts.map(account => (
                <li key={accountKey(account)}>{PLATFORM_LABEL[account.platform]} · {account.name || account.accountId}</li>
              ))}
            </ul>
          ) : (
            <span>尚未选择账号</span>
          )}
        </div>
        {submitError && <p className="publishError" role="alert">{submitError}</p>}
        {anyError && !submitError && <p className="publishError" role="alert">请检查标红的必填项：{anyError}</p>}
        <div className="publishFooter">
          <button
            type="submit"
            className="primary publishSubmit"
            id={id('publish-submit')}
            disabled={submitting || !!receipt || !exportReady}
          >
            {submitting ? '正在提交发布…' : receipt ? '已提交，请查看下方状态' : selectedAccounts.length > 0 ? '确认发布到 ' + selectedAccounts.length + ' 个账号' : '确认发布'}
          </button>
          <p className="publishHint">点击后才会开始上传和发布；不自动重试，提交后不会重复发送。</p>
        </div>
      </form>}

      {receipt && (
        <section className="publishResults" ref={resultsRef} aria-labelledby={id('results-title')} aria-live="polite">
          <div className="publishSectionHead">
            <h2 id={id('results-title')}>发布进度</h2>
            {receipt.flowId && <span className="publishFlow">Flow {receipt.flowId}</span>}
            {receipt.flowId && (
              <button
                type="button"
                className="minor"
                id={id('refresh-status')}
                onClick={() => void refreshStatus(receipt.flowId as string)}
                disabled={refreshing}
              >
                {refreshing ? '刷新中…' : '刷新进度'}
              </button>
            )}
          </div>
          {receipt.results.length === 0 ? (
            <p className="publishWarn" role="status">服务端未返回发布记录，请刷新或到官网核对。</p>
          ) : (
            <ul className="publishResultList">
              {receipt.results.map(row => {
                const key = accountKey(row);
                const status: RowStatus = isRowStatus(row.status) ? row.status : 'unknown';
                const account = accounts.find(item => item.platform === row.platform && item.accountId === row.accountId);
                const href = safeHref(row.url);
                const platformName = PLATFORM_LABEL[row.platform] ?? row.platform;
                const accountName = account?.name || row.accountId;
                return (
                  <li className={'publishResultRow status-' + status} key={key} data-status={status} data-platform={row.platform}>
                    <div className="publishResultHead">
                      <span className="publishResultWho"><b>{platformName}</b> · {accountName}</span>
                      <span className={'publishBadge ' + status}>{STATUS_LABEL[status]}</span>
                    </div>
                    {row.message && <p className="publishResultMsg">{row.message}</p>}
                    {href && (
                      <a
                        className="publishResultLink"
                        href={href}
                        target="_blank"
                        rel="noopener noreferrer"
                        aria-label={rowLinkLabel(status) + '：' + platformName + ' ' + accountName}
                      >
                        {rowLinkLabel(status)}
                      </a>
                    )}
                    {row.url && !href && <span className="publishHint">链接不可用：仅显示 http(s) 安全地址。</span>}
                  </li>
                );
              })}
            </ul>
          )}
          {refreshError && <p className="publishError" role="alert">{refreshError}</p>}
          {pollNote && <p className="publishHint" role="status">{pollNote}</p>}
        </section>
      )}
    </div>
  );
}
