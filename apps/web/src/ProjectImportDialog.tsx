import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AnimationAssetSchema, ImageAssetSchema, ProjectSchema, SoundAssetSchema, replaceProjectMedia,
  type Project, type ProjectMediaKind, type ProjectMediaRef,
} from '@vmaker/shared';
import { rpc } from './rpc';
import { Icon } from './ui';
import { errorText, useNativeDialog } from './projectUtils';
import { firstRepairedShotId, shouldAutoImport } from './projectImportFlow';

type ImportCheck = {
  duplicate: boolean;
  suggestedName: string;
  existingNames: string[];
  missing: ProjectMediaRef[];
};

const KIND_LABEL: Record<ProjectMediaKind, string> = { image: '图片', video: '视频', audio: '声音' };
const KIND_EXT: Record<ProjectMediaKind, string> = { image: 'jpg', video: 'mp4', audio: 'mp3' };
const KIND_ACCEPT: Record<ProjectMediaKind, string> = {
  image: 'image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp',
  video: 'video/mp4,.mp4',
  audio: 'audio/mpeg,audio/wav,audio/flac,.mp3,.wav,.flac',
};

function itemKey(item: { kind: ProjectMediaKind; id: string }): string {
  return item.kind + ':' + item.id;
}

function charLen(text: string): number {
  return Array.from(text).length;
}

function mediaLocation(item: ProjectMediaRef): string {
  if (item.shots.length > 0) return '第 ' + item.shots.join('、') + ' 镜';
  return item.usages.includes('sound') ? '声音轨道' : '全片';
}

function parseCheck(raw: unknown): ImportCheck {
  const data = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const missing = Array.isArray(data.missing)
    ? data.missing.filter((item): item is ProjectMediaRef => {
        if (!item || typeof item !== 'object') return false;
        const row = item as Record<string, unknown>;
        return (row.kind === 'image' || row.kind === 'video' || row.kind === 'audio') &&
          typeof row.id === 'string' &&
          Array.isArray(row.shots) &&
          Array.isArray(row.usages);
      }).map((item) => ({
        kind: item.kind,
        id: item.id,
        shots: item.shots.filter((n) => typeof n === 'number'),
        usages: item.usages.filter((u): u is ProjectMediaRef['usages'][number] => typeof u === 'string'),
      }))
    : null;
  if (!missing) throw new Error('媒体核对结果格式无效');
  return {
    duplicate: data.duplicate === true,
    suggestedName: typeof data.suggestedName === 'string' ? data.suggestedName : '',
    existingNames: Array.isArray(data.existingNames) ? data.existingNames.filter((n): n is string => typeof n === 'string') : [],
    missing,
  };
}

async function uploadReplacement(kind: ProjectMediaKind, file: File): Promise<{ id: string; frames?: number }> {
  if (!file.size || file.size > 64 * 1024 * 1024) {
    throw new Error('请选择非空文件，大小不能超过 64 MiB');
  }
  const response = await fetch('/media/import', {
    method: 'POST',
    mode: 'same-origin',
    headers: {
      'Content-Type': 'application/octet-stream',
      ...(kind === 'audio' ? { 'X-Vmaker-Kind': 'audio' } : {}),
    },
    referrerPolicy: 'same-origin',
    body: file,
  });
  const data = await response.json().catch(() => null) as Record<string, unknown> | null;
  if (!response.ok) throw new Error((data && typeof data.error === 'string' && data.error) || '补齐媒体失败，请检查文件格式和大小');
  if (kind === 'image') {
    if (!data || !data.image || data.animation) throw new Error('所选文件不是图片，请选择原图片');
    return { id: ImageAssetSchema.parse(data.image).id };
  }
  if (kind === 'video') {
    if (!data || !data.animation || data.image) throw new Error('所选文件不是视频，请选择原视频');
    const animation = AnimationAssetSchema.parse(data.animation);
    return { id: animation.id, frames: animation.frames };
  }
  if (!data || !data.sound) throw new Error('所选文件不是声音，请选择原音频');
  const sound = SoundAssetSchema.parse(data.sound);
  return { id: sound.src, frames: sound.sourceFrames };
}

