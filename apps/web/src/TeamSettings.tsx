import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { rpc } from './rpc';
import './TeamSettings.css';

type TeamUser = { email: string; phone: string; hasPassword: boolean; isAdmin: boolean };
type TeamMember = { phone: string; email: string; owner: boolean };
type Team = {
  id: string;
  name: string;
  owner: boolean;
  paidUntil: number | null;
  active: boolean;
  members: TeamMember[];
};
type ShareItem = { id: string; name: string; size: number; createdAt: number };
type TeamState = { user: TeamUser | null; team: Team | null; shares: ShareItem[] };
type AdminTeam = { id: string; name: string; paidUntil: number | null; active: boolean };
type TeamInvite = { url: string; code: string; expiresAt: number };
type ProjectItem = { id: string; name: string; revision: number };
type ImportedProject = { id: string; name: string };

const INVALID_STATE = '团队服务返回的数据格式无效，请重试';
const EMPTY_STATE: TeamState = { user: null, team: null, shares: [] };
const DAY_MS = 24 * 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseUser(raw: unknown): TeamUser {
  if (!isRecord(raw)) throw new Error(INVALID_STATE);
  const { email, phone, hasPassword, isAdmin } = raw;
  if (typeof email !== 'string' || typeof phone !== 'string'
    || typeof hasPassword !== 'boolean' || typeof isAdmin !== 'boolean') {
    throw new Error(INVALID_STATE);
  }
  return { email, phone, hasPassword, isAdmin };
}

function parseMember(raw: unknown): TeamMember {
  if (!isRecord(raw)) throw new Error(INVALID_STATE);
  const { phone, email, owner } = raw;
  if (typeof phone !== 'string' || typeof email !== 'string' || typeof owner !== 'boolean') {
    throw new Error(INVALID_STATE);
  }
  return { phone, email, owner };
}

function parseTeam(raw: unknown): Team {
  if (!isRecord(raw)) throw new Error(INVALID_STATE);
  const { id, name, owner, paidUntil, active, members } = raw;
  if (typeof id !== 'string' || typeof name !== 'string' || typeof owner !== 'boolean'
    || typeof active !== 'boolean' || !Array.isArray(members)) {
    throw new Error(INVALID_STATE);
  }
  if (paidUntil !== null && (typeof paidUntil !== 'number' || !Number.isFinite(paidUntil))) {
    throw new Error(INVALID_STATE);
  }
  return { id, name, owner, paidUntil, active, members: members.map(parseMember) };
}

function parseShare(raw: unknown): ShareItem {
  if (!isRecord(raw)) throw new Error(INVALID_STATE);
  const { id, name, size, createdAt } = raw;
  if (typeof id !== 'string' || typeof name !== 'string'
    || typeof size !== 'number' || !Number.isFinite(size)
    || typeof createdAt !== 'number' || !Number.isFinite(createdAt)) {
    throw new Error(INVALID_STATE);
  }
  return { id, name, size, createdAt };
}

function parseTeamState(raw: unknown): TeamState {
  if (!isRecord(raw) || !('user' in raw) || !('team' in raw) || !Array.isArray(raw.shares)) {
    throw new Error(INVALID_STATE);
  }
  return {
    user: raw.user === null ? null : parseUser(raw.user),
    team: raw.team === null ? null : parseTeam(raw.team),
    shares: raw.shares.map(parseShare),
  };
}

function parseAdminTeams(raw: unknown): AdminTeam[] {
  if (!isRecord(raw) || !Array.isArray(raw.teams)) throw new Error(INVALID_STATE);
  return raw.teams.map(item => {
    if (!isRecord(item)) throw new Error(INVALID_STATE);
    const { id, name, paidUntil, active } = item;
    if (typeof id !== 'string' || typeof name !== 'string' || typeof active !== 'boolean') {
      throw new Error(INVALID_STATE);
    }
    if (paidUntil !== null && (typeof paidUntil !== 'number' || !Number.isFinite(paidUntil))) {
      throw new Error(INVALID_STATE);
    }
    return { id, name, paidUntil, active };
  });
}

function parseInvite(raw: unknown): TeamInvite {
  if (!isRecord(raw)) throw new Error(INVALID_STATE);
  const { url, code, expiresAt } = raw;
  if (typeof url !== 'string' || !url.trim() || typeof code !== 'string' || !code.trim()
    || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) {
    throw new Error(INVALID_STATE);
  }
  return { url, code, expiresAt };
}

function parseProjects(raw: unknown): ProjectItem[] {
  if (!isRecord(raw) || !Array.isArray(raw.projects)) throw new Error(INVALID_STATE);
  return raw.projects.map(item => {
    if (!isRecord(item)) throw new Error(INVALID_STATE);
    const { id, name, revision } = item;
    if (typeof id !== 'string' || typeof name !== 'string'
      || typeof revision !== 'number' || !Number.isFinite(revision)) {
      throw new Error(INVALID_STATE);
    }
    return { id, name, revision };
  });
}

function parseImport(raw: unknown): ImportedProject {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.name !== 'string') {
    throw new Error('导入结果格式无效，请重试');
  }
  return { id: raw.id, name: raw.name };
}

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error && err.message.trim() ? err.message : fallback;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatDateTime(ms: number): string {
  if (!Number.isFinite(ms)) return '未知';
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '未知';
  return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
    + ' ' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}

function toDateTimeLocal(ms: number): string {
  const date = new Date(ms);
  return date.getFullYear() + '-' + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate())
    + 'T' + pad2(date.getHours()) + ':' + pad2(date.getMinutes());
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size < 0) return '未知大小';
  if (size < 1024) return size + ' B';
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
  if (size < 1024 * 1024 * 1024) return (size / (1024 * 1024)).toFixed(1) + ' MB';
  return (size / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function extractInviteCode(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const direct = url.searchParams.get('code') ?? url.searchParams.get('team-invite');
      if (direct?.trim()) return direct.trim();
      const hash = url.hash.startsWith('#') ? url.hash.slice(1) : '';
      if (hash) {
        const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : hash;
        const params = new URLSearchParams(query);
        const fromHash = params.get('code') ?? params.get('team-invite');
        if (fromHash?.trim()) return fromHash.trim();
      }
    } catch {
      return '';
    }
    return '';
  }
  return trimmed;
}

