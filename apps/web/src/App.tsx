import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ProjectSchema, layout, locate, nextCopyName, type AutoWorkflowOptions, type Project, type SeriesMeta } from '@vmaker/shared';
import { useEditor, type View } from './editor';
import { rpc } from './rpc';
import { Icon } from './ui';
import { ScriptView, BoardView } from './ScriptView';
import { Cut } from './Cut';
import type { InspectorDraft } from './Inspector';
import { ExportDialog } from './ExportDialog';
import { AssetLibrary } from './AssetLibrary';
import { UsageDashboard } from './UsageDashboard';
import { UsageDialog } from './UsageDialog';
import { ProviderSettingsDialog, type SettingsTab } from './ProviderSettings';
import { WorkspaceLock, type WorkspaceLockHandle } from './WorkspaceLock';
import { readLockSnapshot } from './workspaceLock';
import { MediaDialog } from './MediaDialog';
import { AutoDialog } from './AutoDialog';
import { hasPendingChoice } from './generation';
import {
  ACTIVE_KEY,
  ConfirmDialog,
  CreateDialog,
  NewProjectDialog,
  ProjectDialog,
  errorText,
} from './ProjectDialogs';
import { WorkspaceHome, type SpaceTab } from './WorkspaceHome';
import { ProjectImportDialog } from './ProjectImportDialog';
import { OnboardingDialog } from './OnboardingDialog';
import { parseSummaries, rememberNote, writeActive } from './projectUtils';
import './App.css';

type CreateResult = { done: boolean; error?: string };
type ProjectSpace = 'home' | 'mine' | 'demo';

const pages = [
  { id: 'library', label: '素材库', icon: 'list', buttonId: 'openAssetLibrary' },
  { id: 'script', label: '分镜稿', icon: 'script' },
  { id: 'cut', label: '编辑台', icon: 'cut' },
  { id: 'usage', label: '用量', icon: 'usage', buttonId: 'openUsage' },
] as const;

const INVITE_HASH_KEY = 'team-invite';
const INVITE_CODE_RE = /^[A-Za-z0-9_-]{8,128}$/;

function isLockedNow(): boolean {
  try {
    return readLockSnapshot(window.localStorage).locked;
  } catch {
    return false;
  }
}

function takeInviteFromHash(): string {
  const hash = window.location.hash;
  if (!hash) return '';
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  } catch {
    return '';
  }
  if (!params.has(INVITE_HASH_KEY)) return '';
  const raw = params.get(INVITE_HASH_KEY) ?? '';
  try {
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch {
    // 无法清理地址栏时仍不保留 fragment 到后续状态。
  }
  if (!INVITE_CODE_RE.test(raw)) return '';
  return raw;
}

