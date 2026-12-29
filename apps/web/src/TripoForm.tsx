import { useEffect, useId, useRef, useState } from 'react';
import {
  MAX_TRIPO_PROMPT, ModelSpecSchema, TripoBalanceSchema, TripoCreatedSchema, TripoRegionSchema,
  TripoTaskIdSchema, TripoTaskSchema, TripoTransportSchema, type ModelSpec, type TripoBalance,
  type TripoDownload, type TripoRegion, type TripoStatus, type TripoTask, type TripoTransport,
} from '@vmaker/shared';
import { errorText, useNativeDialog } from './projectUtils';
import { rpc } from './rpc';
import './TripoForm.css';

const regions = { ov: '国际', cn: '中国大陆' };
const states: Record<TripoTask['status'], string> = {
  queued: '排队中', pending: '等待中', running: '生成中', processing: '处理中', success: '生成成功',
  failed: '生成失败', cancelled: '任务已取消', banned: '任务被拒绝', expired: '任务已过期',
};
type Connection = { region: TripoRegion; transport: TripoTransport };
type Phase = 'idle' | 'balance' | 'confirm' | 'create' | 'query' | 'download' | 'paused';

const storageKey = 'vmaker.v5.tripo.';
function read(key: string) {
  try {
    return localStorage.getItem(storageKey + key);
  } catch {
    return null;
  }
}

function remember(key: string, value: string) {
  try {
    localStorage.setItem(storageKey + key, value);
    return true;
  } catch {
    return false;
  }
}

function lastTask(region: TripoRegion) {
  return TripoTaskIdSchema.safeParse(read('task.' + region)).data ?? '';
}

function ConfirmGeneration({ creating, confirm, cancel, connection }: {
  creating: boolean; confirm(): void; cancel(): void; connection: Connection;
}) {
  const dialog = useNativeDialog(cancel);
  const id = useId();
  return <dialog ref={dialog} aria-labelledby={id} aria-describedby={id + 'fee'}
    onCancel={ev => { if (creating) ev.preventDefault(); }}>
    <h1 id={id}>用 Tripo AI 生成模型？</h1>
    <p id={id + 'fee'}>将通过 {connection.transport.toUpperCase()} 向 Tripo {regions[connection.region]}站发送描述。每次生成都会消耗 Tripo 积分，停止查询或关闭窗口不会取消生成。</p>
    <footer>
      <button type="button" className="minor" autoFocus disabled={creating} onClick={() => dialog.current?.close()}>取消</button>
      <button type="button" className="primary" disabled={creating} onClick={confirm}>
        {creating ? '正在提交…' : '确认消耗积分'}
      </button>
    </footer>
  </dialog>;
}

