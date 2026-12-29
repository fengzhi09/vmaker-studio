import { useEffect, useId, useRef, useState } from 'react';
import { errorText } from './projectUtils';
import { rpc } from './rpc';
import {
  PaidAssetAdmin, formatPrice, formatSize, kindLabels, type PaidItem,
} from './PaidAssetAdmin';
import { ProviderSettingsDialog } from './ProviderSettings';
import './PaidAssets.css';

export { formatPrice, formatSize };
export type { PaidItem };

export type PaidUser = { email: string; phone: string; hasPassword: boolean; isAdmin: boolean };
type RawPaidItem = Omit<PaidItem, 'listed'> & { listed?: boolean };
type TeamState = { user: PaidUser | null };

function PaidAdminGrant({ item, onChanged }: { item: PaidItem; onChanged: () => void }) {
  const uid = useId();
  const [email, setEmail] = useState('');
  const [confirm, setConfirm] = useState<{ email: string; enabled: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string }>();
  const busyRef = useRef(false);
  const unlisted = item.listed === false;

  const propose = (enabled: boolean) => {
    const value = email.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) {
      setMessage({ kind: 'error', text: '请输入有效的买家邮箱。' });
      setConfirm(null);
      return;
    }
    if (enabled && unlisted) {
      setMessage({ kind: 'error', text: '素材已下架，不能新开通授权。' });
      setConfirm(null);
      return;
    }
    setMessage(undefined);
    setConfirm({ email: value, enabled });
  };

  const submit = async () => {
    if (!confirm || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await rpc('team.admin.grant', { email: confirm.email, itemId: item.id, enabled: confirm.enabled });
      setMessage({
        kind: 'ok',
        text: '已为 ' + confirm.email + ' ' + (confirm.enabled ? '开通' : '撤销') + '「' + item.name + '」（编号 ' + item.id + '）。',
      });
      setConfirm(null);
      setEmail('');
      onChanged();
    } catch (err) {
      setMessage({ kind: 'error', text: errorText(err) });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return <form className="paidAdmin" onSubmit={event => event.preventDefault()}>
    <p className="paidAdminTarget">管理员当前目标：<strong>{item.name}</strong>（编号 {item.id}）</p>
    {unlisted && <p className="paidAdminUnlisted" role="note">素材已下架：不能新开通授权，已有授权仍可撤销；已购用户保留并可继续下载。</p>}
    <label htmlFor={uid}>买家邮箱</label>
    <input id={uid} name="buyerEmail" type="email" value={email} autoComplete="off"
      placeholder="buyer@example.com" disabled={busy}
      onChange={event => { setEmail(event.target.value); setMessage(undefined); setConfirm(null); }} />
    <div className="paidAdminActions">
      <button type="button" disabled={busy || !email.trim() || unlisted} onClick={() => propose(true)}>开通授权</button>
      <button type="button" disabled={busy || !email.trim()} onClick={() => propose(false)}>撤销授权</button>
    </div>
    {confirm && <div className="paidConfirm" role="group" aria-label="确认授权操作">
      <p>{confirm.enabled
        ? '确认将「' + item.name + '」（编号 ' + item.id + '）开通给 ' + confirm.email + '？'
        : '确认从 ' + confirm.email + ' 撤销「' + item.name + '」（编号 ' + item.id + '）的授权？'}</p>
      <div className="paidAdminActions">
        <button type="button" className={confirm.enabled ? 'primary' : 'assetDanger'} disabled={busy} onClick={submit}>
          {busy ? '处理中…' : confirm.enabled ? '确认开通' : '确认撤销'}
        </button>
        <button type="button" disabled={busy} onClick={() => setConfirm(null)}>取消</button>
      </div>
    </div>}
    {message && <p role={message.kind === 'error' ? 'alert' : 'status'}>{message.text}</p>}
  </form>;
}

export function PaidAssets() {
  const [refresh, reload] = useState(0);
  const [view, setView] = useState<'paid' | 'admin'>('paid');
  const [state, setState] = useState<TeamState>();
  const [stateError, setStateError] = useState('');
  const [items, setItems] = useState<PaidItem[]>();
  const [catalogError, setCatalogError] = useState('');
  const [loading, setLoading] = useState(false);
  const [teamLoginOpen, setTeamLoginOpen] = useState(false);
  const [filter, setFilter] = useState<'all' | 'model' | 'scene'>('all');
  const [search, setSearch] = useState('');
  const [selectedTag, setSelectedTag] = useState('');
  const [credits, setCredits] = useState<number>();
  const [redeeming, setRedeeming] = useState<Set<string>>(new Set());
  const [downloading, setDownloading] = useState<Set<string>>(new Set());
  const [results, setResults] = useState<Record<string, { kind: 'ok' | 'error'; text: string }>>({});
  const downloadingRef = useRef(new Set<string>());
  const redeemingRef = useRef(new Set<string>());

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setStateError('');
    setCatalogError('');
    const stateRequest = rpc<TeamState>('team.state', {}, { signal: controller.signal })
      .then(raw => {
        if (controller.signal.aborted) return;
        const nextUser = raw && typeof raw === 'object' && raw.user ? raw.user : null;
        setState({ user: nextUser });
        if (!nextUser) {
          setCredits(undefined);
          return;
        }
        rpc<{ credits?: unknown }>('team.credits', {}, { signal: controller.signal })
          .then(res => {
            if (!controller.signal.aborted && typeof res?.credits === 'number') setCredits(res.credits);
          })
          .catch(() => { /* 旧版或模拟服务可能未提供积分查询，静默忽略 */ });
      })
      .catch(err => {
        if (controller.signal.aborted) return;
        setState(previous => previous ?? { user: null });
        setStateError(errorText(err));
      });
    const catalogRequest = rpc<{ items: RawPaidItem[] }>('team.catalog', {}, { signal: controller.signal })
      .then(raw => {
        if (controller.signal.aborted) return;
        const list = Array.isArray(raw?.items) ? raw.items : [];
        setItems(list.map(item => ({ ...item, listed: item.listed !== false })));
      })
      .catch(err => {
        if (controller.signal.aborted) return;
        setCatalogError(errorText(err));
      });
    Promise.all([stateRequest, catalogRequest]).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [refresh]);

  const user = state?.user ?? null;
  const isAdmin = user?.isAdmin === true;
  const adminView = view === 'admin' && isAdmin;
  const allTags = Array.from(new Set((items ?? []).flatMap(item => item.tags ?? []))).slice(0, 16);
  const query = search.trim().toLocaleLowerCase();
  const visible = items?.filter(item => {
    if (filter !== 'all' && item.kind !== filter) return false;
    if (selectedTag && !(item.tags ?? []).includes(selectedTag)) return false;
    if (!query) return true;
    return item.name.toLocaleLowerCase().includes(query)
      || (item.sceneName ?? '').toLocaleLowerCase().includes(query)
      || (item.tags ?? []).some(tag => tag.toLocaleLowerCase().includes(query))
      || item.description.toLocaleLowerCase().includes(query);
  });
  const refreshNow = () => reload(value => value + 1);

  const redeem = async (item: PaidItem) => {
    if (redeemingRef.current.has(item.id)) return;
    redeemingRef.current.add(item.id);
    setRedeeming(new Set(redeemingRef.current));
    setResults(previous => {
      const next = { ...previous };
      delete next[item.id];
      return next;
    });
    try {
      const reply = await rpc<{ ok: true; credits: number; alreadyOwned?: boolean }>('team.catalog.redeem', { itemId: item.id });
      if (typeof reply?.credits === 'number') setCredits(reply.credits);
      setItems(previous => previous?.map(entry => entry.id === item.id ? { ...entry, owned: true } : entry));
      setResults(previous => ({
        ...previous,
        [item.id]: {
          kind: 'ok',
          text: item.creditsCost === 0
            ? '已免费领取，现在可直接下载到 3D 模型库。'
            : `已消耗 ${item.creditsCost} 积分兑换成功，剩余 ${reply.credits} 积分。`,
        },
      }));
      refreshNow();
    } catch (err) {
      setResults(previous => ({ ...previous, [item.id]: { kind: 'error', text: errorText(err) } }));
    } finally {
      redeemingRef.current.delete(item.id);
      setRedeeming(new Set(redeemingRef.current));
    }
  };

  const download = async (item: PaidItem) => {
    if (downloadingRef.current.has(item.id)) return;
    downloadingRef.current.add(item.id);
    setDownloading(new Set(downloadingRef.current));
    setResults(previous => {
      const next = { ...previous };
      delete next[item.id];
      return next;
    });
    try {
      const saved = await rpc<{ id: string; name: string }>('team.download', { itemId: item.id });
      setResults(previous => ({
        ...previous,
        [item.id]: { kind: 'ok', text: '已导入本机 3D 模型库：' + (saved?.name || item.name) },
      }));
    } catch (err) {
      setResults(previous => ({ ...previous, [item.id]: { kind: 'error', text: errorText(err) } }));
    } finally {
      downloadingRef.current.delete(item.id);
      setDownloading(new Set(downloadingRef.current));
    }
  };

  if (adminView) {
    return <div className="paidAssets">
      <PaidAssetAdmin items={items} catalogError={catalogError} refreshing={loading}
        onRefresh={refreshNow}
        onBack={() => { setView('paid'); setResults({}); refreshNow(); }} />
    </div>;
  }

  const signedOut = state !== undefined && !user;
  return <div className="paidAssets">
    {isAdmin && <section className="paidAdminEntry" aria-label="管理员上架管理">
      <div>
        <strong>管理员</strong>
        <p>直接在站内上架 GLB 模型与场景，管理在售状态和素材资料。</p>
      </div>
      <button type="button" className="primary" onClick={() => {
        setResults({});
        setView('admin');
        refreshNow();
      }}>上架管理</button>
    </section>}
    <div className="paidToolbar">
      <p role="status">{loading ? '正在刷新付费素材…' : '支持创作者一键分享与积分兑换，或线下收款后由管理员开通；已开通可重复下载到本机 3D 模型库。'}</p>
      <div className="paidToolbarRight">
        {credits !== undefined && <span className="paidCreditsPill">我的积分 · <strong>{credits}</strong></span>}
        <button type="button" disabled={loading} onClick={() => { setResults({}); refreshNow(); }}>
          {loading ? '刷新中…' : '刷新'}
        </button>
      </div>
    </div>
    {stateError && <p role="alert">登录状态读取失败：{stateError}</p>}
    {signedOut && <section className="paidLoginGate" aria-labelledby="paidLoginTitle">
      <h2 id="paidLoginTitle">我的已购资产</h2>
      <p role="status"><strong>尚未登录</strong></p>
      <p>登录后核对模型与场景权限与已购状态；未登录前不显示已购列表。</p>
      <button type="button" className="primary" onClick={() => setTeamLoginOpen(true)}>进入团队登录</button>
      <small>下方公开市集的价格与编号仍可浏览；兑换与下载需要先验证团队身份。</small>
    </section>}
    {catalogError && <p role="alert">付费素材目录读取失败：{catalogError}</p>}
    <div className="paidFiltersRow">
      <div className="paidFilters" role="group" aria-label="付费素材分类">
        {([['all', '全部'], ['model', '3D 模型'], ['scene', '3D 场景']] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}
      </div>
      {!!items?.length && <input type="search" className="paidSearchInput" aria-label="按名称、场景或标签搜索"
        placeholder="按名称、场景或标签筛选…" value={search} onChange={ev => setSearch(ev.target.value)} />}
    </div>
    {!!allTags.length && <div className="paidTagFilterBar" role="group" aria-label="标签筛选">
      <button type="button" aria-pressed={!selectedTag} onClick={() => setSelectedTag('')}>全部标签</button>
      {allTags.map(tag => (
        <button key={tag} type="button" aria-pressed={selectedTag === tag}
          onClick={() => setSelectedTag(prev => prev === tag ? '' : tag)}>#{tag}</button>
      ))}
    </div>}
    {!items && !catalogError && <p role="status">正在读取付费素材目录…</p>}
    {items?.length === 0 && <div className="paidEmpty">
      <p role="status">暂无资源</p>
      <p>{signedOut
        ? '公开市集暂无可售的 3D 模型或 3D 场景；已购资产需要登录后核对。'
        : '平台管理员尚未配置可售的 3D 模型或 3D 场景。'}</p>
    </div>}
    {!!items?.length && !visible?.length && <p role="status">没有符合条件的付费素材。</p>}
    {!!visible?.length && <div className="paidGrid">
      {visible.map(item => {
        const busy = downloading.has(item.id) || downloadingRef.current.has(item.id);
        const redeemBusy = redeeming.has(item.id) || redeemingRef.current.has(item.id);
        const result = results[item.id];
        const unlisted = item.listed === false;
        const isCreditItem = typeof item.creditsCost === 'number';
        const articleClass = [item.owned ? 'paidOwned' : '', unlisted ? 'paidOffline' : ''].filter(Boolean).join(' ');
        return <article key={item.id} className={articleClass}>
          <header>
            <span className="paidKind">{kindLabels[item.kind] ?? item.kind}</span>
            <span className="paidBadges">
              {typeof item.m4Score === 'number' && <span className="paidBadge paidBadgeM4">★ M4 {item.m4Score.toFixed(1)}</span>}
              <span className={item.owned ? 'paidBadge paidBadgeOwned' : 'paidBadge'}>{item.owned ? '已开通' : '未购'}</span>
              {unlisted && <span className="paidBadge paidBadgeUnlisted">已下架</span>}
            </span>
          </header>
          <h3>{item.name}</h3>
          {(item.sceneName || (item.tags && item.tags.length > 0)) && <div className="paidCardTags">
            {item.sceneName && <span className="paidScenePill">场景 · {item.sceneName}</span>}
            {(item.tags ?? []).map(tag => (
              <button key={tag} type="button" className="paidTagChip"
                onClick={() => setSelectedTag(prev => prev === tag ? '' : tag)}>#{tag}</button>
            ))}
          </div>}
          {isCreditItem ? (
            <p className="paidPrice" aria-label={item.creditsCost === 0 ? '免费共享' : item.creditsCost + ' 积分'}>
              {item.creditsCost === 0 ? '免费共享' : `${item.creditsCost} 积分`}
            </p>
          ) : (
            <p className="paidPrice" aria-label={'价格 ' + formatPrice(item.priceCents) + '（' + item.priceCents + ' 分）'}>
              {formatPrice(item.priceCents)}
            </p>
          )}
          <p className="paidMeta">大小 {formatSize(item.size)} · 编号 {item.id}</p>
          <p className="paidDesc">{item.description}</p>
          {item.owned ? <>
            {unlisted && <p className="paidUnlistedNote">素材已下架 · 已购用户保留授权，仍可继续下载。</p>}
            <button type="button" className="primary paidDownload" disabled={busy} aria-busy={busy}
              onClick={() => download(item)}>
              {busy ? '下载中…' : '下载到 3D 模型库'}
            </button>
            {result && <p role={result.kind === 'error' ? 'alert' : 'status'}>{result.text}</p>}
          </> : isCreditItem && !unlisted && user ? <>
            <button type="button" className="primary paidDownload" disabled={redeemBusy} aria-busy={redeemBusy}
              onClick={() => redeem(item)}>
              {redeemBusy ? '兑换中…' : item.creditsCost === 0 ? '免费领取' : `${item.creditsCost} 积分兑换`}
            </button>
            {result && <p role={result.kind === 'error' ? 'alert' : 'status'}>{result.text}</p>}
          </> : <p className="paidUnpaid">{unlisted
            ? '未购买 · 素材已下架，不能新开通授权。'
            : isCreditItem
              ? '登录后可使用积分一键兑换并下载。'
              : '未购买 · 线下收款后由平台管理员按买家邮箱和素材编号单件开通。'}</p>}
          {isAdmin && <PaidAdminGrant item={item} onChanged={refreshNow} />}
        </article>;
      })}
    </div>}
    {teamLoginOpen && <ProviderSettingsDialog initialTab="team" close={() => {
      setTeamLoginOpen(false);
      refreshNow();
    }} />}
  </div>;
}