const LOCAL_CODE_NOTICE = '本机联调，验证码已写入 Relay 本地收件箱，未发外部邮件';

function codeNotice(raw: unknown, email: string): string {
  return isRecord(raw) && raw.delivery === 'local'
    ? LOCAL_CODE_NOTICE
    : '验证码已发送至 ' + email + '，请查收邮箱。';
}

function useAlive() {
  const ref = useRef(true);
  useEffect(() => {
    ref.current = true;
    return () => {
      ref.current = false;
    };
  }, []);
  return ref;
}

export function TeamSettings({ inviteCode = '' }: { inviteCode?: string }) {
  const [state, setState] = useState<TeamState | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const alive = useAlive();
  const loadSeq = useRef(0);

  const loadState = useCallback(async (quiet: boolean) => {
    const seq = ++loadSeq.current;
    if (!quiet) setLoading(true);
    setLoadError('');
    try {
      const raw = await rpc<unknown>('team.state', {});
      if (!alive.current || seq !== loadSeq.current) return;
      setState(parseTeamState(raw));
    } catch (err) {
      if (!alive.current || seq !== loadSeq.current) return;
      setLoadError(errorText(err, '读取团队状态失败，请重试'));
    } finally {
      if (alive.current && seq === loadSeq.current) setLoading(false);
    }
  }, [alive]);

  useEffect(() => {
    void loadState(false);
  }, [loadState]);

  const refresh = useCallback(async () => {
    await loadState(true);
  }, [loadState]);

  const applyState = useCallback((next: TeamState) => {
    setState(next);
    setLoadError('');
  }, []);

  const signOutLocal = useCallback(() => {
    setState(EMPTY_STATE);
    setLoadError('');
  }, []);

  return <section className="teamSettings" aria-label="团队设置">
    {loading && !state ? <p className="teamHint" role="status">正在读取团队状态…</p> : null}
    {!state && !loading && loadError ? <div className="teamNotice error" role="alert">
      <span>{loadError}</span>
      <button type="button" className="teamButton" onClick={() => void loadState(false)}>重试</button>
    </div> : null}
    {state ? <>
      {loadError ? <div className="teamNotice error" role="alert">
        <span>{loadError}</span>
        <button type="button" className="teamButton" onClick={() => void refresh()}>重试</button>
      </div> : null}
      {state.user ? <>
        <AccountBar user={state.user} onLoggedOut={signOutLocal} onRefresh={refresh} />
        {state.team ? <>
          <TeamCard team={state.team} onRefresh={refresh} />
          {state.team.active ? <SharePanel shares={state.shares} onRefresh={refresh} /> : null}
        </> : <NoTeamPanel onRefresh={refresh} inviteCode={inviteCode} />}
        {state.user.isAdmin ? <AdminPanel onRefresh={refresh} /> : null}
      </> : <LoginPanel onState={applyState} inviteCode={inviteCode} />}
    </> : null}
  </section>;
}