export function ProjectImportDialog({
  initialProject,
  onConfirm,
  onClose,
}: {
  initialProject: Project;
  onConfirm: (project: Project, focusShotId?: string) => Promise<boolean | void>;
  onClose: () => void;
}) {
  const ref = useNativeDialog(onClose);
  const [project, setProject] = useState(initialProject);
  const [check, setCheck] = useState<ImportCheck | null>(null);
  const [checking, setChecking] = useState(true);
  const [checkError, setCheckError] = useState('');
  const [checkSeq, setCheckSeq] = useState(0);
  const [name, setName] = useState(initialProject.name);
  const [nameTouched, setNameTouched] = useState(false);
  const [repaired, setRepaired] = useState<ProjectMediaRef[]>([]);
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const pickRef = useRef<{ item: ProjectMediaRef | null; input: HTMLInputElement | null }>({ item: null, input: null });
  const fileRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const nameInitialized = useRef(false);
  const focusedRef = useRef(false);
  const autoRef = useRef(false);
  const busyRef = useRef(false);
  const repairedRef = useRef(repaired);
  repairedRef.current = repaired;
  const onConfirmRef = useRef(onConfirm);
  onConfirmRef.current = onConfirm;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const runImport = useCallback(async (
    sourceProject: Project,
    sourceCheck: ImportCheck,
    sourceName: string,
    sourceRepaired: ProjectMediaRef[],
  ) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      const finalName = sourceCheck.duplicate ? sourceName.trim() : sourceProject.name;
      const candidate: Project = { ...sourceProject, name: finalName };
      const parsed = ProjectSchema.safeParse(candidate);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new Error('项目数据无效：' + (first ? (first.path.join('.') || '未知字段') + ' ' + first.message : '格式错误'));
      }
      const focusShotId = firstRepairedShotId(sourceRepaired, parsed.data.shots);
      const result = await onConfirmRef.current(parsed.data, focusShotId);
      if (result === false) return;
      onCloseRef.current();
    } catch (err) {
      setError('导入失败：' + errorText(err));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    setChecking(true);
    setCheckError('');
    rpc<unknown>('project.import.check', { project })
      .then((raw) => {
        if (cancelled) return;
        const parsed = parseCheck(raw);
        setCheck(parsed);
        if (!nameInitialized.current && parsed.duplicate && !nameTouched) {
          setName(parsed.suggestedName || initialProject.name + ' 副本');
        }
        nameInitialized.current = true;
        if (shouldAutoImport(parsed, repairedRef.current.length) && !autoRef.current) {
          autoRef.current = true;
          void runImport(project, parsed, project.name, []);
        }
      })
      .catch((err) => {
        if (!cancelled) setCheckError('媒体核对失败：' + errorText(err));
      })
      .finally(() => {
        if (!cancelled) setChecking(false);
      });
    return () => { cancelled = true; };
  }, [project, checkSeq, runImport]);

  useEffect(() => {
    if (!check || checking || focusedRef.current) return;
    focusedRef.current = true;
    if (check.duplicate) nameRef.current?.focus();
    else if (check.missing.length > 0) ref.current?.querySelector<HTMLButtonElement>('.importMissingActions button')?.focus();
    else confirmRef.current?.focus();
  }, [check, checking]);

  const retryCheck = useCallback(() => {
    setCheckSeq((n) => n + 1);
  }, []);

  const pickFile = useCallback((item: ProjectMediaRef) => {
    if (busy || uploadingKey) return;
    pickRef.current = { item, input: fileRef.current };
    if (fileRef.current) {
      fileRef.current.accept = KIND_ACCEPT[item.kind];
      fileRef.current.value = '';
      fileRef.current.click();
    }
  }, [busy, uploadingKey]);

  const relink = useCallback(async (item: ProjectMediaRef, file: File) => {
    const key = itemKey(item);
    setUploadingKey(key);
    setError('');
    try {
      const replacement = await uploadReplacement(item.kind, file);
      const next = replaceProjectMedia(project, item.kind, item.id, replacement);
      const parsed = ProjectSchema.safeParse(next);
      if (!parsed.success) {
        const first = parsed.error.issues[0];
        throw new Error('补齐后工程数据无效：' + (first?.message || '未知字段'));
      }
      setProject(parsed.data);
      setRepaired((prev) => (prev.some((entry) => itemKey(entry) === key) ? prev : [...prev, item]));
    } catch (err) {
      setError('重新定位失败：' + errorText(err));
    } finally {
      setUploadingKey(null);
    }
  }, [project]);

  const missing = check?.missing ?? [];
  const duplicate = check?.duplicate === true;
  const finalName = duplicate ? name.trim() : project.name;
  const nameLength = charLen(finalName);
  const nameConflict = duplicate && (check?.existingNames.includes(finalName) ?? false);
  const nameError = !finalName ? '请输入视频名称' : nameLength > 60 ? '视频名需为 1-60 字' : nameConflict ? '名称仍与已有视频重复，请换一个副本名称或取消' : '';
  const canConfirm = Boolean(check) && !checking && !checkError && !busy && !uploadingKey && !nameError && missing.length === 0;

  function confirmImport() {
    if (!canConfirm || !check) return;
    void runImport(project, check, name, repaired);
  }

  const missingCount = missing.length;
  const summaryShots = [...new Set(missing.flatMap((item) => item.shots))].sort((a, b) => a - b);
  const repairedLabels = repaired.map((item) => KIND_LABEL[item.kind] + ' · ' + mediaLocation(item));
  const title = checkError || checking || !check || missingCount > 0 ? '导入前检查' : '导入工程';

  return (
    <dialog id="projectImportDialog" className="projectImportDialog" ref={ref} aria-labelledby="importHeading">
      <header>
        <h1 id="importHeading">{title}</h1>
        <button type="button" className="icon" title="关闭" aria-label="关闭" disabled={busy || Boolean(uploadingKey)} onClick={() => ref.current?.close()}>
          <Icon name="close" />
        </button>
      </header>

      {checking ? (
        <p className="importNote">正在核对引用媒体与项目名称…</p>
      ) : checkError ? (
        <div className="importCheckError" role="alert">
          <p>{checkError}</p>
          <button type="button" className="minor" onClick={retryCheck}>重新检查</button>
        </div>
      ) : check ? (
        <>
          {duplicate && (
            <section className="importBlock importDuplicate" aria-label="同名视频">
              <h2>发现同名视频</h2>
              <p>保留原来的「{initialProject.name}」，导入为独立副本，不会覆盖原记录。</p>
              <label htmlFor="importCopyName">新名称</label>
              <input
                ref={nameRef}
                id="importCopyName"
                type="text"
                maxLength={60}
                value={name}
                disabled={busy}
                onChange={(ev) => { setNameTouched(true); setName(ev.target.value); setError(''); }}
              />
              {nameError && <p className="importFieldError" role="alert">{nameError}</p>}
            </section>
          )}

          {missingCount > 0 && (
            <section className="importBlock importMissing" aria-label="缺失媒体">
              <h2>缺失媒体</h2>
              <p className="importSummary">
                <strong>{missingCount} 个引用缺失</strong>
                {summaryShots.length > 0 ? ' · 第 ' + summaryShots.join('、') + ' 镜' : ' · 声音轨道'}
              </p>
              <ul className="importMissingList">
                {missing.map((item) => {
                  const key = itemKey(item);
                  const isUploading = uploadingKey === key;
                  return (
                    <li key={key} className="importMissingRow">
                      <div className="importMissingInfo">
                        <strong>{KIND_LABEL[item.kind]} · {mediaLocation(item)}</strong>
                        <span className="importMissingId">media/{item.id.slice(0, 8)}…{KIND_EXT[item.kind]}</span>
                      </div>
                      <div className="importMissingActions">
                        <button type="button" className="minor" disabled={busy || Boolean(uploadingKey)} onClick={() => pickFile(item)}>
                          {isUploading ? '正在补齐…' : '重新定位'}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
              {repaired.length > 0 && (
                <p className="importRepaired" role="status">已补回：{repairedLabels.join('、')}，其他已完成项保持不变。</p>
              )}
              <p className="importHint">还有 {missingCount} 项缺失未处理：请选择原文件重新定位后再导入，补齐前不会写入或打开工程。</p>
            </section>
          )}

          {repaired.length > 0 && missingCount === 0 && (
            <p className="importRepaired" role="status">已补回：{repairedLabels.join('、')}。</p>
          )}

          {missingCount === 0 && !duplicate && (
            <p className="importNote">
              {busy ? '媒体核对通过，正在导入「我的项目」…' : '媒体核对通过，将作为新视频导入「我的项目」。'}
            </p>
          )}

          {error && <p className="importError" role="alert">{error}</p>}

          <footer>
            <button type="button" className="minor" disabled={busy || Boolean(uploadingKey)} onClick={() => ref.current?.close()}>
              取消
            </button>
            <button
              ref={confirmRef}
              type="button"
              className="primary"
              id="importConfirm"
              disabled={!canConfirm}
              onClick={() => confirmImport()}
            >
              {busy ? '正在导入…' : uploadingKey ? '正在补齐媒体…' : (duplicate ? '导入为副本' : '完成导入')}
            </button>
          </footer>
        </>
      ) : null}

      <input
        ref={fileRef}
        type="file"
        hidden
        onChange={(ev) => {
          const file = ev.currentTarget.files?.[0];
          ev.currentTarget.value = '';
          const item = pickRef.current.item;
          if (file && item) void relink(item, file);
        }}
      />
    </dialog>
  );
}
