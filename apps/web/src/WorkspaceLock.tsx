import React, { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  LOCK_CONFIG_KEY,
  LOCK_STATE_KEY,
  PIN_MAX_LENGTH,
  createLockConfig,
  readLockSnapshot,
  removeLockConfig,
  removeLockState,
  saveLockConfig,
  saveLockState,
  validatePin,
  verifyPin,
  type LockConfig,
} from './workspaceLock';
import './WorkspaceLock.css';

type Phase = 'closed' | 'setup' | 'locked' | 'manage';
type DialogPhase = Exclude<Phase, 'closed'>;
type Busy = '' | 'setup' | 'unlock' | 'change' | 'disable';

export type WorkspaceLockHandle = { open(): void };

type WorkspaceLockProps = {
  onNotice?: (message: string) => void;
  onConfiguredChange?: (configured: boolean) => void;
};

function browserStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function messageOf(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return '操作失败，请重试。';
}

function digitsOnly(value: string): string {
  return value.replace(/\D/g, '').slice(0, PIN_MAX_LENGTH);
}

function initialIssue(snapshot: ReturnType<typeof readLockSnapshot>): string {
  if (!snapshot.readable) return '无法访问浏览器本地存储，锁屏 PIN 无法保存或跨标签同步。请检查隐私设置。';
  if (snapshot.corruptedConfig) return '本地锁屏配置已损坏，已忽略。请重新设置 PIN。';
  return '';
}

const LockGlyph = () => (
  <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <rect x="5" y="10.5" width="14" height="10" rx="2.2" />
    <path d="M8.2 10.5V7.8a3.8 3.8 0 0 1 7.6 0v2.7" />
    <circle cx="12" cy="15.4" r="1.3" fill="currentColor" stroke="none" />
    <path d="M12 16.4v1.6" />
  </svg>
);

