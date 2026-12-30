import { randomUUID } from 'node:crypto';

const TOKEN_RE = /^sk-vmk-[0-9a-f]{16}$/;
const RPC_TIMEOUT_MS = 120_000;
const RENDER_METHOD = 'media.render.mp4';
const CANCEL_METHOD = 'media.render.cancel';

function codedError(code, message, name = 'Error') {
  const error = new Error(message);
  error.name = name;
  error.code = code;
  return error;
}

function resolvePort() {
  const raw = process.env.VMAKER_V5_PORT?.trim();
  if (!raw) return 5288;
  if (!/^\d+$/.test(raw)) throw codedError('INVALID_PORT', 'VMAKER_V5_PORT 不是有效端口');
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw codedError('INVALID_PORT', 'VMAKER_V5_PORT 不是有效端口');
  }
  return port;
}

function resolveToken() {
  const token = process.env.VMAKER_MCP_TOKEN;
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) {
    throw codedError('UNAUTHORIZED', 'MCP 令牌无效或已失效');
  }
  return token;
}

export function createContext(signal = undefined, onProgress = undefined) {
  const port = resolvePort();
  const token = resolveToken();
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/mcp/ws`;
  const progress = typeof onProgress === 'function' ? onProgress : null;

  function rpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(codedError('CANCELLED', '操作已取消', 'AbortError'));
        return;
      }
      if (typeof WebSocket !== 'function') {
        reject(codedError('UNAVAILABLE', 'MCP 通道不可用'));
        return;
      }
      const requestId = randomUUID();
      const isRender = method === RENDER_METHOD;
      let socket = null;
      let settled = false;
      let sent = false;
      let timer = null;
      let detachAbort = () => {};

      function detach() {
        if (!socket) return;
        socket.removeEventListener('open', onOpen);
        socket.removeEventListener('message', onMessage);
        socket.removeEventListener('error', onError);
        socket.removeEventListener('close', onClose);
      }

      function finish(error, result) {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        detachAbort();
        if (error && isRender && sent && socket && socket.readyState === 1) {
          try {
            socket.send(JSON.stringify({
              id: randomUUID(),
              method: CANCEL_METHOD,
              params: { requestId },
              token,
            }));
          } catch {
            // 连接已断开时取消失败无需覆盖原始错误
          }
        }
        detach();
        if (socket) {
          try {
            socket.close();
          } catch {
            // 清理连接失败不覆盖已确定的结果或原始错误
          }
        }
        if (error) reject(error);
        else resolve(result);
      }

      function onOpen() {
        if (settled) return;
        try {
          sent = true;
          socket.send(JSON.stringify({ id: requestId, method, params: params ?? {}, token }));
        } catch {
          finish(codedError('UNAVAILABLE', 'MCP 通道连接失败'));
        }
      }

      function onMessage(event) {
        if (settled) return;
        let frame;
        try {
          const raw = typeof event.data === 'string' ? event.data : String(event.data);
          frame = JSON.parse(raw);
        } catch {
          return;
        }
        if (!frame || typeof frame !== 'object' || frame.id !== requestId) return;
        if (typeof frame.event === 'string') {
          if (frame.event === 'render.progress' && progress) {
            try {
              progress(frame.done, frame.total);
            } catch {
              // 进度回调异常不影响请求结果
            }
          }
          return;
        }
        if (frame.ok === true) {
          finish(null, frame.result);
          return;
        }
        if (frame.ok === false) {
          const info = frame.error && typeof frame.error === 'object' ? frame.error : {};
          const code = typeof info.code === 'string' && info.code ? info.code : 'RPC_ERROR';
          const message = typeof info.message === 'string' && info.message ? info.message : 'MCP 请求失败';
          finish(codedError(code, message));
        }
      }

      function onError() {
        finish(codedError('UNAVAILABLE', 'MCP 通道连接失败'));
      }

      function onClose() {
        finish(codedError('UNAVAILABLE', 'MCP 通道已关闭'));
      }

      try {
        socket = new WebSocket(wsUrl);
      } catch {
        finish(codedError('UNAVAILABLE', 'MCP 通道连接失败'));
        return;
      }
      socket.addEventListener('open', onOpen);
      socket.addEventListener('message', onMessage);
      socket.addEventListener('error', onError);
      socket.addEventListener('close', onClose);

      if (signal) {
        const onAbort = () => finish(codedError('CANCELLED', '操作已取消', 'AbortError'));
        signal.addEventListener('abort', onAbort, { once: true });
        detachAbort = () => signal.removeEventListener('abort', onAbort);
      }
      timer = setTimeout(() => finish(codedError('TIMEOUT', 'MCP 请求超时')), RPC_TIMEOUT_MS);
    });
  }

  return { base, signal, rpc };
}
