type RpcError = Error & { code?: string };

export type RenderProgress = {
  phase?: string;
  pass?: string;
  done?: number;
  total?: number;
};

type RpcOptions = {
  signal?: AbortSignal;
  onProgress?: (done: number, total: number) => void;
  onRenderProgress?: (progress: RenderProgress) => void;
  /** 本机渲染排队状态：正整数为等待位次，null 表示已开始执行。 */
  onQueue?: (position: number | null) => void;
};

function abortError(): Error {
  const err = new Error('请求已取消');
  err.name = 'AbortError';
  return err;
}

function requestId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function rpc<T>(method: string, params: object, opts: RpcOptions = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const { signal, onProgress, onRenderProgress, onQueue } = opts;
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    if (typeof WebSocket === 'undefined' || typeof location === 'undefined') {
      reject(new Error('当前环境不支持 WebSocket，无法连接服务'));
      return;
    }
    const id = requestId();
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${scheme}//${location.host}/ws`);
    let settled = false;

    const cleanup = () => {
      signal?.removeEventListener('abort', onAbort);
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close();
        } catch {
          /* socket 已不可关闭 */
        }
      }
    };

    const settle = (finish: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      finish();
    };

    const onAbort = () => settle(() => reject(abortError()));
    signal?.addEventListener('abort', onAbort, { once: true });

    ws.onopen = () => {
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        settle(() => reject(new Error(`发送请求失败：${message}`)));
      }
    };

    ws.onmessage = (event: MessageEvent) => {
      if (typeof event.data !== 'string') return;
      let data: unknown;
      try {
        data = JSON.parse(event.data);
      } catch {
        settle(() => reject(new Error('服务端返回了无法解析的消息，请重试')));
        return;
      }
      if (!data || typeof data !== 'object') return;
      const msg = data as Record<string, unknown>;
      if (msg.event === 'render.queued' && msg.id === id) {
        const position = typeof msg.position === 'number' && Number.isFinite(msg.position) && msg.position > 0
          ? Math.floor(msg.position)
          : null;
        if (position !== null) onQueue?.(position);
        return;
      }
      if (msg.event === 'render.started' && msg.id === id) {
        onQueue?.(null);
        return;
      }
      if (msg.event === 'render.progress' && msg.id === id) {
        const done = typeof msg.done === 'number' && Number.isFinite(msg.done) ? Math.max(0, msg.done) : undefined;
        const total = typeof msg.total === 'number' && Number.isFinite(msg.total) ? Math.max(0, msg.total) : undefined;
        if (done !== undefined && total !== undefined) onProgress?.(done, total);
        onRenderProgress?.({
          ...(typeof msg.phase === 'string' && { phase: msg.phase }),
          ...(typeof msg.pass === 'string' && { pass: msg.pass }),
          ...(done !== undefined && { done }),
          ...(total !== undefined && { total }),
        });
        return;
      }
      if (msg.id !== id) return;
      if (msg.ok === true) {
        settle(() => resolve(msg.result as T));
        return;
      }
      const raw = msg.error as { code?: unknown; message?: unknown } | undefined;
      const message =
        typeof raw?.message === 'string' && raw.message.trim() ? raw.message : '请求失败，请稍后重试';
      const err: RpcError = new Error(message);
      if (typeof raw?.code === 'string') err.code = raw.code;
      settle(() => reject(err));
    };

    ws.onerror = () => {
      /* 浏览器随后触发 close，由 onclose 统一给出中文提示 */
    };

    ws.onclose = () => {
      settle(() => reject(new Error('与服务端的连接已断开，请检查服务后重试')));
    };
  });
}