export default function App() {
  const e = useEditor();
  const inspectorDraft = useRef<InspectorDraft>();
  const [space, setSpace] = useState<ProjectSpace>('home');
  const [homeTab, setHomeTab] = useState<SpaceTab>('mine');
  const [showHome, setShowHome] = useState(true);
  const [usageOpen, showUsage] = useState(false);
  const [guideOpen, setGuideOpen] = useState<'creator' | 'developer' | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>('model');
  const [settingsCloseSeq, setSettingsCloseSeq] = useState(0);
  const [teamInvite, setTeamInvite] = useState('');
  const [waitingUnlock, setWaitingUnlock] = useState(false);
  const [listOpen, setListOpen] = useState(false);
  const [listImport, setListImport] = useState<Project | null>(null);
  const [newProjectOpen, setNewProjectOpen] = useState(false);
  const [homeRefreshSeq, setHomeRefreshSeq] = useState(0);
  const [createOpen, setCreateOpen] = useState(false);
  const [createSeries, setCreateSeries] = useState<SeriesMeta | undefined>();
  const [createCreative, setCreateCreative] = useState(false);
  const [createPreset, setCreatePreset] = useState<'mv' | 'product' | undefined>();
  const [exportOpen, setExportOpen] = useState(false);
  const [mediaId, setMediaId] = useState<string | null>(null);
  const [mediaReturnId, setMediaReturnId] = useState<string | null>(null);
  const [autoSession, setAutoSession] = useState<{ id: string; startNow: boolean; startedAt?: number; workflow?: AutoWorkflowOptions } | null>(null);
  const [cut3dHint, setCut3dHint] = useState<{ openObjects?: boolean; seq: number } | null>(null);
  const [librarySeries, setLibrarySeries] = useState<string | undefined>();
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState<{ message: string; resolve: (ok: boolean) => void } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState('');
  const [renameConflict, setRenameConflict] = useState('');
  const [manageOpen, setManageOpen] = useState(false);
  const [manageDeleteConfirm, setManageDeleteConfirm] = useState(false);
  const [manageBusy, setManageBusy] = useState(false);
  const [manageError, setManageError] = useState('');
  const renameDialogRef = useRef<HTMLDialogElement>(null);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const manageWrapRef = useRef<HTMLDivElement>(null);
  const manageButtonRef = useRef<HTMLButtonElement>(null);
  const editingRef = useRef(false);
  const renameBusyRef = useRef(false);
  const manageBusyRef = useRef(false);
  const listImportDoneRef = useRef(false);
  const savingRef = useRef(false);
  const createRef = useRef(false);
  const workspaceLockRef = useRef<WorkspaceLockHandle>(null);
  const [lockConfigured, setLockConfigured] = useState(false);
  const eRef = useRef(e);
  eRef.current = e;
  const spaceRef = useRef<ProjectSpace>(space);
  spaceRef.current = space;
  const autoRef = useRef(autoSession);
  autoRef.current = autoSession;
  const initialProject = useRef<Project>(e.project);

  useEffect(() => {
    const acceptInvite = () => {
      const code = takeInviteFromHash();
      if (!code) return;
      setTeamInvite(code);
      if (isLockedNow()) {
        setWaitingUnlock(true);
        return;
      }
      setSettingsTab('team');
      setSettingsOpen(true);
    };
    acceptInvite();
    window.addEventListener('hashchange', acceptInvite);
    return () => window.removeEventListener('hashchange', acceptInvite);
  }, []);

  useEffect(() => {
    if (!waitingUnlock) return;
    const timer = window.setInterval(() => {
      if (isLockedNow()) return;
      window.clearInterval(timer);
      setWaitingUnlock(false);
      setSettingsTab('team');
      setSettingsOpen(true);
    }, 400);
    return () => window.clearInterval(timer);
  }, [waitingUnlock]);

  const noticeWorkspaceLock = useCallback((message: string) => {
    eRef.current.toast(message);
  }, []);

  const askConfirm = useCallback((message: string) => {
    return new Promise<boolean>((resolve) => {
      setConfirm({
        message,
        resolve: (ok) => {
          setConfirm(null);
          resolve(ok);
        },
      });
    });
  }, []);

  const guardDirty = useCallback(
    async (action: string) => {
      if (!eRef.current.dirty) return true;
      return askConfirm(`当前项目有未保存的修改，继续${action}将丢失这些草稿。确定继续吗？`);
    },
    [askConfirm]
  );

  const beginListImport = useCallback((project: Project) => {
    listImportDoneRef.current = false;
    setListOpen(false);
    setListImport(project);
  }, []);

  const saveProject = useCallback(async (): Promise<boolean> => {
    if (savingRef.current || spaceRef.current === 'home') return false;
    savingRef.current = true;
    setSaving(true);
    try {
      const fromDemo = spaceRef.current === 'demo';
      const candidate: Project = fromDemo
        ? { ...eRef.current.project, id: crypto.randomUUID(), revision: 0 }
        : eRef.current.project;
      const parsed = ProjectSchema.safeParse(candidate);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new Error(`项目数据无效：${first?.path.join('.') || '未知字段'} ${first?.message || ''}`.trim());
      }
      const raw = await rpc<unknown>('project.save.one', { project: parsed.data });
      const saved = ProjectSchema.parse(raw);
      if (fromDemo) {
        eRef.current.replace(saved, eRef.current.view);
        setSpace('mine');
        setShowHome(false);
      } else {
        eRef.current.markSaved(saved);
      }
      const remembered = writeActive(saved.id);
      eRef.current.toast(rememberNote(fromDemo ? `已复制到「我的项目」并保存「${saved.name}」` : '已保存', remembered));
      return true;
    } catch (err) {
      eRef.current.toast(`保存失败：${errorText(err)}`);
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, []);

  // 初始优先恢复上次活跃的已保存项目；若无活跃项目则停留在干净的「项目空间」（绝不自动载入纸盒示例）。
  useEffect(() => {
    let cancelled = false;
    let id: string | null = null;
    try {
      id = localStorage.getItem(ACTIVE_KEY);
    } catch {
      id = null;
    }
    if (!id) return;
    (async () => {
      try {
        const raw = await rpc<unknown>('project.get.one', { id });
        const project = ProjectSchema.parse(raw);
        if (cancelled) return;
        const current = eRef.current;
        if (current.project !== initialProject.current || current.dirty) return;
        current.replace(project, current.view);
        setSpace('mine');
        setShowHome(false);
      } catch {
        if (!cancelled) {
          writeActive(null);
          setSpace('home');
          setShowHome(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // 仅在有未保存修改时防止刷新或关闭页面误丢。
  useEffect(() => {
    if (!e.dirty) return;
    const onBeforeUnload = (ev: BeforeUnloadEvent) => {
      ev.preventDefault();
      ev.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [e.dirty]);

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      if ((ev.ctrlKey || ev.metaKey) && !ev.altKey && !ev.shiftKey && ev.key.toLowerCase() === 's') {
        ev.preventDefault();
        if (autoRef.current || document.querySelector('#clipJob[open], .assetLibrary[open]')) return;
        void saveProject();
        return;
      }
      if (!(ev.ctrlKey || ev.metaKey) || ev.altKey) return;
      const key = ev.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      if (ev.isComposing || ev.keyCode === 229) return;
      const editable = (node: EventTarget | null) => {
        if (!(node instanceof Element)) return false;
        if (node instanceof HTMLElement && node.isContentEditable) return true;
        return Boolean(node.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"]'));
      };
      if (editable(ev.target) || editable(document.activeElement)) return;
      if (document.querySelector('dialog[open]')) return;
      if (!editingRef.current || autoRef.current || savingRef.current || createRef.current || renameBusyRef.current || manageBusyRef.current) return;
      ev.preventDefault();
      const redo = key === 'y' || ev.shiftKey;
      if (redo) eRef.current.redo();
      else eRef.current.undo();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [saveProject]);

  useEffect(() => {
    if (!renameOpen) return;
    const dialog = renameDialogRef.current;
    if (!dialog) return;
    if (!dialog.open) dialog.showModal();
    window.requestAnimationFrame(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    });
  }, [renameOpen]);

  useEffect(() => {
    if (!manageOpen) return;
    const onDown = (ev: PointerEvent) => {
      if (manageWrapRef.current && !manageWrapRef.current.contains(ev.target as Node)) {
        setManageOpen(false);
        setManageDeleteConfirm(false);
        setManageError('');
      }
    };
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape') return;
      ev.stopPropagation();
      setManageOpen(false);
      setManageDeleteConfirm(false);
      setManageError('');
      manageButtonRef.current?.focus();
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onEsc);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onEsc);
    };
  }, [manageOpen]);

  const openCreate = useCallback((opts?: SeriesMeta | { series?: SeriesMeta; creative?: boolean; preset?: 'mv' | 'product' }) => {
    setListOpen(false);
    if (opts && 'season' in opts) {
      setCreateSeries(opts);
      setCreateCreative(false);
      setCreatePreset(undefined);
    } else {
      setCreateSeries(opts?.series);
      setCreateCreative(Boolean(opts?.creative));
      setCreatePreset(opts?.preset);
    }
    setCreateOpen(true);
  }, []);

  const openSavedProject = useCallback((project: Project, targetView?: View | 'keep') => {
    const editor = eRef.current;
    editor.setPlaying(false);
    const currentView = editor.view;
    const nextView: View = targetView === 'keep'
      ? (currentView === 'cut' || currentView === 'script' || currentView === 'board'
          ? currentView
          : project.shots.some(s => s.placed.animation || s.placed.image) ? 'cut' : 'script')
      : targetView ?? 'script';
    editor.replace(project, nextView);
    setSpace('mine');
    setShowHome(false);
    const remembered = writeActive(project.id);
    editor.toast(rememberNote(`已切换到「${project.name}」`, remembered));
  }, []);

  const switchProjectById = useCallback(async (id: string) => {
    const editor = eRef.current;
    if (!id || id === editor.project.id) return;
    editor.setPlaying(false);
    if (!(await guardDirty('切换剧集'))) return;
    try {
      const raw = await rpc<unknown>('project.get.one', { id });
      const project = ProjectSchema.parse(raw);
      openSavedProject(project, 'keep');
    } catch (err) {
      editor.toast(`切换剧集失败：${errorText(err)}`);
    }
  }, [guardDirty, openSavedProject]);

  const openDemoSpace = useCallback(async (demo: Project) => {
    if (spaceRef.current !== 'home' && !(await guardDirty('进入示例空间'))) return;
    writeActive(null);
    eRef.current.replace(demo, 'cut');
    setSpace('demo');
    setShowHome(false);
    eRef.current.toast(`已进入「示例空间」体验「${demo.name}」，不会影响「我的项目」`);
  }, [guardDirty]);

  const cloneDemoToMine = useCallback(async (source?: Project) => {
    if (spaceRef.current !== 'home' && !(await guardDirty('复制示例到我的项目'))) return;
    const base = source ?? eRef.current.project;
    const copy: Project = {
      ...base,
      id: crypto.randomUUID(),
      name: base.name.includes('副本') ? base.name : base.name + '（我的副本）',
      revision: 0,
    };
    const raw = await rpc<unknown>('project.save.one', { project: copy });
    const saved = ProjectSchema.parse(raw);
    eRef.current.replace(saved, 'cut');
    setSpace('mine');
    setShowHome(false);
    const remembered = writeActive(saved.id);
    eRef.current.toast(rememberNote(`已复制到「我的项目」：「${saved.name}」`, remembered));
  }, [guardDirty]);

  const openHome = useCallback((nextTab: SpaceTab = 'mine') => {
    eRef.current.setPlaying(false);
    setHomeTab(nextTab);
    setShowHome(true);
  }, []);

  const handleImportJson = useCallback(async (project: Project, focusShotId?: string): Promise<boolean> => {
    if (spaceRef.current !== 'home' && !(await guardDirty('导入工程'))) return false;
    const raw = await rpc<unknown>('project.save.one', { project });
    const saved = ProjectSchema.parse(raw);
    eRef.current.replace(saved, 'script');
    setSpace('mine');
    setShowHome(false);
    setHomeRefreshSeq((n) => n + 1);
    const remembered = writeActive(saved.id);
    const focusIndex = focusShotId ? saved.shots.findIndex((shot) => shot.id === focusShotId) : -1;
    if (focusIndex >= 0) {
      const range = layout(saved.shots)[focusIndex];
      if (range) eRef.current.setFrame(range.start + Math.floor((range.end - range.start) / 2));
    }
    const message = focusIndex >= 0
      ? `已导入到「我的项目」：「${saved.name}」，已定位到第 ${focusIndex + 1} 镜`
      : `已导入到「我的项目」：「${saved.name}」`;
    eRef.current.toast(rememberNote(message, remembered));
    return true;
  }, [guardDirty]);

  const openRenameDialog = useCallback(() => {
    const editor = eRef.current;
    if (spaceRef.current !== 'mine') return;
    setManageOpen(false);
    setManageDeleteConfirm(false);
    setManageError('');
    setRenameValue(editor.project.name);
    setRenameError('');
    setRenameConflict('');
    setRenameOpen(true);
  }, []);

  const saveRename = useCallback(async () => {
    if (renameBusyRef.current) return;
    const editor = eRef.current;
    if (spaceRef.current !== 'mine') return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError('请输入视频名称');
      return;
    }
    if (Array.from(trimmed).length > 60) {
      setRenameError('视频名需为 1-60 字');
      return;
    }
    if (trimmed === editor.project.name) {
      setRenameOpen(false);
      return;
    }
    renameBusyRef.current = true;
    setRenameBusy(true);
    setRenameError('');
    try {
      const storedRaw = await rpc<unknown>('project.get.one', { id: editor.project.id });
      const stored = ProjectSchema.parse(storedRaw);
      if (stored.revision !== editor.project.revision) {
        setRenameConflict(
          `其他窗口已保存了更新版本（原视频 v${stored.revision}，当前草稿基于 v${editor.project.revision}）。为避免覆盖，名称未保存；当前草稿仍保留，可另存为副本，或取消后重新载入原视频再改名。`
        );
        return;
      }
      const candidate = ProjectSchema.safeParse({ ...stored, name: trimmed });
      if (!candidate.success) {
        const first = candidate.error.issues[0];
        throw new Error(`项目名称无效：${first?.message || '格式错误'}`);
      }
      const savedRaw = await rpc<unknown>('project.save.one', { project: candidate.data });
      const saved = ProjectSchema.parse(savedRaw);
      if (eRef.current.project.id !== saved.id) return;
      eRef.current.applySavedName(saved.name, saved.revision);
      setHomeRefreshSeq((n) => n + 1);
      eRef.current.toast(`已重命名为「${saved.name}」`);
      setRenameConflict('');
      setRenameOpen(false);
    } catch (err) {
      setRenameError('保存名称失败：' + errorText(err));
    } finally {
      renameBusyRef.current = false;
      setRenameBusy(false);
    }
  }, [renameValue]);

  const saveRenameCopy = useCallback(async () => {
    if (renameBusyRef.current) return;
    const editor = eRef.current;
    if (spaceRef.current !== 'mine') return;
    const trimmed = renameValue.trim();
    if (!trimmed) {
      setRenameError('请输入视频名称');
      return;
    }
    if (Array.from(trimmed).length > 60) {
      setRenameError('视频名需为 1-60 字');
      return;
    }
    renameBusyRef.current = true;
    setRenameBusy(true);
    setRenameError('');
    try {
      const rawList = await rpc<unknown>('project.list.all', {});
      const names = parseSummaries(rawList).map((item) => item.name);
      const copyName = names.includes(trimmed) ? nextCopyName(trimmed, names) : trimmed;
      const candidate = ProjectSchema.safeParse({
        ...editor.project,
        id: crypto.randomUUID(),
        name: copyName,
        revision: 0,
      });
      if (!candidate.success) {
        const first = candidate.error.issues[0];
        throw new Error(`项目数据无效：${first?.message || '格式错误'}`);
      }
      const savedRaw = await rpc<unknown>('project.save.one', { project: candidate.data });
      const saved = ProjectSchema.parse(savedRaw);
      eRef.current.replace(saved, eRef.current.view);
      setSpace('mine');
      setShowHome(false);
      setHomeRefreshSeq((n) => n + 1);
      const remembered = writeActive(saved.id);
      eRef.current.toast(rememberNote(`已另存副本「${saved.name}」，原视频「${editor.project.name}」保留`, remembered));
      setRenameConflict('');
      setRenameOpen(false);
    } catch (err) {
      setRenameError('另存副本失败：' + errorText(err));
    } finally {
      renameBusyRef.current = false;
      setRenameBusy(false);
    }
  }, [renameValue]);

  const duplicateCurrent = useCallback(async () => {
    if (manageBusyRef.current) return;
    const editor = eRef.current;
    if (spaceRef.current !== 'mine') return;
    manageBusyRef.current = true;
    setManageBusy(true);
    setManageError('');
    try {
      const rawList = await rpc<unknown>('project.list.all', {});
      const names = parseSummaries(rawList).map((item) => item.name);
      const originalName = editor.project.name;
      const candidate: Project = {
        ...editor.project,
        id: crypto.randomUUID(),
        name: nextCopyName(originalName, names),
        revision: 0,
      };
      const parsed = ProjectSchema.safeParse(candidate);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new Error(`项目数据无效：${first?.path.join('.') || '未知字段'} ${first?.message || ''}`.trim());
      }
      const raw = await rpc<unknown>('project.save.one', { project: parsed.data });
      const saved = ProjectSchema.parse(raw);
      eRef.current.replace(saved, eRef.current.view);
      setSpace('mine');
      setShowHome(false);
      setHomeRefreshSeq((n) => n + 1);
      const remembered = writeActive(saved.id);
      eRef.current.toast(rememberNote(`已另存副本「${saved.name}」，原片「${originalName}」保留`, remembered));
      setManageOpen(false);
      setManageDeleteConfirm(false);
    } catch (err) {
      setManageError('另存副本失败：' + errorText(err));
    } finally {
      manageBusyRef.current = false;
      setManageBusy(false);
    }
  }, []);

  const deleteCurrent = useCallback(async () => {
    if (manageBusyRef.current) return;
    const editor = eRef.current;
    if (spaceRef.current !== 'mine') return;
    manageBusyRef.current = true;
    setManageBusy(true);
    setManageError('');
    try {
      await rpc('project.delete.one', { id: editor.project.id });
      writeActive(null);
      editor.setPlaying(false);
      setManageOpen(false);
      setManageDeleteConfirm(false);
      setHomeTab('mine');
      setSpace('home');
      setShowHome(true);
      setHomeRefreshSeq((n) => n + 1);
      editor.toast(`已删除「${editor.project.name}」`);
    } catch (err) {
      setManageError('删除失败：' + errorText(err));
    } finally {
      manageBusyRef.current = false;
      setManageBusy(false);
    }
  }, []);

  const handleCreate = useCallback(
    async (project: Project, automatic: boolean, view: View, startedAt?: number, workflow?: AutoWorkflowOptions): Promise<CreateResult> => {
      if (createRef.current) return { done: false };
      createRef.current = true;
      try {
        if (spaceRef.current !== 'home' && !(await guardDirty('新建项目'))) return { done: false };
        try {
          const parsed = ProjectSchema.safeParse(project);
          if (!parsed.success) {
            const first = parsed.error.issues[0];
            throw new Error(`项目数据无效：${first?.path.join('.') || '未知字段'} ${first?.message || ''}`.trim());
          }
          const raw = await rpc<unknown>('project.save.one', { project: parsed.data });
          const saved = ProjectSchema.parse(raw);
          eRef.current.replace(saved, automatic ? 'cut' : view);
          setSpace('mine');
          setShowHome(false);
          if (automatic) setAutoSession({ id: saved.id, startNow: true, startedAt, workflow });
          const remembered = writeActive(saved.id);
          eRef.current.toast(rememberNote(`已在「我的项目」保存 ${saved.shots.length} 个镜头`, remembered));
          return { done: true };
        } catch (err) {
          return { done: false, error: `保存失败：${errorText(err)}` };
        }
      } finally {
        createRef.current = false;
      }
    },
    [guardDirty]
  );

  const openMedia = useCallback((id: string) => {
    eRef.current.setPlaying(false);
    const fallback = eRef.current.project.shots[0]?.id ?? '';
    const target = id || fallback;
    if (!target) {
      eRef.current.toast('当前项目没有可制作的镜头');
      return;
    }
    setMediaId(target);
  }, []);

  const setView = useCallback((view: View) => {
    setShowHome(false);
    const editor = eRef.current;
    if (view === 'cut' && editor.view !== 'cut' && editor.project.shots.some(hasPendingChoice)) {
      editor.toast('有候选画面尚未上片。请在分镜稿的候选画布中选用，再送到编辑台。');
    }
    editor.setView(view);
  }, []);
  const page = showHome ? 'home' : (e.view === 'board' ? 'script' : e.view);
  const inProject = space !== 'home';
  const editing = !showHome && inProject && (page === 'cut' || page === 'script');
  editingRef.current = editing;
  const currentShotId = e.project.shots[locate(e.project.shots, e.frame).index]?.id ?? '';

  return (
    <>
      <header className="topbar">
        <div className="project">
          <span className="brand">
            <svg viewBox="0 0 34 32" aria-hidden="true">
              <path d="M1 5h8.9l10.4 19-2.9 5h-3.7Z" fill="#63e4c0" />
              <path d="m12.7 5 5.4 10L23.7 5H33L21.8 24.6 11.3 5Z" fill="#9ff6da" />
            </svg>
            <b>vmaker</b>
          </span>
          <span className="divider"></span>
          {inProject ? (
            <>
              {space === 'demo' && <span className="spaceBadge demo">示例空间</span>}
              <button type="button" id="switchProject" title={space === 'demo' ? '当前位于示例空间，点击切换我的项目' : '切换我的项目'} onClick={() => setListOpen(true)}>
                <span id="projectName">{e.project.name}</span>
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
              {space === 'demo' ? (
                <button type="button" className="minor" id="cloneDemoBtn" title="复制为自己的可编辑项目"
                  onClick={() => void cloneDemoToMine()}>
                  复制
                </button>
              ) : (
                <button type="button" className="icon" id="quickNewProject" title="新建项目" aria-label="新建项目"
                  onClick={() => setNewProjectOpen(true)}>
                  <Icon name="plus" />
                </button>
              )}
              {space === 'mine' && (
                <>
                  <button
                    type="button"
                    className="icon titleIcon"
                    id="renameProjectTitle"
                    title="修改视频名称"
                    aria-label="修改视频名称"
                    onClick={openRenameDialog}
                  >
                    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                      <path d="M4 20h4.2L19.4 8.8a2.1 2.1 0 0 0 0-3L18.2 4.6a2.1 2.1 0 0 0-3 0L4 15.8Z" />
                      <path d="m13.8 6 4.2 4.2" />
                    </svg>
                  </button>
                  <div className="projectManageWrap" ref={manageWrapRef}>
                    <button
                      ref={manageButtonRef}
                      type="button"
                      className="icon titleIcon"
                      id="projectManageBtn"
                      title="管理当前视频"
                      aria-label="管理当前视频"
                      aria-haspopup="menu"
                      aria-expanded={manageOpen}
                      onClick={() => {
                        setManageOpen((open) => !open);
                        setManageDeleteConfirm(false);
                        setManageError('');
                      }}
                    >
                      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                        <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
                        <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
                        <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
                      </svg>
                    </button>
                    {manageOpen && (
                      <div className="projectManageMenu" id="projectManageMenu" role="menu" aria-label="当前视频管理">
                        <div className="manageHead">
                          <strong>当前视频</strong>
                          <span>{e.project.name} · {e.project.shots.length} 镜</span>
                        </div>
                        {manageDeleteConfirm ? (
                          <div className="manageDeleteConfirm" role="group" aria-label="确认删除当前视频">
                            <p>确认删除「{e.project.name}」？删除后无法恢复，原素材文件会保留。</p>
                            {manageError && <p className="manageError" role="alert">{manageError}</p>}
                            <div className="manageActions">
                              <button type="button" className="danger" role="menuitem" disabled={manageBusy} onClick={() => void deleteCurrent()}>
                                {manageBusy ? '删除中…' : '确认删除'}
                              </button>
                              <button type="button" className="minor" role="menuitem" disabled={manageBusy} onClick={() => { setManageDeleteConfirm(false); setManageError(''); }}>
                                取消
                              </button>
                            </div>
                          </div>
                        ) : (
                          <>
                            <button type="button" role="menuitem" disabled={manageBusy} onClick={openRenameDialog}>
                              重命名
                            </button>
                            <button type="button" role="menuitem" disabled={manageBusy} onClick={() => void duplicateCurrent()}>
                              {manageBusy ? '正在另存…' : '另存副本'}
                              <small>原片会保留</small>
                            </button>
                            <button type="button" role="menuitem" className="danger" disabled={manageBusy} onClick={() => { setManageDeleteConfirm(true); setManageError(''); }}>
                              删除当前视频
                            </button>
                            {manageError && <p className="manageError" role="alert">{manageError}</p>}
                          </>
                        )}
                      </div>
                    )}
                  </div>
                </>
              )}
            </>
          ) : (
            <button type="button" className="minor" id="quickNewProject" title="新建项目" onClick={() => setNewProjectOpen(true)}>
              <Icon name="plus" />新建项目
            </button>
          )}
          <span className="dirtyTag" hidden={!inProject || !e.dirty}>未保存</span>
        </div>
        <nav aria-label="视频制作">
          <button
            type="button"
            id="openWorkspaceHome"
            className={page === 'home' ? 'active' : ''}
            aria-current={page === 'home' ? 'page' : undefined}
            onClick={() => openHome(space === 'demo' ? 'demo' : 'mine')}
          >
            <Icon name="board" />
            项目空间
          </button>
          {pages.filter(v => inProject || (v.id !== 'script' && v.id !== 'cut')).map(v => (
            <button
              type="button"
              key={v.id}
              id={'buttonId' in v ? v.buttonId : undefined}
              data-view={v.id}
              className={page === v.id ? 'active' : ''}
              aria-current={page === v.id ? 'page' : undefined}
              onClick={() => setView(v.id)}
            >
              <Icon name={v.icon} />
              {v.label}
            </button>
          ))}
        </nav>
        <div className="tools">
          {editing && <>
            <button type="button" className="icon" id="undo" title="撤销" aria-label="撤销" disabled={!e.canUndo} onClick={() => e.undo()}>
              <Icon name="undo" />
            </button>
            <button type="button" className="icon" id="redo" title="重做" aria-label="重做" disabled={!e.canRedo} onClick={() => e.redo()}>
              <Icon name="redo" />
            </button>
            <span className="divider"></span>
            <button type="button" className="minor" id="openMedia" title="AI 画面与配音制作" onClick={() => openMedia(currentShotId)}>
              AI 制作
            </button>
          </>}
          <button
            type="button"
            className="icon"
            id="openGuide"
            title="新手与开发者导引"
            aria-label="新手与开发者导引"
            aria-haspopup="dialog"
            onClick={() => setGuideOpen('creator')}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <circle cx="12" cy="12" r="9" />
              <path d="M9.6 9.4a2.5 2.5 0 0 1 4.8.8c0 1.6-2.4 2-2.4 3.4" />
              <circle cx="12" cy="17.2" r="0.8" fill="currentColor" stroke="none" />
            </svg>
          </button>
          <button
            type="button"
            className="icon topbarSettings"
            id="musicSettings"
            title="设置"
            aria-label="设置"
            aria-haspopup="dialog"
            onClick={() => {
              setSettingsTab('model');
              setSettingsOpen(true);
            }}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <circle cx="12" cy="12" r="3.2" />
              <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.9 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.9l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.9-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.9l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z" />
            </svg>
            <span className="topbarToolLabel">设置</span>
          </button>
          <button
            type="button"
            className={'icon workspaceLockButton' + (lockConfigured ? ' configured' : '')}
            id="workspaceLockButton"
            title={lockConfigured ? '锁屏：点击立即锁定工作台' : '锁屏：首次使用需设置 PIN'}
            aria-label="锁屏"
            aria-haspopup="dialog"
            data-configured={lockConfigured ? 'true' : 'false'}
            onClick={() => workspaceLockRef.current?.open()}
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <rect x="5" y="10.5" width="14" height="10" rx="2.2" />
              <path d="M8.2 10.5V7.8a3.8 3.8 0 0 1 7.6 0v2.7" />
              <circle cx="12" cy="15.4" r="1.3" fill="currentColor" stroke="none" />
              <path d="M12 16.4v1.6" />
            </svg>
          </button>
          {inProject && (
            <button
              type="button"
              className="primary"
              id="save"
              title={space === 'demo' ? '复制到我的项目并保存' : '保存 (Ctrl/Cmd+S)'}
              aria-label="保存"
              disabled={saving}
              onClick={() => void saveProject()}
            >
              <Icon name="check" />
              {saving ? '保存中…' : space === 'demo' ? '存到我的项目' : '保存'}
            </button>
          )}
          {!showHome && inProject && e.view === 'cut' && <button
            type="button"
            className="primary"
            id="export"
            onClick={() => {
              if (e.dirty) e.toast('当前有未保存修改，导出按当前编辑内容生成');
              setExportOpen(true);
            }}
          >
            <Icon name="export" />
            导出
          </button>}
        </div>
      </header>

      <main>
        {showHome ? (
          <WorkspaceHome
            key={homeTab + ':' + space + ':' + e.project.id + ':' + homeRefreshSeq}
            initialTab={homeTab}
            activeProjectId={space === 'mine' ? e.project.id : undefined}
            onOpenProject={(project, view) => openSavedProject(project, view ?? 'cut')}
            onOpenDemo={(demo) => void openDemoSpace(demo)}
            onCloneDemoToMine={(demo) => cloneDemoToMine(demo)}
            onOpenCreate={openCreate}
            onNewProject={() => setNewProjectOpen(true)}
            onOpenLibrary={(series) => { setLibrarySeries(series); setView('library'); }}
            onOpenGuide={(role) => setGuideOpen(role)}
            onImportJson={handleImportJson}
            onToast={(msg) => e.toast(msg)}
          />
        ) : (
          <>
            {e.view === 'library' && <AssetLibrary e={e} initialSeries={librarySeries} />}
            {e.view === 'usage' && <UsageDashboard project={e.project} onCurrent={() => showUsage(true)} />}
            {e.view === 'script' && <ScriptView key={e.project.id} e={e} onOpenSettings={() => { setSettingsTab('model'); setSettingsOpen(true); }} />}
            {e.view === 'board' && <BoardView key={e.project.id} e={e} onMedia={openMedia} />}
            {e.view === 'cut' && <Cut key={e.project.id} e={e} inspectorDraft={inspectorDraft} onMedia={openMedia} onSwitchProject={space === 'mine' ? switchProjectById : undefined} cut3dHint={cut3dHint} />}
          </>
        )}
      </main>

      <div role="status" id="toast" className={e.notice ? 'visible' : ''} aria-live="polite">
        {e.notice}
      </div>

      {usageOpen && <UsageDialog key={e.project.id} project={e.project} close={() => showUsage(false)} />}
      {guideOpen && (
        <OnboardingDialog
          projectCount={space === 'mine' ? 1 : 0}
          initialRole={guideOpen}
          onClose={() => setGuideOpen(null)}
          onOpenSettings={() => { setSettingsTab('model'); setSettingsOpen(true); }}
          onOpenLibrary={() => setView('library')}
          onOpenCreate={(preset) => openCreate({ preset })}
          onOpenDemoTab={() => openHome('demo')}
          onToast={(msg) => e.toast(msg)}
        />
      )}
      {settingsOpen && <ProviderSettingsDialog initialTab={settingsTab} inviteCode={teamInvite} close={() => {
        setSettingsOpen(false);
        setSettingsCloseSeq((n) => n + 1);
        setSettingsTab('model');
        setTeamInvite('');
        const returnId = mediaReturnId;
        if (returnId) {
          setMediaReturnId(null);
          if (eRef.current.project.shots.some((shot) => shot.id === returnId)) setMediaId(returnId);
        }
      }} />}
      {listOpen && (
        <ProjectDialog
          e={e}
          askConfirm={askConfirm}
          onOpenCreate={(series) => {
            if (series) {
              openCreate(series);
              return;
            }
            setListOpen(false);
            setNewProjectOpen(true);
          }}
          onOpenProject={(project) => openSavedProject(project, 'keep')}
          onImportProject={beginListImport}
          onGoHome={() => openHome('mine')}
          onClose={() => setListOpen(false)}
        />
      )}
      {listImport && (
        <ProjectImportDialog
          initialProject={listImport}
          onConfirm={async (project, focusShotId) => {
            const result = await handleImportJson(project, focusShotId);
            if (result === false) return false;
            listImportDoneRef.current = true;
            setListImport(null);
            return true;
          }}
          onClose={() => {
            const done = listImportDoneRef.current;
            listImportDoneRef.current = false;
            setListImport(null);
            if (!done) setListOpen(true);
          }}
        />
      )}
      {newProjectOpen && (
        <NewProjectDialog
          onCreated={(ws) => {
            setHomeTab('mine');
            setShowHome(true);
            setHomeRefreshSeq((n) => n + 1);
            e.toast(`已创建项目「${ws.name}」，可先进入项目资产池准备素材，或随时点击「+ 新增视频」`);
          }}
          onClose={() => setNewProjectOpen(false)}
        />
      )}
      {createOpen && (
        <CreateDialog
          initialSeries={createSeries}
          initialCreative={createCreative}
          initialPreset={createPreset}
          onCreate={handleCreate}
          settingsCloseSeq={settingsCloseSeq}
          onOpenSettings={() => {
            setSettingsTab('model');
            setSettingsOpen(true);
          }}
          onClose={() => { setCreateOpen(false); setCreateSeries(undefined); setCreateCreative(false); setCreatePreset(undefined); }}
        />
      )}
      {exportOpen && <ExportDialog e={e} onClose={() => setExportOpen(false)} />}
      {mediaId && (
        <MediaDialog
          e={e}
          initialId={mediaId}
          onClose={() => setMediaId(null)}
          onOpenSettings={(shotId) => {
            setMediaReturnId(shotId ?? mediaId);
            setSettingsTab('model');
            setSettingsOpen(true);
          }}
          onAuto={() => {
            const current = eRef.current;
            current.setPlaying(false);
            setMediaId(null);
            setAutoSession({ id: current.project.id, startNow: false });
          }}
        />
      )}
      {autoSession && (
        <AutoDialog
          key={autoSession.id}
          e={e}
          startNow={autoSession.startNow}
          startedAt={autoSession.startedAt}
          workflow={autoSession.workflow}
          onEnterCut3d={(openObjects) => setCut3dHint((prev) => ({ openObjects, seq: (prev?.seq ?? 0) + 1 }))}
          onClose={() => setAutoSession(null)}
        />
      )}
      {confirm && <ConfirmDialog message={confirm.message} onChoice={confirm.resolve} />}
      {renameOpen && (
        <dialog
          id="renameProjectDialog"
          className="renameProjectDialog"
          ref={renameDialogRef}
          aria-labelledby="renameHeading"
          onCancel={(ev) => {
            if (renameBusy) { ev.preventDefault(); return; }
            ev.preventDefault();
            setRenameOpen(false);
          }}
        >
          <header>
            <h1 id="renameHeading">修改视频名称</h1>
            <button type="button" className="icon" title="关闭" aria-label="关闭" disabled={renameBusy} onClick={() => setRenameOpen(false)}>
              <Icon name="close" />
            </button>
          </header>
          <form onSubmit={(ev) => { ev.preventDefault(); void (renameConflict ? saveRenameCopy() : saveRename()); }}>
            <p className="renameCurrent">当前视频｜{e.project.name}</p>
            <label htmlFor="renameProjectName">视频名称</label>
            <input
              ref={renameInputRef}
              id="renameProjectName"
              type="text"
              maxLength={60}
              value={renameValue}
              disabled={renameBusy}
              onChange={(ev) => { setRenameValue(ev.target.value); setRenameError(''); }}
              onKeyDown={(ev) => { if (ev.key === 'Enter' && ev.nativeEvent.isComposing) ev.preventDefault(); }}
            />
            <p className="renameHint">只更新名称：编辑中尚未保存的修改和撤销历史都会保留。</p>
            {renameConflict && <p className="renameConflict" role="alert">{renameConflict}</p>}
            {renameError && <p className="renameError" role="alert">{renameError}</p>}
            <footer>
              <button type="button" className="minor" disabled={renameBusy} onClick={() => setRenameOpen(false)}>
                取消
              </button>
              {renameConflict ? (
                <button type="submit" className="primary" id="renameSaveCopy" disabled={renameBusy}>
                  {renameBusy ? '正在另存…' : '存为副本'}
                </button>
              ) : (
                <button type="submit" className="primary" id="renameSave" disabled={renameBusy}>
                  {renameBusy ? '正在保存…' : '保存名称'}
                </button>
              )}
            </footer>
          </form>
        </dialog>
      )}
      <WorkspaceLock
        ref={workspaceLockRef}
        onNotice={noticeWorkspaceLock}
        onConfiguredChange={setLockConfigured}
      />
    </>
  );
}
