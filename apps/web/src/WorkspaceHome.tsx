import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatSeriesCode, ProjectSchema, seriesKindOf, summarizeProjectKinds, WorkspaceListSchema,
  type Project, type SeriesKind, type SeriesMeta, type WorkspaceContainer, type WorkspaceList,
} from '@vmaker/shared';
import type { View } from './editor';
import { rpc } from './rpc';
import { Icon } from './ui';
import { errorText, parseSummaries, type Summary } from './projectUtils';
import { ProjectImportDialog } from './ProjectImportDialog';
import { createImportedProject } from './projectImportFlow';
import './WorkspaceHome.css';

export type SpaceTab = 'mine' | 'demo';

export type DemoItem = {
  id: string;
  name: string;
  series: SeriesMeta;
  badge: string;
  summary: string;
  coverId: string;
  shotCount: number;
  durationSec: string;
};

type Props = {
  initialTab?: SpaceTab;
  activeProjectId?: string;
  onOpenProject: (project: Project, view?: View) => void;
  onOpenDemo: (demo: Project) => void;
  onCloneDemoToMine: (demo: Project) => Promise<void>;
  onOpenCreate: (opts?: { series?: SeriesMeta; creative?: boolean; preset?: 'mv' | 'product' }) => void;
  onNewProject: () => void;
  onOpenLibrary: (series?: string) => void;
  onOpenGuide: (role: 'creator' | 'developer') => void;
  onImportJson: (project: Project, focusShotId?: string) => Promise<boolean | void>;
  onToast: (message: string) => void;
};