function LockForm({
  phase,
  warning,
  info,
  onEscapeRef,
  onCloseSetup,
  onSetup,
  onUnlock,
  onChangePin,
  onDisablePin,
  onManage,
  onBackToLocked,
}: {
  phase: DialogPhase;
  warning: string;
  info: string;
  onEscapeRef: MutableRefObject<() => void>;
  onCloseSetup: () => void;
  onSetup: (pin: string, confirmPin: string) => Promise<void>;
  onUnlock: (pin: string) => Promise<void>;
  onChangePin: (currentPin: string, nextPin: string, confirmPin: string) => Promise<void>;
  onDisablePin: (currentPin: string) => Promise<void>;
  onManage: () => void;
  onBackToLocked: () => void;
}) {
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [unlockPin, setUnlockPin] = useState('');
  const [currentPin, setCurrentPin] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirmNewPin, setConfirmNewPin] = useState('');
  const [busy, setBusy] = useState<Busy>('');
  const [error, setError] = useState('');
  const busyRef = useRef(false);

  const run = async (kind: Busy, task: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setError('');
    try {
      await task();
    } catch (err) {
      setError(messageOf(err));
      if (kind === 'unlock') setUnlockPin('');
    } finally {
      busyRef.current = false;
      setBusy('');
    }
  };

  onEscapeRef.current = () => {
    if (busyRef.current) return;
    if (phase === 'setup') onCloseSetup();
    else if (phase === 'manage') onBackToLocked();
  };

  const disabled = busy !== '';
  const title = phase === 'setup' ? '设置锁屏 PIN' : phase === 'locked' ? '工作台已锁定' : '更改或关闭锁屏 PIN';

  let content: ReactNode;
  if (phase === 'setup') {
    content = (
      <form className="workspaceLockForm" onSubmit={(ev) => { ev.preventDefault(); void run('setup', () => onSetup(pin, confirmPin)); }}>
        <label htmlFor="workspaceLockPin">
          设置 PIN（4–{PIN_MAX_LENGTH} 位数字）
          <input
            id="workspaceLockPin"
            data-autofocus
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            spellCheck={false}
            maxLength={PIN_MAX_LENGTH}
            placeholder="至少 4 位数字"
            value={pin}
            disabled={disabled}
            onChange={(ev) => { setPin(digitsOnly(ev.target.value)); setError(''); }}
          />
        </label>
        <label htmlFor="workspaceLockPinConfirm">
          确认 PIN
          <input
            id="workspaceLockPinConfirm"
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            spellCheck={false}
            maxLength={PIN_MAX_LENGTH}
            placeholder="再次输入 PIN"
            value={confirmPin}
            disabled={disabled}
            onChange={(ev) => { setConfirmPin(digitsOnly(ev.target.value)); setError(''); }}
          />
        </label>
        <p className="workspaceLockHint">PIN 不会以明文保存，只在本浏览器保存加盐 PBKDF2 哈希。首次设置并确认后立即锁定。</p>
        <div className="workspaceLockActions">
          <button type="button" className="minor" disabled={disabled} onClick={onCloseSetup}>取消</button>
          <button type="submit" className="primary" disabled={disabled}>{busy === 'setup' ? '保存中…' : '保存并锁定'}</button>
        </div>
      </form>
    );
  } else if (phase === 'locked') {
    content = (
      <>
        <form className="workspaceLockForm" onSubmit={(ev) => { ev.preventDefault(); void run('unlock', () => onUnlock(unlockPin)); }}>
          <label htmlFor="workspaceLockUnlockPin">
            输入 PIN 解锁
            <input
              id="workspaceLockUnlockPin"
              data-autofocus
              type="password"
              inputMode="numeric"
              pattern="[0-9]*"
              autoComplete="off"
              spellCheck={false}
              maxLength={PIN_MAX_LENGTH}
              placeholder="输入 PIN"
              value={unlockPin}
              disabled={disabled}
              onChange={(ev) => { setUnlockPin(digitsOnly(ev.target.value)); setError(''); }}
            />
          </label>
          <div className="workspaceLockActions">
            <button type="submit" className="primary workspaceLockWide" disabled={disabled}>{busy === 'unlock' ? '验证中…' : '解锁'}</button>
          </div>
        </form>
        <div className="workspaceLockFooter">
          <button type="button" className="workspaceLockLink" disabled={disabled} onClick={onManage}>更改或关闭 PIN</button>
        </div>
      </>
    );
  } else {
    content = (
      <form className="workspaceLockForm" onSubmit={(ev) => { ev.preventDefault(); void run('change', () => onChangePin(currentPin, newPin, confirmNewPin)); }}>
        <label htmlFor="workspaceLockCurrentPin">
          当前 PIN
          <input
            id="workspaceLockCurrentPin"
            data-autofocus
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            spellCheck={false}
            maxLength={PIN_MAX_LENGTH}
            placeholder="输入当前 PIN"
            value={currentPin}
            disabled={disabled}
            onChange={(ev) => { setCurrentPin(digitsOnly(ev.target.value)); setError(''); }}
          />
        </label>
        <label htmlFor="workspaceLockNewPin">
          新 PIN（4–{PIN_MAX_LENGTH} 位数字）
          <input
            id="workspaceLockNewPin"
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            spellCheck={false}
            maxLength={PIN_MAX_LENGTH}
            placeholder="至少 4 位数字"
            value={newPin}
            disabled={disabled}
            onChange={(ev) => { setNewPin(digitsOnly(ev.target.value)); setError(''); }}
          />
        </label>
        <label htmlFor="workspaceLockNewPinConfirm">
          确认新 PIN
          <input
            id="workspaceLockNewPinConfirm"
            type="password"
            inputMode="numeric"
            pattern="[0-9]*"
            autoComplete="off"
            spellCheck={false}
            maxLength={PIN_MAX_LENGTH}
            placeholder="再次输入新 PIN"
            value={confirmNewPin}
            disabled={disabled}
            onChange={(ev) => { setConfirmNewPin(digitsOnly(ev.target.value)); setError(''); }}
          />
        </label>
        <div className="workspaceLockActions">
          <button type="button" className="minor" disabled={disabled} onClick={onBackToLocked}>返回解锁</button>
          <button type="submit" className="primary" disabled={disabled}>{busy === 'change' ? '保存中…' : '保存新 PIN'}</button>
        </div>
        <button
          type="button"
          className="workspaceLockDisable"
          disabled={disabled}
          onClick={() => void run('disable', () => onDisablePin(currentPin))}
        >
          {busy === 'disable' ? '关闭中…' : '关闭锁屏（需当前 PIN）'}
        </button>
      </form>
    );
  }

  return (
    <div className="workspaceLockContent">
      <header className="workspaceLockHeader">
        <span className="workspaceLockBadge" aria-hidden="true"><LockGlyph /></span>
        <div className="workspaceLockHeading">
          <h1 id="workspaceLockTitle">{title}</h1>
          <p id="workspaceLockScope" className="workspaceLockScope">仅遮挡当前浏览器中的 vmaker 工作台，不会锁定系统、其他浏览器或应用。</p>
        </div>
      </header>
      {warning && <p className="workspaceLockWarning" role="status">{warning}</p>}
      {info && !error && <p className="workspaceLockInfo" role="status">{info}</p>}
      {error && <p className="workspaceLockError" role="alert">{error}</p>}
      {content}
    </div>
  );
}