function LoginPanel({ onState, inviteCode = '' }: { onState: (state: TeamState) => void; inviteCode?: string }) {
  const uid = useId();
  const fieldId = (name: string) => uid + '-' + name;
  const alive = useAlive();
  const [mode, setMode] = useState<'code' | 'password'>('code');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [sending, setSending] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [sentTo, setSentTo] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const sendRef = useRef(false);
  const submitRef = useRef(false);

  function switchMode(next: 'code' | 'password') {
    if (mode === next) return;
    setMode(next);
    setError('');
    setNotice('');
  }

  async function sendCode() {
    if (sendRef.current) return;
    const target = email.trim();
    if (!target) {
      setError('请先填写邮箱，再发送验证码');
      return;
    }
    sendRef.current = true;
    setSending(true);
    setError('');
    setNotice('');
    try {
      const raw = await rpc<unknown>('team.code', { email: target, purpose: 'login' });
      if (!alive.current) return;
      setSentTo(target);
      setNotice(codeNotice(raw, target));
    } catch (err) {
      if (alive.current) setError(errorText(err, '发送验证码失败，请重试'));
    } finally {
      sendRef.current = false;
      if (alive.current) setSending(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitRef.current) return;
    const targetEmail = email.trim();
    const targetPhone = phone.trim();
    if (!targetEmail || !targetPhone) {
      setError('请同时填写邮箱和手机号');
      return;
    }
    if (mode === 'code' && !code.trim()) {
      setError('请输入邮箱验证码');
      return;
    }
    if (mode === 'password' && !password) {
      setError('请输入登录密码');
      return;
    }
    submitRef.current = true;
    setSubmitting(true);
    setError('');
    setNotice('');
    try {
      const params = mode === 'code'
        ? { email: targetEmail, phone: targetPhone, code: code.trim() }
        : { email: targetEmail, phone: targetPhone, password };
      const raw = await rpc<unknown>('team.login', params);
      if (!alive.current) return;
      const next = parseTeamState(raw);
      setCode('');
      setPassword('');
      onState(next);
    } catch (err) {
      if (alive.current) setError(errorText(err, '登录失败，请检查信息后重试'));
    } finally {
      submitRef.current = false;
      if (alive.current) setSubmitting(false);
    }
  }

  return <div className="teamStack">
    {inviteCode ? <div className="teamNotice warn" role="note">
      <strong>已收到团队邀请。</strong>
      <span>请先登录；登录后会在「团队设置」预填邀请码，需由你确认后才会加入。</span>
    </div> : null}
    <div className="teamNotice" role="note">
      <strong>团队登录</strong>
      <span>邮箱与手机号需要同时提供。验证成功后再选择团队。</span>
    </div>
    <form className="teamCard" method="post" noValidate aria-label="团队登录" onSubmit={event => void submit(event)}>
      <div className="teamCardHead">
        <h2>团队登录</h2>
        <div className="teamModeSwitch" role="group" aria-label="登录方式">
          <button type="button" className={'teamModeButton' + (mode === 'code' ? ' active' : '')}
            aria-pressed={mode === 'code'} onClick={() => switchMode('code')}>验证码</button>
          <button type="button" className={'teamModeButton' + (mode === 'password' ? ' active' : '')}
            aria-pressed={mode === 'password'} onClick={() => switchMode('password')}>密码</button>
        </div>
      </div>
      <p className="teamHint">请输入手机号和邮箱两者。邮箱验证码首次登录会自动注册；已设置密码时可改用密码登录。</p>
      <div className="teamFieldGrid">
        <div className="teamField">
          <label htmlFor={fieldId('email')}>邮箱</label>
          <input id={fieldId('email')} type="email" inputMode="email" autoComplete="email"
            value={email} onChange={event => setEmail(event.target.value)} placeholder="name@example.com" />
        </div>
        <div className="teamField">
          <label htmlFor={fieldId('phone')}>手机号</label>
          <input id={fieldId('phone')} type="tel" inputMode="tel" autoComplete="tel"
            value={phone} onChange={event => setPhone(event.target.value)} placeholder="13800138000" />
        </div>
      </div>
      {mode === 'code' ? <div className="teamField">
        <label htmlFor={fieldId('code')}>邮箱验证码</label>
        <div className="teamInlineControl">
          <input id={fieldId('code')} type="text" inputMode="numeric" autoComplete="one-time-code"
            value={code} onChange={event => setCode(event.target.value)} placeholder="输入邮箱验证码" />
          <button type="button" className="teamButton" onClick={() => void sendCode()}
            disabled={sending || submitting}>{sending ? '正在发送…' : sentTo ? '重新发送' : '发送验证码'}</button>
        </div>
        {sentTo ? <small className="teamHint">验证码为一次性验证码，请勿转发。</small> : null}
      </div> : <div className="teamField">
        <label htmlFor={fieldId('password')}>登录密码</label>
        <input id={fieldId('password')} type="password" autoComplete="current-password"
          value={password} onChange={event => setPassword(event.target.value)} placeholder="已设置的登录密码" />
        <small className="teamHint">仅设置过密码的账号可用；忘记密码时请先用邮箱验证码登录后重新设置。</small>
      </div>}
      {error ? <p className="teamError" role="alert">{error}</p> : null}
      {notice ? <p className="teamSuccess" role="status">{notice}</p> : null}
      <div className="teamActions">
        <button type="submit" className="teamButton primary" disabled={submitting || sending}>
          {submitting ? '正在登录…' : mode === 'code' ? '验证码登录' : '密码登录'}
        </button>
      </div>
    </form>
  </div>;
}

function AccountBar({ user, onLoggedOut, onRefresh }: {
  user: TeamUser;
  onLoggedOut: () => void;
  onRefresh: () => Promise<void>;
}) {
  const alive = useAlive();
  const [loggingOut, setLoggingOut] = useState(false);
  const [error, setError] = useState('');
  const outRef = useRef(false);

  async function logout() {
    if (outRef.current) return;
    outRef.current = true;
    setLoggingOut(true);
    setError('');
    try {
      await rpc('team.logout', {});
      if (!alive.current) return;
      onLoggedOut();
    } catch (err) {
      if (alive.current) setError(errorText(err, '退出登录失败，请重试'));
    } finally {
      outRef.current = false;
      if (alive.current) setLoggingOut(false);
    }
  }

  return <div className="teamStack">
    <div className="teamCard teamAccount">
      <div className="teamAccountInfo">
        <div className="teamAccountName">
          <span className="teamAvatar" aria-hidden="true">{user.email.slice(0, 1).toUpperCase() || '?'}</span>
          <strong>{user.email}</strong>
          {user.isAdmin ? <span className="teamBadge admin">平台管理员</span> : null}
        </div>
        <span className="teamMeta">手机号 {user.phone}</span>
      </div>
      <button type="button" className="teamButton" onClick={() => void logout()} disabled={loggingOut}>
        {loggingOut ? '正在退出…' : '退出登录'}
      </button>
    </div>
    {error ? <p className="teamError" role="alert">{error}</p> : null}
    <PasswordPanel email={user.email} hasPassword={user.hasPassword} onSaved={onRefresh} />
  </div>;
}

function PasswordPanel({ email, hasPassword, onSaved }: {
  email: string;
  hasPassword: boolean;
  onSaved: () => Promise<void>;
}) {
  const uid = useId();
  const fieldId = (name: string) => uid + '-' + name;
  const alive = useAlive();
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [sent, setSent] = useState(false);
  const [sending, setSending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const sendRef = useRef(false);
  const saveRef = useRef(false);
  const title = hasPassword ? '修改登录密码' : '设置登录密码';

  async function sendCode() {
    if (sendRef.current) return;
    sendRef.current = true;
    setSending(true);
    setError('');
    setNotice('');
    try {
      const raw = await rpc<unknown>('team.code', { email, purpose: 'password' });
      if (!alive.current) return;
      setSent(true);
      setNotice(isRecord(raw) && raw.delivery === 'local' ? LOCAL_CODE_NOTICE : '新的验证码已发送至 ' + email + '，请查收邮箱。');
    } catch (err) {
      if (alive.current) setError(errorText(err, '发送验证码失败，请重试'));
    } finally {
      sendRef.current = false;
      if (alive.current) setSending(false);
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saveRef.current) return;
    if (!sent) {
      setError('请先发送并填写新的邮箱验证码');
      return;
    }
    if (!code.trim()) {
      setError('请输入邮箱验证码');
      return;
    }
    if (!password) {
      setError('请输入新密码');
      return;
    }
    if (password !== confirm) {
      setError('两次输入的密码不一致');
      return;
    }
    saveRef.current = true;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      await rpc('team.password', { code: code.trim(), password });
      if (!alive.current) return;
      setSent(false);
      setCode('');
      setPassword('');
      setConfirm('');
      setNotice('密码已保存。每次设置或修改密码都需要重新发送新的邮箱验证码。');
      await onSaved();
    } catch (err) {
      if (alive.current) setError(errorText(err, '保存密码失败，请重试'));
    } finally {
      saveRef.current = false;
      if (alive.current) setSaving(false);
    }
  }

  return <details className="teamCard teamDisclosure">
    <summary>{title}<span className="teamSummaryHint">每次需新的邮箱验证码</span></summary>
    <form className="teamDetailsBody" method="post" noValidate aria-label={title} onSubmit={event => void save(event)}>
      <p className="teamHint">每次设置或修改密码都需要新的邮箱验证码，验证码将发送至 {email}。</p>
      <div className="teamField">
        <label htmlFor={fieldId('pcode')}>新邮箱验证码</label>
        <div className="teamInlineControl">
          <input id={fieldId('pcode')} type="text" inputMode="numeric" autoComplete="one-time-code"
            value={code} onChange={event => setCode(event.target.value)} placeholder="输入本次验证码" />
          <button type="button" className="teamButton" onClick={() => void sendCode()}
            disabled={sending || saving}>{sending ? '正在发送…' : sent ? '重新发送新验证码' : '发送邮箱验证码'}</button>
        </div>
      </div>
      <div className="teamFieldGrid">
        <div className="teamField">
          <label htmlFor={fieldId('pnew')}>新密码</label>
          <input id={fieldId('pnew')} type="password" autoComplete="new-password"
            value={password} onChange={event => setPassword(event.target.value)} placeholder="新密码" />
        </div>
        <div className="teamField">
          <label htmlFor={fieldId('pconfirm')}>确认新密码</label>
          <input id={fieldId('pconfirm')} type="password" autoComplete="new-password"
            value={confirm} onChange={event => setConfirm(event.target.value)} placeholder="再次输入新密码" />
        </div>
      </div>
      {error ? <p className="teamError" role="alert">{error}</p> : null}
      {notice ? <p className="teamSuccess" role="status">{notice}</p> : null}
      <div className="teamActions">
        <button type="submit" className="teamButton primary" disabled={saving || sending || !sent}>
          {saving ? '正在保存…' : hasPassword ? '确认修改密码' : '保存密码'}
        </button>
      </div>
    </form>
  </details>;
}

function NoTeamPanel({ onRefresh, inviteCode = '' }: { onRefresh: () => Promise<void>; inviteCode?: string }) {
  const uid = useId();
  const fieldId = (name: string) => uid + '-' + name;
  const alive = useAlive();
  const [name, setName] = useState('');
  const [invite, setInvite] = useState(inviteCode);
  const [creating, setCreating] = useState(false);
  const [joining, setJoining] = useState(false);
  const [createError, setCreateError] = useState('');
  const [joinError, setJoinError] = useState('');
  const createRef = useRef(false);
  const joinRef = useRef(false);

  useEffect(() => {
    if (inviteCode) setInvite(inviteCode);
  }, [inviteCode]);

  async function createTeam(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (createRef.current) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setCreateError('请输入团队名称');
      return;
    }
    createRef.current = true;
    setCreating(true);
    setCreateError('');
    try {
      await rpc('team.create', { name: trimmed });
      if (!alive.current) return;
      setName('');
      await onRefresh();
    } catch (err) {
      if (alive.current) setCreateError(errorText(err, '创建团队失败，请重试'));
    } finally {
      createRef.current = false;
      if (alive.current) setCreating(false);
    }
  }

  async function joinTeam(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (joinRef.current) return;
    const raw = invite.trim();
    if (!raw) {
      setJoinError('请输入邀请码或粘贴邀请链接');
      return;
    }
    const code = extractInviteCode(raw);
    if (!code) {
      setJoinError('邀请链接中缺少 code 参数，请重新复制完整邀请链接');
      return;
    }
    joinRef.current = true;
    setJoining(true);
    setJoinError('');
    try {
      await rpc('team.join', { code });
      if (!alive.current) return;
      setInvite('');
      await onRefresh();
    } catch (err) {
      if (alive.current) setJoinError(errorText(err, '加入团队失败，请检查邀请码或链接后重试'));
    } finally {
      joinRef.current = false;
      if (alive.current) setJoining(false);
    }
  }

  return <div className="teamTwoCol">
    <form className="teamCard" method="post" noValidate aria-label="创建团队" onSubmit={event => void createTeam(event)}>
      <div className="teamCardHead">
        <h2>创建团队</h2>
      </div>
      <p className="teamHint">负责人和成员不能自助开通，需平台管理员线下收款后开通。未付费也可先创建团队并查看团队编号；开通后才能邀请成员、加入与分享。</p>
      <div className="teamField">
        <label htmlFor={fieldId('name')}>团队名称</label>
        <input id={fieldId('name')} type="text" value={name}
          onChange={event => setName(event.target.value)} placeholder="例如：星辰工作室" />
      </div>
      {createError ? <p className="teamError" role="alert">{createError}</p> : null}
      <div className="teamActions">
        <button type="submit" className="teamButton primary" disabled={creating}>{creating ? '正在创建…' : '创建团队'}</button>
      </div>
    </form>
    <form className="teamCard" method="post" noValidate aria-label="加入团队" onSubmit={event => void joinTeam(event)}>
      <div className="teamCardHead">
        <h2>加入团队</h2>
      </div>
      <p className="teamHint">仅对应已登录账号接受后绑定到团队。可直接粘贴负责人发来的邀请链接，系统会从链接中提取 code。</p>
      {inviteCode ? <p className="teamHint" role="status">已预填收到的邀请码，请核对账号后点击「加入团队」确认。</p> : null}
      <div className="teamField">
        <label htmlFor={fieldId('invite')}>邀请码或邀请链接</label>
        <input id={fieldId('invite')} type="text" value={invite}
          onChange={event => setInvite(event.target.value)} placeholder="粘贴邀请链接或输入邀请码" />
      </div>
      {joinError ? <p className="teamError" role="alert">{joinError}</p> : null}
      <div className="teamActions">
        <button type="submit" className="teamButton primary" disabled={joining}>{joining ? '正在加入…' : '加入团队'}</button>
      </div>
    </form>
  </div>;
}