export function WorkspaceHome({
  initialTab = 'mine',
  activeProjectId,
  onOpenProject,
  onOpenDemo,
  onCloneDemoToMine,
  onOpenCreate,
  onNewProject,
  onOpenLibrary,
  onOpenGuide,
  onImportJson,
  onToast,
}: Props) {
  const [tab, setTab] = useState<SpaceTab>(initialTab);
  const [projects, setProjects] = useState<Summary[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceList>({ revision: 0, items: [] });
  const [demos, setDemos] = useState<DemoItem[]>([]);
  const [demoLoading, setDemoLoading] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [groupFilters, setGroupFilters] = useState<Record<string, 'all' | SeriesKind>>({});
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmDeleteWsId, setConfirmDeleteWsId] = useState<string | null>(null);
  const [importing, setImporting] = useState<Project | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Record<SpaceTab, HTMLButtonElement | null>>({ mine: null, demo: null });

  const loadList = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [rawProjects, rawWs] = await Promise.all([
        rpc<unknown>('project.list.all', { detailed: true }),
        rpc<unknown>('workspace.list.all', {}).catch(() => ({ revision: 0, items: [] })),
      ]);
      setProjects(parseSummaries(rawProjects));
      setWorkspaces(WorkspaceListSchema.parse(rawWs));
    } catch (err) {
      setError('读取我的项目失败：' + errorText(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    if (tab !== 'demo' || demos.length > 0) return;
    const controller = new AbortController();
    setDemoLoading(true);
    rpc<DemoItem[]>('demo.list.all', {}, { signal: controller.signal })
      .then((items) => {
        if (!controller.signal.aborted && Array.isArray(items)) setDemos(items);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError('读取示例项目失败：' + errorText(err));
      })
      .finally(() => {
        if (!controller.signal.aborted) setDemoLoading(false);
      });
    return () => controller.abort();
  }, [tab, demos.length]);

  async function openDemoEpisode(id: string, cloneToMine: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const raw = await rpc<unknown>('demo.get.one', { id });
      const project = ProjectSchema.parse(raw);
      if (cloneToMine) await onCloneDemoToMine(project);
      else onOpenDemo(project);
    } catch (err) {
      const msg = (cloneToMine ? '复制示例失败：' : '打开示例失败：') + errorText(err);
      setError(msg);
      onToast(msg);
    } finally {
      setBusy(false);
    }
  }

  async function openSaved(id: string, view: View) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const raw = await rpc<unknown>('project.get.one', { id });
      const project = ProjectSchema.parse(raw);
      onOpenProject(project, view);
    } catch (err) {
      const msg = '打开项目失败：' + errorText(err);
      setError(msg);
      onToast(msg);
    } finally {
      setBusy(false);
    }
  }

  async function deleteSaved(item: Summary) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await rpc('project.delete.one', { id: item.id });
      setConfirmDeleteId(null);
      onToast(`已从「我的项目」删除「${item.name}」`);
      await loadList();
    } catch (err) {
      const msg = '删除项目失败：' + errorText(err);
      setError(msg);
      onToast(msg);
    } finally {
      setBusy(false);
    }
  }

  async function deleteWorkspace(ws: WorkspaceContainer) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const next = WorkspaceListSchema.parse(await rpc<unknown>('workspace.delete.one', {
        revision: workspaces.revision,
        id: ws.id,
      }));
      setWorkspaces(next);
      setConfirmDeleteWsId(null);
      onToast(`已删除空项目「${ws.name}」`);
    } catch (err) {
      const msg = '删除项目失败：' + errorText(err);
      setError(msg);
      onToast(msg);
    } finally {
      setBusy(false);
    }
  }

  async function handleJsonFile(file: File) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const text = await file.text();
      const imported = createImportedProject(text, crypto.randomUUID());
      setImporting(imported);
    } catch (err) {
      const msg = '导入工程失败：' + errorText(err);
      setError(msg);
      onToast(msg);
    } finally {
      setBusy(false);
    }
  }

  const grouped = useMemo(() => {
    const q = query.trim().toLowerCase();
    const wsByName = new Map<string, WorkspaceContainer>();
    for (const ws of workspaces.items) wsByName.set(ws.name, ws);

    const seriesMap = new Map<string, Summary[]>();
    for (const ws of workspaces.items) {
      if (!q || `${ws.name} ${ws.description ?? ''}`.toLowerCase().includes(q)) {
        seriesMap.set(ws.name, []);
      }
    }
    const standalone: Summary[] = [];
    for (const item of projects) {
      const matches = !q || (() => {
        const s = item.series ? `${item.series.name} ${formatSeriesCode(item.series)} s${item.series.season}e${item.series.episode} 第${item.series.season}季 第${item.series.episode}集` : '';
        return `${item.name} ${s}`.toLowerCase().includes(q);
      })();
      if (!matches) continue;
      if (item.series) {
        const list = seriesMap.get(item.series.name) ?? [];
        list.push(item);
        seriesMap.set(item.series.name, list);
      } else {
        standalone.push(item);
      }
    }
    const KIND_ORDER: Record<SeriesKind, number> = { product: 0, mv: 1, drama: 2 };
    const seriesGroups = [...seriesMap.entries()].map(([projectName, items]) => {
      const sorted = [...items].sort((a, b) => {
        const ka = KIND_ORDER[seriesKindOf(a.series)];
        const kb = KIND_ORDER[seriesKindOf(b.series)];
        if (ka !== kb) return ka - kb;
        const sa = a.series?.season ?? 1;
        const sb = b.series?.season ?? 1;
        if (sa !== sb) return sa - sb;
        return (a.series?.episode ?? 0) - (b.series?.episode ?? 0);
      });
      const summary = sorted.length > 0
        ? summarizeProjectKinds(sorted)
        : { total: 0, product: 0, mv: 0, drama: 0, kinds: [] as SeriesKind[], text: '0 条视频' };
      const primaryKind: SeriesKind = summary.product > 0 ? 'product' : summary.mv > 0 ? 'mv' : sorted.length > 0 ? 'drama' : 'product';
      const sameKindItems = sorted.filter((x) => seriesKindOf(x.series) === primaryKind);
      const lastItem = sameKindItems[sameKindItems.length - 1] ?? sorted[sorted.length - 1];
      const next: SeriesMeta = {
        name: projectName,
        kind: primaryKind,
        season: lastItem?.series?.season ?? 1,
        episode: Math.min(999, (lastItem?.series?.episode ?? 0) + 1),
      };
      return { name: projectName, workspace: wsByName.get(projectName), items: sorted, summary, next };
    });
    return { seriesGroups, standalone, total: seriesGroups.length + standalone.length };
  }, [projects, workspaces.items, query]);

  const totalProjectContainers = useMemo(() => {
    const names = new Set<string>(workspaces.items.map((w) => w.name));
    let stand = 0;
    for (const p of projects) {
      if (p.series?.name) names.add(p.series.name);
      else stand += 1;
    }
    return names.size + stand;
  }, [projects, workspaces.items]);

  const emptyHome = !loading && totalProjectContainers === 0;

  const tabs: { id: SpaceTab; label: string; count?: number }[] = [
    { id: 'mine', label: '我的项目', count: totalProjectContainers },
    { id: 'demo', label: '示例项目', count: demos.length || 3 },
  ];

  function onTabKeyDown(ev: React.KeyboardEvent<HTMLDivElement>) {
    const order: SpaceTab[] = ['mine', 'demo'];
    const idx = order.indexOf(tab);
    let next: SpaceTab | undefined;
    if (ev.key === 'ArrowRight') next = order[(idx + 1) % order.length];
    else if (ev.key === 'ArrowLeft') next = order[(idx - 1 + order.length) % order.length];
    else if (ev.key === 'Home') next = order[0];
    else if (ev.key === 'End') next = order[order.length - 1];
    if (!next) return;
    ev.preventDefault();
    setTab(next);
    tabRefs.current[next]?.focus();
  }

  const renderEpisodeCard = (item: Summary) => {
    const epCode = formatSeriesCode(item.series);
    const kind = seriesKindOf(item.series);
    const hasEpInName = epCode ? item.name.toUpperCase().includes(epCode.toUpperCase()) : false;
    return (
      <article key={item.id} className={'wsCard' + (item.id === activeProjectId ? ' active' : '')}>
        <div className="wsCardHead">
          <div className="wsCardTitle">
            {epCode && !hasEpInName && <span className={'wsEpBadge ' + kind}>{epCode}</span>}
            <h3>{item.name}</h3>
          </div>
          <span className="wsCardMeta">
            {typeof item.shotCount === 'number'
              ? `${item.shotCount} 镜 · 配音 ${item.voicedCount ?? 0}/${item.shotCount}`
              : `版本 ${item.revision}`}
          </span>
        </div>
        <div className="wsCardActions">
          <button type="button" className="primary" disabled={busy} onClick={() => void openSaved(item.id, 'cut')}>
            打开编辑
          </button>
          <button type="button" className="minor" disabled={busy} onClick={() => void openSaved(item.id, 'script')}>
            分镜稿
          </button>
          <details className="wsCardMore">
            <summary aria-label={`管理「${item.name}」`}>管理</summary>
            <div className="wsCardMenu">
              {confirmDeleteId === item.id ? (
                <div className="wsCardDeleteConfirm" role="group" aria-label={`确认删除「${item.name}」`}>
                  <p>确认删除「{item.name}」？删除后无法恢复，原素材文件会保留。</p>
                  <div className="wsCardDeleteBtns">
                    <button type="button" className="wsDanger" disabled={busy} onClick={() => void deleteSaved(item)}>
                      确认删除
                    </button>
                    <button
                      type="button"
                      className="minor"
                      disabled={busy}
                      onClick={(ev) => {
                        setConfirmDeleteId(null);
                        ev.currentTarget.closest('details')?.removeAttribute('open');
                      }}
                    >
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className="wsDelBtn" disabled={busy} onClick={() => setConfirmDeleteId(item.id)}>
                  删除
                </button>
              )}
            </div>
          </details>
        </div>
      </article>
    );
  };

  return (
    <section className="view wsHome" id="workspaceHome" aria-label="项目空间">
      {/* 紧凑单行工作台指挥条：首屏直接把项目放到用户眼前，同时 1 键直达双核心方向与双视角导引 */}
      <header className="wsCommandBar">
        <div className="wsCommandLeft">
          <div className="wsBrandLine">
            <h1>项目空间</h1>
            <span className="wsPill">单项目多形态 · 广告 / MV / 短剧通用资产池</span>
          </div>
          <p>一个项目可同时生产多条产品广告、多首 MV 与多集短剧，全项目共享 3D 模型、角色与场景资产。</p>
        </div>
        {!emptyHome && (
          <div className="wsCommandActions">
            <button type="button" className="primary" onClick={onNewProject}>
              <Icon name="plus" />新建项目
            </button>
            <button type="button" className="minor" onClick={() => onOpenCreate({ preset: 'product' })}>
              <Icon name="spark" />新增产品广告
            </button>
            <button type="button" className="minor" onClick={() => onOpenCreate({ preset: 'mv' })}>
              新增音乐 MV
            </button>
            <button type="button" className="minor" onClick={() => onOpenGuide('creator')}>
              新手导引
            </button>
            <button type="button" className="minor" onClick={() => onOpenGuide('developer')}>
              开发者速览
            </button>
          </div>
        )}
      </header>

      <div className="wsTabsBar">
        <div className="wsTabs" role="tablist" aria-label="项目空间分类" onKeyDown={onTabKeyDown}>
          {tabs.map((item) => (
            <button
              key={item.id}
              ref={(el) => { tabRefs.current[item.id] = el; }}
              type="button"
              role="tab"
              id={`ws-tab-${item.id}`}
              aria-selected={tab === item.id}
              aria-controls={`ws-panel-${item.id}`}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => { setTab(item.id); setConfirmDeleteId(null); }}
            >
              <span>{item.label}</span>
              {item.count !== undefined && <span className="wsTabCount">{item.count}</span>}
            </button>
          ))}
        </div>
        {tab === 'mine' && (
          <div className="wsInlineSearch">
            {projects.length > 0 && (
              <input
                type="search"
                className="wsSearch"
                value={query}
                placeholder="搜索项目或分集…"
                aria-label="搜索我的项目"
                onChange={(ev) => setQuery(ev.target.value)}
              />
            )}
            <button type="button" className="minor" disabled={busy} onClick={() => fileRef.current?.click()}>
              导入 JSON
            </button>
            {projects.length > 0 && (
              <button type="button" className="minor" disabled={loading || busy} onClick={() => void loadList()}>
                刷新
              </button>
            )}
          </div>
        )}
      </div>

      {error && <p className="wsError" role="alert">{error}</p>}

      {/* 1. 我的项目空间 */}
      <div role="tabpanel" id="ws-panel-mine" aria-labelledby="ws-tab-mine" hidden={tab !== 'mine'} className="wsPanel">
        {loading ? (
          <p className="wsNote">正在读取我的项目…</p>
        ) : totalProjectContainers === 0 ? (
          <div className="wsEmpty">
            <div className="wsEmptyHead">
              <h2>开始你的第一个项目</h2>
              <p>先新建一个空项目准备素材，或看看示例直接体验成片流程。也可以导入已有工程 JSON。</p>
            </div>
            <div className="wsEmptyPrimary">
              <button type="button" className="primary" onClick={onNewProject}>
                <Icon name="plus" />新建项目
              </button>
              <button type="button" className="minor" onClick={() => setTab('demo')}>看示例</button>
            </div>
            <div className="wsNewGrid">
              <article className="wsNewCard">
                <span className="wsTrackBadge">音乐 MV</span>
                <h3>新建音乐 MV</h3>
                <p>一个舞台配合主唱角色，选好歌曲与歌词即可开始制作。</p>
                <button type="button" className="minor" onClick={() => onOpenCreate({ preset: 'mv' })}>
                  <Icon name="plus" />新建音乐 MV
                </button>
              </article>
              <article className="wsNewCard">
                <span className="wsTrackBadge warm">产品广告</span>
                <h3>新建产品广告</h3>
                <p>围绕产品 3D 模型与场景，制作棚拍特写广告。</p>
                <button type="button" className="minor" onClick={() => onOpenCreate({ preset: 'product' })}>
                  <Icon name="spark" />新建产品广告
                </button>
              </article>
            </div>
            <p className="wsEmptyLinks">
              需要帮助？
              <button type="button" className="wsLinkBtn" onClick={() => onOpenGuide('creator')}>新手导引</button>
              <span aria-hidden="true">·</span>
              <button type="button" className="wsLinkBtn" onClick={() => onOpenGuide('developer')}>开发者速览</button>
            </p>
          </div>
        ) : grouped.total === 0 ? (
          <p className="wsNote">没有匹配「{query}」的项目。</p>
        ) : (
          <div className="wsGroups">
            {grouped.seriesGroups.map((group) => {
              const activeFilter = groupFilters[group.name] ?? 'all';
              const shownItems = activeFilter === 'all'
                ? group.items
                : group.items.filter((x) => seriesKindOf(x.series) === activeFilter);
              return (
              <details key={group.name} className="wsSeriesBox" open>
                <summary className="wsSeriesHead">
                  <span className="wsSeriesKindBadge project">项目</span>
                  <span className="wsSeriesName">{group.name}</span>
                  <span className="wsSeriesMeta">{group.summary.text}</span>
                  <button
                    type="button"
                    className="minor wsPoolBtn"
                    title={`打开「${group.name}」的通用资产池，并支持手动克隆到其他项目或导出资产包`}
                    onClick={(ev) => { ev.preventDefault(); onOpenLibrary(group.name); }}
                  >
                    项目资产池
                  </button>
                  <button
                    type="button"
                    className="minor wsNextBtn"
                    title={`在项目「${group.name}」中新增一条广告、MV 或短剧分集`}
                    onClick={(ev) => { ev.preventDefault(); onOpenCreate({ series: group.next }); }}
                  >
                    + 新增视频
                  </button>
                  {group.items.length === 0 && group.workspace && (
                    confirmDeleteWsId === group.workspace.id ? (
                      <>
                        <button type="button" className="wsDanger" disabled={busy}
                          onClick={(ev) => { ev.preventDefault(); void deleteWorkspace(group.workspace!); }}>
                          确认删除
                        </button>
                        <button type="button" className="minor" disabled={busy}
                          onClick={(ev) => { ev.preventDefault(); setConfirmDeleteWsId(null); }}>
                          取消
                        </button>
                      </>
                    ) : (
                      <button type="button" className="wsDelBtn" disabled={busy}
                        onClick={(ev) => { ev.preventDefault(); setConfirmDeleteWsId(group.workspace!.id); }}>
                        删除
                      </button>
                    )
                  )}
                </summary>
                {group.workspace?.description && (
                  <p className="wsProjectDesc">{group.workspace.description}</p>
                )}
                {group.summary.kinds.length > 1 && (
                  <div className="wsKindFilterRow" role="group" aria-label={`按品类筛选「${group.name}」内视频`}>
                    <button type="button" aria-pressed={activeFilter === 'all'}
                      onClick={() => setGroupFilters((prev) => ({ ...prev, [group.name]: 'all' }))}>
                      全部 {group.summary.total}
                    </button>
                    {group.summary.product > 0 && (
                      <button type="button" aria-pressed={activeFilter === 'product'}
                        onClick={() => setGroupFilters((prev) => ({ ...prev, [group.name]: 'product' }))}>
                        产品广告 {group.summary.product}
                      </button>
                    )}
                    {group.summary.mv > 0 && (
                      <button type="button" aria-pressed={activeFilter === 'mv'}
                        onClick={() => setGroupFilters((prev) => ({ ...prev, [group.name]: 'mv' }))}>
                        音乐 MV {group.summary.mv}
                      </button>
                    )}
                    {group.summary.drama > 0 && (
                      <button type="button" aria-pressed={activeFilter === 'drama'}
                        onClick={() => setGroupFilters((prev) => ({ ...prev, [group.name]: 'drama' }))}>
                        短剧 {group.summary.drama}
                      </button>
                    )}
                  </div>
                )}
                <div className="wsSeasonList">
                  {shownItems.length > 0 ? (
                    <div className="wsCardGrid">{shownItems.map(renderEpisodeCard)}</div>
                  ) : (
                    <div className="wsEmptyProject">
                      <span>项目已建好，当前 0 条视频。可以先去准备 3D 模型 / 角色 / 场景，或随时新增视频：</span>
                      <div className="wsEmptyProjectBtns">
                        <button type="button" className="minor" onClick={() => onOpenLibrary(group.name)}>
                          打开项目资产池
                        </button>
                        <button type="button" className="minor"
                          onClick={() => onOpenCreate({ series: { name: group.name, kind: 'product', season: 1, episode: 1 } })}>
                          + 产品广告
                        </button>
                        <button type="button" className="minor"
                          onClick={() => onOpenCreate({ series: { name: group.name, kind: 'mv', season: 1, episode: 1 } })}>
                          + 音乐 MV
                        </button>
                        <button type="button" className="minor"
                          onClick={() => onOpenCreate({ series: { name: group.name, kind: 'drama', season: 1, episode: 1 } })}>
                          + 剧集 / 短片
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </details>
              );
            })}

            {grouped.standalone.length > 0 && (
              <div className="wsStandalone">
                {grouped.seriesGroups.length > 0 && <h2>未归类视频（{grouped.standalone.length}）</h2>}
                <div className="wsCardGrid">{grouped.standalone.map(renderEpisodeCard)}</div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* 2. 示例项目空间 */}
      <div role="tabpanel" id="ws-panel-demo" aria-labelledby="ws-tab-demo" hidden={tab !== 'demo'} className="wsPanel">
        <p className="wsSpaceNotice">
          示例空间内置三套即开即播样片（<strong>3D 动画</strong> / <strong>H3 视频直出</strong> / <strong>图片运镜</strong>），与「我的项目」严格隔离。
        </p>
        {demoLoading ? (
          <p className="wsNote">正在加载示例项目…</p>
        ) : (
          <div className="wsDemoGrid">
            {demos.map((item) => (
              <article key={item.id} className="wsCard wsDemoCard">
                <div className="wsDemoCover">
                  <img src={`/media/${item.coverId}.jpg`} alt={item.name + '预览'} loading="lazy" />
                  <span className="wsDemoModeTag">{item.badge}</span>
                </div>
                <div className="wsCardHead">
                  <div className="wsCardTitle">
                    <span className="wsEpBadge">
                      S{String(item.series.season).padStart(2, '0')}E{String(item.series.episode).padStart(2, '0')}
                    </span>
                    <h3>{item.name}</h3>
                  </div>
                  <span className="wsCardMeta">{item.shotCount} 镜 · {item.durationSec} 秒 · 内置成片可立即播放</span>
                </div>
                <p className="wsDemoDesc">{item.summary}</p>
                <div className="wsCardActions">
                  <button type="button" className="minor" disabled={busy} onClick={() => void openDemoEpisode(item.id, false)}>
                    进入体验
                  </button>
                  <button type="button" className="primary" disabled={busy} onClick={() => void openDemoEpisode(item.id, true)}>
                    复制到我的项目
                  </button>
                </div>
              </article>
            ))}
          </div>
        )}
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="application/json,.json"
        hidden
        onChange={(ev) => {
          const file = ev.currentTarget.files?.[0];
          ev.currentTarget.value = '';
          if (file) void handleJsonFile(file);
        }}
      />
      {importing && (
        <ProjectImportDialog
          initialProject={importing}
          onConfirm={async (project, focusShotId) => {
            const result = await onImportJson(project, focusShotId);
            if (result === false) return false;
            setImporting(null);
            return true;
          }}
          onClose={() => setImporting(null)}
        />
      )}
    </section>
  );
}