function LockDialog({
  phase,
  warning,
  info,
  onCloseSetup,
  onSetup,
  onUnlock,
  onChangePin,
  onDisablePin,
  onManage,
  onBackToLocked,
}: {
  phase: DialogPhase;
  warning: string;
  info: string;
  onCloseSetup: () => void;
  onSetup: (pin: string, confirmPin: string) => Promise<void>;
  onUnlock: (pin: string) => Promise<void>;
  onChangePin: (currentPin: string, nextPin: string, confirmPin: string) => Promise<void>;
  onDisablePin: (currentPin: string) => Promise<void>;
  onManage: () => void;
  onBackToLocked: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const onEscapeRef = useRef<() => void>(() => {});

  const focusPreferred = useCallback(() => {
    const dialog = dialogRef.current;
    if (!dialog?.open) return;
    const target = dialog.querySelector<HTMLElement>('[data-autofocus]') ?? dialog.querySelector<HTMLElement>('input:not(:disabled), button:not(:disabled)');
    target?.focus();
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      try {
        dialog.showModal();
      } catch {
        dialog.setAttribute('open', '');
      }
    }
    focusPreferred();

    const onFocusIn = (ev: FocusEvent) => {
      if (!dialog.open) return;
      if (ev.target instanceof Node && dialog.contains(ev.target)) return;
      focusPreferred();
    };
    document.addEventListener('focusin', onFocusIn, true);

    let reclaiming = false;
    const observer = new MutationObserver((records) => {
      if (reclaiming || !dialog.isConnected) return;
      let relevant = false;
      for (const record of records) {
        if (record.target === dialog) continue;
        if (record.type === 'attributes') {
          if (record.target instanceof Element && record.target.matches('dialog[open]')) relevant = true;
        } else if (record.type === 'childList') {
          for (const node of Array.from(record.addedNodes)) {
            if (node instanceof Element && (node.matches('dialog[open]') || node.querySelector('dialog[open]'))) relevant = true;
          }
        }
      }
      if (!relevant) return;
      reclaiming = true;
      try {
        if (dialog.open) dialog.close();
        dialog.showModal();
      } catch {
        if (!dialog.open) dialog.setAttribute('open', '');
      } finally {
        reclaiming = false;
        focusPreferred();
      }
    });
    observer.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['open'], childList: true });

    return () => {
      observer.disconnect();
      document.removeEventListener('focusin', onFocusIn, true);
      if (dialog.open) dialog.close();
    };
  }, [focusPreferred]);

  useEffect(() => {
    focusPreferred();
  }, [phase, focusPreferred]);

  useEffect(() => {
    const onKeyDown = (ev: KeyboardEvent) => {
      const dialog = dialogRef.current;
      if (!dialog) return;
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        onEscapeRef.current();
        return;
      }
      if (ev.ctrlKey || ev.metaKey || ev.altKey) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
        return;
      }
      if (!(ev.target instanceof Node) || !dialog.contains(ev.target)) {
        ev.preventDefault();
        ev.stopPropagation();
        ev.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="workspaceLockDialog"
      aria-labelledby="workspaceLockTitle"
      aria-describedby="workspaceLockScope"
      onCancel={(ev) => ev.preventDefault()}
    >
      <LockForm
        key={phase}
        phase={phase}
        warning={warning}
        info={info}
        onEscapeRef={onEscapeRef}
        onCloseSetup={onCloseSetup}
        onSetup={onSetup}
        onUnlock={onUnlock}
        onChangePin={onChangePin}
        onDisablePin={onDisablePin}
        onManage={onManage}
        onBackToLocked={onBackToLocked}
      />
    </dialog>
  );
}