function TeamCard({ team, onRefresh }: { team: Team; onRefresh: () => Promise<void> }) {
  const uid = useId();
  const fieldId = (name: string) => uid + '-' + name;
  const alive = useAlive();
  const [inviteEmail, setInviteEmail] = useState('');
  const [invitePhone, setInvitePhone] = useState('');
  const [inviteTarget, setInviteTarget] = useState<{ email: string; phone: string } | null>(null);
  const [inviteResult, setInviteResult] = useState<TeamInvite | null>(null);
  const [inviteError, setInviteError] = useState('');
  const [inviting, setInviting] = useState(false);
  const [copyNotice, setCopyNotice] = useState('');
  const [confirmTarget, setConfirmTarget] = useState<TeamMember | null>(null);
  const [removing, setRemoving] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const inviteRef = useRef(false);
  const removeRef = useRef(false);

  async function invite(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inviteRef.current) return;
    const email = inviteEmail.trim();
    const phone = invitePhone.trim();
    if (!email || !phone) {
      setInviteError('邀请必须同时填写邮箱和手机号');
      return;
    }
    inviteRef.current = true;
    setInviting(true);
    setInviteError('');
    setInviteResult(null);
    setCopyNotice('');
    try {
      const raw = await rpc<unknown>('team.invite', { email, phone });
      if (!alive.current) return;
      setInviteResult(parseInvite(raw));
      setInviteTarget({ email, phone });
      setInviteEmail('');
      setInvitePhone('');
    } catch (err) {
      if (alive.current) setInviteError(errorText(err, '生成邀请失败，请重试'));
    } finally {
      inviteRef.current = false;
      if (alive.current) setInviting(false);
    }
  }

  async function copyValue(value: string, label: string) {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
        throw new Error('剪贴板不可用');
      }
      await navigator.clipboard.writeText(value);
      if (alive.current) setCopyNotice(label + '已复制');
    } catch {
      if (alive.current) setCopyNotice('复制失败，请手动选择文本复制');
    }
  }

  function askRemove(member: TeamMember) {
    setConfirmTarget(member);
    setRemoveError('');
  }

  function cancelRemove() {
    if (removing) return;
    setConfirmTarget(null);
    setRemoveError('');
  }

  async function confirmRemove() {
    if (!confirmTarget || removeRef.current) return;
    const target = confirmTarget;
    removeRef.current = true;
    setRemoving(true);
    setRemoveError('');
    try {
      await rpc('team.remove', { phone: target.phone, email: target.email });
      if (!alive.current) return;
      setConfirmTarget(null);
      await onRefresh();
    } catch (err) {
      if (alive.current) setRemoveError(errorText(err, '解绑成员失败，请重试'));
    } finally {
      removeRef.current = false;
      if (alive.current) setRemoving(false);
    }
  }

  const statusText = team.active ? '有效期内' : team.paidUntil !== null ? '已到期' : '未开通';

  return <div className="teamCard">
    <div className="teamCardHead">
      <h2>{team.name}</h2>
      <span className={'teamBadge ' + (team.active ? 'ok' : 'warn')}>{statusText}</span>
      <span className="teamBadge">{team.owner ? '负责人' : '成员'}</span>
    </div>
    <dl className="teamInfoGrid">
      <div>
        <dt>团队编号</dt>
        <dd><code>{team.id}</code></dd>
      </div>
      <div>
        <dt>有效期</dt>
        <dd>{team.paidUntil !== null ? formatDateTime(team.paidUntil) : '未开通'}</dd>
      </div>
      <div>
        <dt>状态</dt>
        <dd>{team.active ? '已开通，可使用团队功能' : statusText === '已到期' ? '已到期，需管理员续期' : '未开通，需管理员线下收款后开通'}</dd>
      </div>
    </dl>
    {!team.active ? <p className="teamNotice warn" role="note">
      团队当前不可用。请联系平台管理员线下收款后开通或续期；开通前不能邀请、分享、导入或加入。
    </p> : null}
    {team.active && team.owner ? <details className="teamDisclosure teamNestedDisclosure">
      <summary>邀请成员</summary>
      <form className="teamDetailsBody" method="post" noValidate aria-label="邀请成员" onSubmit={event => void invite(event)}>
        <p className="teamHint">邀请必须同时绑定目标成员的手机号和邮箱；对方使用对应账号登录后，通过邀请链接或邀请码加入。</p>
        <div className="teamFieldGrid">
          <div className="teamField">
            <label htmlFor={fieldId('iemail')}>成员邮箱</label>
            <input id={fieldId('iemail')} type="email" inputMode="email"
              value={inviteEmail} onChange={event => setInviteEmail(event.target.value)} placeholder="member@example.com" />
          </div>
          <div className="teamField">
            <label htmlFor={fieldId('iphone')}>成员手机号</label>
            <input id={fieldId('iphone')} type="tel" inputMode="tel"
              value={invitePhone} onChange={event => setInvitePhone(event.target.value)} placeholder="13800138000" />
          </div>
        </div>
        {inviteError ? <p className="teamError" role="alert">{inviteError}</p> : null}
        <div className="teamActions">
          <button type="submit" className="teamButton primary" disabled={inviting}>{inviting ? '正在生成…' : '生成邀请'}</button>
        </div>
        {inviteResult && inviteTarget ? <div className="teamInviteResult" role="group" aria-label="邀请链接和邀请码">
          <p className="teamHint">仅绑定邮箱 {inviteTarget.email} 与手机号 {inviteTarget.phone} 的账号可接受邀请；有效期至 {formatDateTime(inviteResult.expiresAt)}。</p>
          <div className="teamField">
            <label htmlFor={fieldId('ilink')}>邀请链接</label>
            <div className="teamInlineControl">
              <input id={fieldId('ilink')} type="text" readOnly value={inviteResult.url} onFocus={event => event.currentTarget.select()} />
              <button type="button" className="teamButton" onClick={() => void copyValue(inviteResult.url, '邀请链接')}>复制链接</button>
            </div>
          </div>
          <div className="teamField">
            <label htmlFor={fieldId('icode')}>邀请码</label>
            <div className="teamInlineControl">
              <input id={fieldId('icode')} type="text" readOnly value={inviteResult.code} onFocus={event => event.currentTarget.select()} />
              <button type="button" className="teamButton" onClick={() => void copyValue(inviteResult.code, '邀请码')}>复制邀请码</button>
            </div>
          </div>
          {copyNotice ? <p className="teamSuccess" role="status">{copyNotice}</p> : null}
        </div> : null}
      </form>
    </details> : null}
    <div className="teamMembersBlock">
      <h3>成员<span className="teamCount">{team.members.length}</span></h3>
      {team.members.length ? <ul className="teamMemberList">
        {team.members.map((member, index) => {
          const confirming = !!confirmTarget && confirmTarget.phone === member.phone && confirmTarget.email === member.email;
          const canRemove = team.owner && team.active && !member.owner;
          return <li key={member.email + '|' + member.phone + '|' + index} className="teamMember">
            <div className="teamMemberRow">
              <div className="teamMemberInfo">
                <strong>{member.email}</strong>
                <span className="teamMeta">{member.phone}</span>
                {member.owner ? <span className="teamBadge ok">负责人</span> : <span className="teamBadge">成员</span>}
              </div>
              {canRemove && !confirming ? <button type="button" className="teamButton danger subtle"
                onClick={() => askRemove(member)}>解绑</button> : null}
            </div>
            {confirming ? <div className="teamConfirm" role="group" aria-label={'确认解绑 ' + member.email}>
              <p>确认解绑该成员？提交时会同时校验手机号和邮箱；解绑后对方立即失去团队访问。</p>
              <p className="teamConfirmTarget">
                <span>手机号：{member.phone}</span>
                <span>邮箱：{member.email}</span>
              </p>
              {removeError ? <p className="teamError" role="alert">{removeError}</p> : null}
              <div className="teamActions">
                <button type="button" className="teamButton danger" onClick={() => void confirmRemove()}
                  disabled={removing}>{removing ? '正在解绑…' : '确认解绑'}</button>
                <button type="button" className="teamButton" onClick={cancelRemove} disabled={removing}>取消</button>
              </div>
            </div> : null}
          </li>;
        })}
      </ul> : <p className="teamHint">团队暂无成员。</p>}
    </div>
  </div>;
}