function waitForNextQuery(signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(finish, 5000);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

export function TripoForm({ close, preview }: {
  close(): void; preview(result: { model: ModelSpec; name: string; taskId: string; credits?: number }): void;
}) {
  const id = useId();
  const [status, setStatus] = useState<TripoStatus>();
  const [refresh, check] = useState(0);
  const [region, setRegion] = useState<TripoRegion>('ov');
  const [transport, setTransport] = useState(() => TripoTransportSchema.safeParse(read('transport')).data ?? 'cli');
  const [balance, setBalance] = useState<TripoBalance | 'verified' | 'rejected'>();
  const [mode, setMode] = useState<'prompt' | 'task'>('prompt');
  const [prompt, describe] = useState('');
  const [taskId, setTaskId] = useState('');
  const [phase, setPhase] = useState<Phase>('idle');
  const [task, setTask] = useState<TripoTask>();
  const [error, setError] = useState('');
  const [invalid, setInvalid] = useState('');
  const [unsavedId, setUnsavedId] = useState('');
  const controller = useRef<AbortController | null>(null);
  const connection = { region, transport };
  const querying = phase === 'query' || phase === 'download';
  const busy = phase !== 'idle' && phase !== 'paused';
  const generating = mode === 'prompt';

  useEffect(() => {
    const request = new AbortController();
    setError('');
    setStatus(undefined);
    rpc<TripoStatus>('tripo.status', {}, { signal: request.signal }).then(next => {
      if (request.signal.aborted) return;
      const selected = TripoRegionSchema.safeParse(read('region')).data ?? next.region;
      setRegion(selected);
      setTaskId(lastTask(selected));
      setStatus(next);
    }).catch(err => { if (!request.signal.aborted) setError(errorText(err)); });
    return () => { request.abort(); controller.current?.abort(); };
  }, [refresh]);

  function reset() {
    setError('');
    setInvalid('');
    setTask(undefined);
    setPhase('idle');
  }

  async function follow(params: Connection & { taskId: string }, signal: AbortSignal, name?: string) {
    setPhase('query');
    while (!signal.aborted) {
      const result = TripoTaskSchema.parse(await rpc('tripo.task', params, { signal }));
      if (signal.aborted) return;
      setBalance(previous => previous && previous !== 'rejected' ? previous : 'verified');
      if (result.status === 'success') {
        setTask(result);
        setPhase('download');
        const { src } = await rpc<TripoDownload>('tripo.download', params, { signal });
        if (signal.aborted) return;
        const model = ModelSpecSchema.parse({ base: { src }, parts: [] });
        preview({ model, name: name ?? 'Tripo ' + params.taskId.slice(0, 8), taskId: params.taskId, credits: result.credits });
        return;
      }
      if (!['queued', 'pending', 'running', 'processing'].includes(result.status)) {
        setTask(undefined);
        throw new Error(states[result.status] + '。请在 Tripo 查看任务详情。');
      }
      setTask(result);
      await waitForNextQuery(signal);
    }
  }

  async function run(action: 'balance' | 'create' | 'query') {
    if (!status?.configured || controller.current) return;
    const request = controller.current = new AbortController();
    const { signal } = request;
    setPhase(action);
    setError('');
    let creating = action === 'create';
    try {
      if (action === 'balance') {
        setBalance(undefined);
        setBalance(TripoBalanceSchema.parse(await rpc('tripo.balance', connection, { signal })));
        return;
      }
      if (action === 'query') {
        await follow({ ...connection, taskId: taskId.trim() }, signal);
        return;
      }
      setBalance(undefined);
      const text = prompt.trim();
      const next = TripoCreatedSchema.parse(await rpc('tripo.create', { ...connection, prompt: text }, { signal }));
      creating = false;
      setMode('task');
      setTaskId(next.taskId);
      setUnsavedId(remember('task.' + region, next.taskId) ? '' : next.taskId);
      await follow({ ...connection, taskId: next.taskId }, signal, Array.from(text.replace(/\s+/g, ' ')).slice(0, 14).join(''));
    } catch (err) {
      if (signal.aborted) return;
      const code = err instanceof Error && 'code' in err ? err.code : undefined;
      if (code === 'TRIPO_AUTH') {
        setBalance('rejected');
        return;
      }
      setError(creating && !code ? '未收到任务 ID，请先在 Tripo 核对任务记录，避免重复扣费。' : errorText(err));
    } finally {
      controller.current = null;
      setPhase(signal.aborted || (action === 'balance' && phase === 'paused') ? 'paused' : 'idle');
    }
  }

  function submit(form: HTMLFormElement) {
    if (busy || !status?.configured) return;
    if (generating ? !prompt.trim() || prompt.includes('\0') : !TripoTaskIdSchema.safeParse(taskId.trim()).success) {
      setInvalid(generating ? '请输入有效的模型描述。' : '任务 ID 须以字母或数字开头，只能包含字母、数字、下划线和连字符。');
      form.querySelector<HTMLElement>('textarea, input[type=text]')?.focus();
      return;
    }
    reset();
    if (generating) setPhase('confirm');
    else void run('query');
  }

  if (!status?.configured) return <div className="tripoForm">
    {error ? <p role="alert">{error}</p> : status ? <>
      <strong>未配置 Tripo API Key</strong>
      <p>在启动 vmaker 的环境中设置 <code>TRIPO_API_KEY</code>，再重启服务。</p>
      <p>使用默认数据目录时，也可在 <code>~/.bashrc</code> 中直接写入 <code>export TRIPO_API_KEY=…</code>，再点「重新检测」。服务已有的环境变量优先。</p>
    </> : <p role="status">正在检测 Tripo 配置…</p>}
    <footer>
      <button type="button" onClick={close}>取消</button>
      {(status || error) && <button type="button" className="minor" onClick={() => check(refresh + 1)}>重新检测</button>}
    </footer>
  </div>;

  const fieldProps = {
    required: true, 'aria-invalid': !!invalid, 'aria-describedby': id + 'hint' + (invalid ? ' ' + id + 'invalid' : ''),
    onInvalid: () => setInvalid(generating ? '请输入模型描述。' : '请输入任务 ID。'),
  };
  return <>
    <form className="tripoForm" aria-label="Tripo AI" onSubmit={ev => { ev.preventDefault(); submit(ev.currentTarget); }}>
      <div className="modelActions">
        <small>已读取 {status.source === 'bashrc' ? '~/.bashrc 中的' : '环境变量'} <code>TRIPO_API_KEY</code></small>
        <button type="button" className="assetPick" disabled={busy} onClick={() => void run('balance')}>
          {phase === 'balance' ? '查询中…' : '查询余额'}
        </button>
      </div>
      {balance === 'rejected' ? <p role="alert">认证失败，请核对账户区域和 API Key。{status.source === 'bashrc'
        ? '更新 ~/.bashrc 中的 TRIPO_API_KEY 后，再查余额。' : '更新环境变量后请重启服务，再查余额。'}</p>
        : <div role="status">{!balance ? <small>API Key 待验证。查询余额可验证当前账户。</small>
          : balance === 'verified' ? '账户验证通过' : `余额验证通过 · 可用 ${balance.balance} 积分 · 冻结 ${balance.frozen} 积分`}</div>}
      <div className="tripoSettings">
        <label htmlFor={id + 'region'}>账户区域
          <select id={id + 'region'} name="region" value={region} disabled={busy} onChange={ev => {
            const next = TripoRegionSchema.parse(ev.target.value);
            reset();
            setRegion(next);
            remember('region', next);
            setTaskId(lastTask(next));
            setBalance(undefined);
          }}>
            <option value="ov">国际 · OV</option><option value="cn">中国大陆 · CN</option>
          </select>
        </label>
        <label htmlFor={id + 'transport'}>连接方式
          <select id={id + 'transport'} name="transport" value={transport} disabled={busy} onChange={ev => {
            const next = TripoTransportSchema.parse(ev.target.value);
            reset();
            setTransport(next);
            remember('transport', next);
            setBalance(undefined);
          }}>
            <option value="cli">CLI</option><option value="mcp">MCP</option>
          </select>
        </label>
      </div>
      <div className="assetKinds" role="group" aria-label="模型来源">
        <button type="button" aria-pressed={generating} disabled={busy} onClick={() => { reset(); setMode('prompt'); }}>描述生成</button>
        <button type="button" aria-pressed={!generating} disabled={busy} onClick={() => { reset(); setMode('task'); }}>已有任务</button>
      </div>
      {generating ? <label htmlFor={id + 'prompt'}>模型描述（必填）
        <textarea id={id + 'prompt'} name="prompt" {...fieldProps} rows={4} maxLength={MAX_TRIPO_PROMPT} disabled={busy}
          value={prompt} placeholder="例如，一盏黄铜底座、墨绿色玻璃灯罩的台灯" onChange={ev => { reset(); describe(ev.target.value); }} />
      </label> : <label htmlFor={id + 'task'}>Tripo 任务 ID（必填）
        <input id={id + 'task'} name="taskId" type="text" {...fieldProps} readOnly={busy} maxLength={128}
          autoCapitalize="none" autoCorrect="off" spellCheck={false} value={taskId} onChange={ev => { reset(); setTaskId(ev.target.value); }} />
      </label>}
      {invalid && <p id={id + 'invalid'} role="alert">{invalid}</p>}
      <small id={id + 'hint'}>{generating ? prompt.length + ' / ' + MAX_TRIPO_PROMPT + ' · 每次生成都会消耗 Tripo 积分。'
        : '仅查询进度，成功后取回 GLB。停止查询不会取消生成。'}</small>
      {unsavedId && <p role="alert">浏览器无法保存任务记录，关闭前请复制任务 ID <code>{unsavedId}</code>。</p>}
      <div role="status">{task && <span>{states[task.status]} · {task.progress}%{task.credits !== undefined && ' · ' + task.credits + ' 积分'}</span>}
        {phase === 'paused' && ' 已停止查询'}{phase === 'download' && ' 正在取回 GLB…'}
      </div>
      {querying && <progress aria-label="Tripo 任务进度" max={100} value={task?.progress} />}
      {error && <p role="alert">{error}</p>}
      <footer>
        <button type="button" onClick={close}>关闭</button>
        {querying ? <button key="stop" type="button" className="minor" onClick={ev => {
          ev.preventDefault();
          controller.current?.abort();
        }}>停止查询</button>
          : <button key="submit" type="submit" className="primary" disabled={busy} aria-haspopup={generating ? 'dialog' : undefined}>
            {generating ? '生成模型' : phase === 'paused' ? '继续查询' : '取回模型'}
          </button>}
      </footer>
    </form>
    {(phase === 'confirm' || phase === 'create') && <ConfirmGeneration connection={connection} creating={phase === 'create'}
      cancel={() => setPhase('idle')} confirm={() => void run('create')} />}
  </>;
}
