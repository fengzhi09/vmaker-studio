import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { pipeline } from 'node:stream/promises';

interface ProcessSpec {
  command: string;
  args: string[];
  label: string;
  env?: NodeJS.ProcessEnv;
  fatalOutput?: RegExp;
}

// 用独立进程组，取消时一起停止编译器子进程和虚拟显示服务。
export async function run(cwd: string, specs: ProcessSpec[], signal: AbortSignal, timeout: number) {
  signal.throwIfAborted();
  const children: ChildProcessWithoutNullStreams[] = [];
  const tasks: Promise<void>[] = [];
  let failure: Error | undefined;
  let forceStop: NodeJS.Timeout | undefined;
  const closed = new Set<ChildProcessWithoutNullStreams>();
  function terminate(kill: NodeJS.Signals) {
    for (const child of children) {
      if (!child.pid || closed.has(child)) continue;
      try {
        process.kill(-child.pid, kill);
      } catch {
        child.kill(kill);
      }
    }
  }
  function stop(reason: Error) {
    if (failure) return;
    failure = reason;
    // Xvfb 收到 TERM 后会释放显示号和套接字，进程组无响应才强制结束。
    terminate('SIGTERM');
    forceStop = setTimeout(() => terminate('SIGKILL'), 1500);
  }
  const abort = () => stop(new DOMException('三维渲染已取消', 'AbortError'));
  const timer = setTimeout(() => stop(new Error('三维渲染超时')), timeout);
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (const { command, args, label, env, fatalOutput } of specs) {
      const child = spawn(command, args, { cwd, env, detached: true, shell: false, stdio: 'pipe' });
      children.push(child);
      let detail = '';
      const capture = (data: Buffer) => {
        detail = (detail + data).slice(-4096);
        if (fatalOutput?.test(detail)) stop(new Error(`${label}失败，请检查工程脚本与资源`, { cause: detail }));
      };
      child.stderr.on('data', capture);
      // xvfb-run 合并了子进程的标准输出和错误流，管道前段的 RGB 数据则不能消费。
      if (children.length === specs.length) child.stdout.on('data', capture);
      child.on('error', error => stop(new Error(`${label}启动失败`, { cause: error })));
      tasks.push(new Promise<void>(resolve => {
        child.once('close', code => {
          closed.add(child);
          if (code !== 0) stop(new Error(`${label}失败，退出码 ${code}`, { cause: detail }));
          resolve();
        });
      }));
      if (children.length === 1) child.stdin.end();
      else tasks.push(pipeline(children[children.length - 2].stdout, child.stdin).catch(error => {
        stop(new Error('三维渲染与编码管道中断', { cause: error }));
      }));
    }
  } catch (error) {
    stop(new Error('启动三维渲染失败', { cause: error }));
  } finally {
    await Promise.all(tasks);
    signal.removeEventListener('abort', abort);
    clearTimeout(timer);
    clearTimeout(forceStop);
  }
  if (failure) throw failure;
}