function SharePanel({ shares, onRefresh }: { shares: ShareItem[]; onRefresh: () => Promise<void> }) {
  const alive = useAlive();
  const projectSeq = useRef(0);
  const shareRef = useRef(false);
  const importRef = useRef(false);
  const [projects, setProjects] = useState<ProjectItem[] | null>(null);
  const [projectsLoading, setProjectsLoading] = useState(false);
  const [projectsError, setProjectsError] = useState('');
  const [sharingId, setSharingId] = useState<string | null>(null);
  const [shareProgress, setShareProgress] = useState<{ done: number; total: number } | null>(null);
  const [shareError, setShareError] = useState('');
  const [shareNotice, setShareNotice] = useState('');
  const [importingId, setImportingId] = useState<string | null>(null);
  const [importError, setImportError] = useState('');
  const [importNotice, setImportNotice] = useState('');

  async function loadProjects() {
    const seq = ++projectSeq.current;
    setProjectsLoading(true);
    setProjectsError('');
    try {
      const raw = await rpc<unknown>('team.projects', {});
      if (!alive.current || seq !== projectSeq.current) return;
      setProjects(parseProjects(raw));
    } catch (err) {
      if (alive.current && seq === projectSeq.current) {
        setProjectsError(errorText(err, '读取已保存工程失败，请重试'));
      }
    } finally {
      if (alive.current && seq === projectSeq.current) setProjectsLoading(false);
    }
  }

  async function shareProject(project: ProjectItem) {
    if (shareRef.current) return;
    shareRef.current = true;
    setSharingId(project.id);
    setShareProgress(null);
    setShareError('');
    setShareNotice('');
    try {
      await rpc('team.share', { projectId: project.id }, {
        onProgress: (done, total) => {
          if (alive.current) setShareProgress({ done, total });
        },
      });
      if (!alive.current) return;
      setSharingId(null);
      setShareProgress(null);
      setShareNotice('已分享「' + project.name + '」到团队，同队成员可导入副本。');
      await onRefresh();
    } catch (err) {
      if (alive.current) {
        setShareError(errorText(err, '分享工程失败，请重试'));
        setSharingId(null);
        setShareProgress(null);
      }
    } finally {
      shareRef.current = false;
    }
  }

  async function importShare(item: ShareItem) {
    if (importRef.current) return;
    importRef.current = true;
    setImportingId(item.id);
    setImportError('');
    setImportNotice('');
    try {
      const raw = await rpc<unknown>('team.import', { shareId: item.id });
      if (!alive.current) return;
      const imported = parseImport(raw);
      setProjects(null);
      setImportNotice('已导入「' + imported.name + '」为独立工程副本（编号 ' + imported.id + '），请在工程列表打开。');
    } catch (err) {
      if (alive.current) setImportError(errorText(err, '导入分享失败，请重试'));
    } finally {
      importRef.current = false;
      if (alive.current) setImportingId(null);
    }
  }

  function progressText() {
    if (!shareProgress) return '正在打包并上传到同队…';
    const total = shareProgress.total;
    if (total > 0) {
      const percent = Math.max(0, Math.min(100, Math.round((shareProgress.done / total) * 100)));
      return '正在打包上传 ' + percent + '%';
    }
    return '正在打包并上传到同队…';
  }

  return <div className="teamCard">
    <div className="teamCardHead">
      <h2>项目分享</h2>
      <span className="teamBadge">{shares.length} 个分享</span>
    </div>
    <p className="teamHint">分享会打包已保存工程的数据和引用的图片、视频、音频等媒体文件，上传到团队 Relay，仅当前有效团队的同队成员可获取。导入会保存为独立工程副本，不覆盖现有工程。</p>
    <details className="teamDisclosure teamNestedDisclosure"
      onToggle={event => {
        if (event.currentTarget.open && projects === null && !projectsLoading) void loadProjects();
      }}>
      <summary>分享已保存工程</summary>
      <div className="teamDetailsBody">
        <div className="teamActions">
          <button type="button" className="teamButton" onClick={() => void loadProjects()}
            disabled={projectsLoading}>{projectsLoading ? '正在读取…' : '刷新工程列表'}</button>
        </div>
        {projectsLoading && projects === null ? <p className="teamHint" role="status">正在读取已保存工程…</p> : null}
        {projectsError ? <div className="teamNotice error" role="alert">
          <span>{projectsError}</span>
          <button type="button" className="teamButton" onClick={() => void loadProjects()}>重试</button>
        </div> : null}
        {projects && projects.length === 0 ? <p className="teamHint">还没有已保存工程。</p> : null}
        {projects && projects.length > 0 ? <ul className="teamProjectList">
          {projects.map(project => <li key={project.id} className="teamProject">
            <div className="teamProjectRow">
              <div className="teamProjectInfo">
                <strong>{project.name}</strong>
                <span className="teamMeta">工程编号 {project.id} · 版本 {project.revision}</span>
              </div>
              <button type="button" className="teamButton" onClick={() => void shareProject(project)}
                disabled={sharingId !== null}>{sharingId === project.id ? '正在上传…' : '分享给同队'}</button>
            </div>
            {sharingId === project.id ? <div className="teamProgress" role="status">
              <progress max={shareProgress && shareProgress.total > 0 ? shareProgress.total : undefined}
                value={shareProgress && shareProgress.total > 0 ? shareProgress.done : undefined} />
              <span>{progressText()}</span>
            </div> : null}
          </li>)}
        </ul> : null}
        {shareError ? <p className="teamError" role="alert">{shareError}</p> : null}
        {shareNotice ? <p className="teamSuccess" role="status">{shareNotice}</p> : null}
      </div>
    </details>
    <div className="teamSharesBlock">
      <h3>团队分享</h3>
      {shares.length ? <ul className="teamShareList">
        {shares.map(share => <li key={share.id} className="teamShare">
          <div className="teamShareInfo">
            <strong>{share.name}</strong>
            <span className="teamMeta">{formatBytes(share.size)} · {formatDateTime(share.createdAt)}</span>
          </div>
          <button type="button" className="teamButton" onClick={() => void importShare(share)}
            disabled={importingId !== null}>{importingId === share.id ? '正在导入…' : '导入副本'}</button>
        </li>)}
      </ul> : <p className="teamHint">团队暂无分享。</p>}
      {importError ? <p className="teamError" role="alert">{importError}</p> : null}
      {importNotice ? <p className="teamSuccess" role="status">{importNotice}</p> : null}
    </div>
  </div>;
}