export const WorkspaceLock = forwardRef<WorkspaceLockHandle, WorkspaceLockProps>(function WorkspaceLock(
  { onNotice, onConfiguredChange },
  ref,
) {
  const [initial] = useState(() => readLockSnapshot(browserStorage()));
  const [phase, setPhase] = useState<Phase>(() => (initial.config && initial.locked ? 'locked' : 'closed'));
  const [config, setConfig] = useState<LockConfig | null>(initial.config);
  const [accessIssue, setAccessIssue] = useState(() => initialIssue(initial));
  const [lockWarning, setLockWarning] = useState('');
  const [flashInfo, setFlashInfo] = useState('');

  const phaseRef = useRef(phase);
  const configRef = useRef(config);
  const onNoticeRef = useRef(onNotice);
  const onConfiguredRef = useRef(onConfiguredChange);
  phaseRef.current = phase;
  configRef.current = config;
  onNoticeRef.current = onNotice;
  onConfiguredRef.current = onConfiguredChange;

  const applyConfig = useCallback((next: LockConfig | null) => {
    configRef.current = next;
    setConfig(next);
  }, []);

  const configured = config !== null;

  useEffect(() => {
    onConfiguredRef.current?.(configured);
  }, [configured]);

  useEffect(() => {
    const onStorage = (ev: StorageEvent) => {
      const storage = browserStorage();
      if (ev.storageArea && storage && ev.storageArea !== storage) return;
      if (ev.key !== null && ev.key !== LOCK_CONFIG_KEY && ev.key !== LOCK_STATE_KEY) return;
      const snapshot = readLockSnapshot(storage);
      if (!snapshot.readable) return;
      const previousPhase = phaseRef.current;
      const previousConfig = configRef.current;
      const configChanged = previousConfig?.salt !== snapshot.config?.salt || previousConfig?.hash !== snapshot.config?.hash;
      applyConfig(snapshot.config);
      if (snapshot.corruptedConfig) setAccessIssue('本地锁屏配置已损坏，已忽略。请重新设置 PIN。');
      if (snapshot.config && snapshot.locked) {
        if (previousPhase === 'closed' || previousPhase === 'setup') {
          setAccessIssue('');
          setLockWarning('');
          setFlashInfo('');
          setPhase('locked');
        } else if (previousPhase === 'manage' && configChanged) {
          setFlashInfo('PIN 已在其他标签页更新，请使用新 PIN 解锁。');
          setPhase('locked');
        }
      } else if (previousPhase !== 'closed') {
        setPhase('closed');
        setFlashInfo('');
        setLockWarning('');
        if (previousPhase === 'locked' || previousPhase === 'manage') {
          onNoticeRef.current?.(snapshot.config ? '其他标签页已解除锁屏。' : '其他标签页已关闭锁屏。');
        }
      }
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [applyConfig]);

  const openLock = useCallback(() => {
    if (phaseRef.current !== 'closed') return;
    const storage = browserStorage();
    if (!storage) {
      if (configRef.current) {
        setLockWarning('当前页面已锁定，但无法访问浏览器本地存储；刷新或其他标签页可能不会同步锁定。');
        setFlashInfo('');
        setPhase('locked');
      } else {
        setAccessIssue('无法访问浏览器本地存储，锁屏 PIN 无法保存。请检查浏览器隐私设置。');
        setPhase('setup');
      }
      return;
    }
    const snapshot = readLockSnapshot(storage);
    if (!snapshot.readable) {
      if (configRef.current) {
        setLockWarning('当前页面已锁定，但无法读取浏览器本地存储；刷新或其他标签页可能不会同步锁定。');
        setFlashInfo('');
        setPhase('locked');
      } else {
        setAccessIssue(initialIssue(snapshot));
        setPhase('setup');
      }
      return;
    }
    applyConfig(snapshot.config);
    if (!snapshot.config) {
      setAccessIssue(initialIssue(snapshot));
      setLockWarning('');
      setFlashInfo('');
      setPhase(snapshot.locked ? 'locked' : 'setup');
      return;
    }
    if (snapshot.locked) {
      setLockWarning('');
      setFlashInfo('');
      setPhase('locked');
      return;
    }
    try {
      saveLockState(storage, true);
      setLockWarning('');
    } catch {
      setLockWarning('当前页面已锁定，但无法写入浏览器本地存储；刷新页面或其他标签页可能不会同步锁定。');
    }
    setFlashInfo('');
    setPhase('locked');
  }, [applyConfig]);

  useImperativeHandle(ref, () => ({ open: openLock }), [openLock]);

  const closeSetup = useCallback(() => {
    if (phaseRef.current !== 'setup') return;
    setLockWarning('');
    setFlashInfo('');
    setPhase('closed');
  }, []);

  const openManage = useCallback(() => {
    if (phaseRef.current !== 'locked' || !configRef.current) return;
    setFlashInfo('');
    setPhase('manage');
  }, []);

  const backToLocked = useCallback(() => {
    if (phaseRef.current !== 'manage') return;
    setFlashInfo('');
    setPhase('locked');
  }, []);

  const setupPin = useCallback(async (pin: string, confirmPin: string) => {
    const invalid = validatePin(pin);
    if (invalid) throw new Error(invalid);
    if (pin !== confirmPin) throw new Error('两次输入的 PIN 不一致，请重新确认。');
    const storage = browserStorage();
    if (!storage) throw new Error('浏览器本地存储不可用，无法保存锁屏 PIN。');
    let next: LockConfig;
    try {
      next = await createLockConfig(pin);
    } catch (err) {
      throw new Error(messageOf(err));
    }
    if (phaseRef.current !== 'setup') return;
    saveLockConfig(storage, next);
    try {
      saveLockState(storage, true);
    } catch (err) {
      try {
        storage.removeItem(LOCK_CONFIG_KEY);
      } catch {
        // 配置回滚失败时仍不进入锁定，避免形成无法解锁的状态。
      }
      throw new Error(messageOf(err));
    }
    if (phaseRef.current !== 'setup') {
      try {
        storage.removeItem(LOCK_CONFIG_KEY);
      } catch {
        // 保持与取消操作一致：不留下未确认的锁屏配置。
      }
      return;
    }
    applyConfig(next);
    setAccessIssue('');
    setLockWarning('');
    setFlashInfo('');
    setPhase('locked');
  }, [applyConfig]);

  const unlock = useCallback(async (pin: string) => {
    const invalid = validatePin(pin);
    if (invalid) throw new Error(invalid);
    const cfg = configRef.current;
    if (!cfg) {
      setPhase('closed');
      throw new Error('尚未设置锁屏 PIN。');
    }
    let ok = false;
    try {
      ok = await verifyPin(pin, cfg);
    } catch (err) {
      throw new Error(messageOf(err));
    }
    if (configRef.current !== cfg) {
      if (!configRef.current) {
        setPhase('closed');
        return;
      }
      throw new Error('PIN 已在其他标签页更新，请使用新 PIN。');
    }
    if (phaseRef.current !== 'locked') return;
    if (!ok) throw new Error('PIN 错误，请重试。');
    const storage = browserStorage();
    if (storage) {
      try {
        saveLockState(storage, false);
      } catch {
        onNoticeRef.current?.('已解锁；本地状态写入失败，刷新后可能仍显示锁定。');
      }
    } else {
      onNoticeRef.current?.('已解锁；浏览器本地存储不可用，刷新后可能仍显示锁定。');
    }
    setLockWarning('');
    setFlashInfo('');
    setPhase('closed');
  }, []);

  const changePin = useCallback(async (currentPin: string, nextPin: string, confirmPin: string) => {
    const cfg = configRef.current;
    if (!cfg) {
      setPhase('closed');
      throw new Error('尚未设置锁屏 PIN。');
    }
    const currentInvalid = validatePin(currentPin);
    if (currentInvalid) throw new Error(`当前 PIN：${currentInvalid}`);
    const nextInvalid = validatePin(nextPin);
    if (nextInvalid) throw new Error(nextInvalid);
    if (nextPin !== confirmPin) throw new Error('两次输入的新 PIN 不一致，请重新确认。');
    let ok = false;
    try {
      ok = await verifyPin(currentPin, cfg);
    } catch (err) {
      throw new Error(messageOf(err));
    }
    if (configRef.current !== cfg) {
      if (!configRef.current) {
        setPhase('closed');
        return;
      }
      throw new Error('PIN 已在其他标签页更新，请重试。');
    }
    if (phaseRef.current !== 'manage') return;
    if (!ok) throw new Error('当前 PIN 错误，请重试。');
    const storage = browserStorage();
    if (!storage) throw new Error('浏览器本地存储不可用，无法保存新 PIN。');
    let updated: LockConfig;
    try {
      updated = await createLockConfig(nextPin);
    } catch (err) {
      throw new Error(messageOf(err));
    }
    if (configRef.current !== cfg || phaseRef.current !== 'manage') return;
    saveLockConfig(storage, updated);
    let warning = '';
    try {
      saveLockState(storage, true);
    } catch {
      warning = '新 PIN 已保存，但锁定状态写入本地存储失败；刷新后可能不会保持锁定。';
    }
    applyConfig(updated);
    setLockWarning(warning);
    setFlashInfo('PIN 已更新，请使用新 PIN 解锁。');
    setPhase('locked');
  }, [applyConfig]);

  const disablePin = useCallback(async (currentPin: string) => {
    const cfg = configRef.current;
    if (!cfg) {
      setPhase('closed');
      return;
    }
    const currentInvalid = validatePin(currentPin);
    if (currentInvalid) throw new Error(`当前 PIN：${currentInvalid}`);
    let ok = false;
    try {
      ok = await verifyPin(currentPin, cfg);
    } catch (err) {
      throw new Error(messageOf(err));
    }
    if (configRef.current !== cfg) {
      if (!configRef.current) {
        setPhase('closed');
        return;
      }
      throw new Error('PIN 已在其他标签页更新，请重试。');
    }
    if (phaseRef.current !== 'manage') return;
    if (!ok) throw new Error('当前 PIN 错误，请重试。');
    const storage = browserStorage();
    if (!storage) throw new Error('浏览器本地存储不可用，无法关闭锁屏。');
    removeLockConfig(storage);
    applyConfig(null);
    removeLockState(storage);
    setAccessIssue('');
    setLockWarning('');
    setFlashInfo('');
    setPhase('closed');
    onNoticeRef.current?.('已关闭工作台锁屏，PIN 配置已从本浏览器移除。');
  }, [applyConfig]);

  if (phase === 'closed' || typeof document === 'undefined') return null;

  return createPortal(
    <LockDialog
      phase={phase}
      warning={phase === 'setup' ? accessIssue : lockWarning}
      info={phase === 'locked' ? flashInfo : ''}
      onCloseSetup={closeSetup}
      onSetup={setupPin}
      onUnlock={unlock}
      onChangePin={changePin}
      onDisablePin={disablePin}
      onManage={openManage}
      onBackToLocked={backToLocked}
    />,
    document.body,
  );
});