function AdminPanel({ onRefresh }: { onRefresh: () => Promise<void> }) {
  const uid = useId();
  const alive = useAlive();
  const seqRef = useRef(0);
  const busyRef = useRef(false);
  const [teams, setTeams] = useState<AdminTeam[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [openEditorId, setOpenEditorId] = useState<string | null>(null);
  const [expiryDraft, setExpiryDraft] = useState('');
  const [editorError, setEditorError] = useState('');
  const [confirmDisableId, setConfirmDisableId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  async function loadTeams(showLoading: boolean) {
    const seq = ++seqRef.current;
    if (showLoading) setLoading(true);
    setError('');
    try {
      const raw = await rpc<unknown>('team.admin.list', {});
      if (!alive.current || seq !== seqRef.current) return;
      setTeams(parseAdminTeams(raw));
    } catch (err) {
      if (alive.current && seq === seqRef.current) {
        setError(errorText(err, '读取团队列表失败，请重试'));
      }
    } finally {
      if (alive.current && seq === seqRef.current) setLoading(false);
    }
  }

  function openEditor(team: AdminTeam) {
    if (openEditorId === team.id) {
      setOpenEditorId(null);
      setEditorError('');
      return;
    }
    setConfirmDisableId(null);
    setActionError('');
    setNotice('');
    setEditorError('');
    setOpenEditorId(team.id);
    const base = team.active && team.paidUntil !== null ? team.paidUntil : Date.now();
    setExpiryDraft(toDateTimeLocal(base + 30 * DAY_MS));
  }

  async function saveExpiry(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!openEditorId || busyRef.current || !teams) return;
    const team = teams.find(item => item.id === openEditorId);
    if (!team) return;
    if (!expiryDraft) {
      setEditorError('请选择到期日期和时间');
      return;
    }
    const paidUntil = new Date(expiryDraft).getTime();
    if (!Number.isFinite(paidUntil)) {
      setEditorError('到期时间格式无效，请重新选择');
      return;
    }
    if (paidUntil <= Date.now()) {
      setEditorError('到期时间需晚于当前时间；如需关闭团队请使用“停用”按钮');
      return;
    }
    busyRef.current = true;
    setBusyId(team.id);
    setEditorError('');
    setActionError('');
    setNotice('');
    try {
      await rpc('team.admin.set', { teamId: team.id, paidUntil });
      if (!alive.current) return;
      setOpenEditorId(null);
      setNotice('已开通/续期团队「' + team.name + '」，到期时间 ' + formatDateTime(paidUntil) + '。');
      await loadTeams(false);
      await onRefresh();
    } catch (err) {
      if (alive.current) setEditorError(errorText(err, '设置到期时间失败，请重试'));
    } finally {
      busyRef.current = false;
      if (alive.current) setBusyId(null);
    }
  }

  function askDisable(team: AdminTeam) {
    setOpenEditorId(null);
    setEditorError('');
    setActionError('');
    setNotice('');
    setConfirmDisableId(team.id);
  }

  async function confirmDisable() {
    if (!confirmDisableId || busyRef.current || !teams) return;
    const team = teams.find(item => item.id === confirmDisableId);
    if (!team) {
      setConfirmDisableId(null);
      return;
    }
    busyRef.current = true;
    setBusyId(team.id);
    setActionError('');
    setNotice('');
    try {
      await rpc('team.admin.set', { teamId: team.id, paidUntil: null });
      if (!alive.current) return;
      setConfirmDisableId(null);
      setNotice('已停用团队「' + team.name + '」，团队功能立即关闭。');
      await loadTeams(false);
      await onRefresh();
    } catch (err) {
      if (alive.current) setActionError(errorText(err, '停用团队失败，请重试'));
    } finally {
      busyRef.current = false;
      if (alive.current) setBusyId(null);
    }
  }

  return <details className="teamCard teamDisclosure"
    onToggle={event => {
      if (event.currentTarget.open && !loading) void loadTeams(teams === null);
    }}>
    <summary>平台管理员 · 团队开通管理<span className="teamSummaryHint">仅管理员可见</span></summary>
    <div className="teamDetailsBody">
      <p className="teamHint">仅平台管理员可操作。请确认线下收款已到账后再为团队开通或续期；停用会将到期时间设为空，团队功能立即关闭。</p>
      <div className="teamActions">
        <button type="button" className="teamButton" onClick={() => void loadTeams(teams === null)}
          disabled={loading}>{loading ? '正在读取…' : '刷新团队列表'}</button>
      </div>
      {error ? <div className="teamNotice error" role="alert">
        <span>{error}</span>
        <button type="button" className="teamButton" onClick={() => void loadTeams(false)}>重试</button>
      </div> : null}
      {actionError ? <p className="teamError" role="alert">{actionError}</p> : null}
      {notice ? <p className="teamSuccess" role="status">{notice}</p> : null}
      {loading && teams === null ? <p className="teamHint" role="status">正在读取团队列表…</p> : null}
      {teams && teams.length === 0 ? <p className="teamHint">暂无团队。</p> : null}
      {teams && teams.length > 0 ? <ul className="teamAdminList">
        {teams.map((team, index) => {
          const editing = openEditorId === team.id;
          const confirming = confirmDisableId === team.id;
          const busy = busyId === team.id;
          const status = team.active ? '已开通' : team.paidUntil === null ? '未开通' : '已到期';
          const expiryId = uid + '-expiry-' + index;
          return <li key={team.id} className="teamAdminItem">
            <div className="teamAdminRow">
              <div className="teamAdminInfo">
                <strong>{team.name}</strong>
                <span className="teamMeta">编号 {team.id} · 到期：{team.paidUntil === null ? '未设置' : formatDateTime(team.paidUntil)}</span>
              </div>
              <span className={'teamBadge ' + (team.active ? 'ok' : 'warn')}>{status}</span>
              <div className="teamAdminActions">
                <button type="button" className="teamButton" onClick={() => openEditor(team)}
                  disabled={busy || confirmDisableId !== null}>
                  {editing ? '收起' : team.paidUntil === null ? '开通 / 设置到期' : '续期 / 修改到期'}
                </button>
                <button type="button" className="teamButton danger subtle" onClick={() => askDisable(team)}
                  disabled={busy || team.paidUntil === null || editing}>
                  {team.paidUntil === null ? '已停用' : '停用'}
                </button>
              </div>
            </div>
            {editing ? <form className="teamConfirm teamAdminEditor" method="post" noValidate
              aria-label={'设置 ' + team.name + ' 到期时间'} onSubmit={event => void saveExpiry(event)}>
              <p className="teamConfirmTarget">
                <span>目标团队：{team.name}</span>
                <span>编号：{team.id}</span>
              </p>
              <div className="teamField">
                <label htmlFor={expiryId}>到期时间（本地时间）</label>
                <input id={expiryId} type="datetime-local" value={expiryDraft}
                  onChange={event => setExpiryDraft(event.target.value)} />
                <small className="teamHint">设置具体到期时间后团队立即开通或续期；到期后团队功能自动失效。</small>
              </div>
              {editorError ? <p className="teamError" role="alert">{editorError}</p> : null}
              <div className="teamActions">
                <button type="submit" className="teamButton primary" disabled={busy}>
                  {busy ? '正在保存…' : '确认开通 / 续期'}
                </button>
                <button type="button" className="teamButton" disabled={busy}
                  onClick={() => { setOpenEditorId(null); setEditorError(''); }}>取消</button>
              </div>
            </form> : null}
            {confirming ? <div className="teamConfirm" role="group" aria-label={'确认停用 ' + team.name}>
              <p>确认停用团队「{team.name}」？目标编号：{team.id}。停用后到期时间设为空，团队成员立即失去邀请、分享与导入权限。</p>
              <div className="teamActions">
                <button type="button" className="teamButton danger" onClick={() => void confirmDisable()}
                  disabled={busy}>{busy ? '正在停用…' : '确认停用团队'}</button>
                <button type="button" className="teamButton" onClick={() => setConfirmDisableId(null)}
                  disabled={busy}>取消</button>
              </div>
            </div> : null}
          </li>;
        })}
      </ul> : null}
    </div>
  </details>;
}
