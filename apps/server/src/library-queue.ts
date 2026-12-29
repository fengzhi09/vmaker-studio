// 同一台机器可以有多个路由实例。版本检查和原子落盘共享队列，不同资源库互不阻塞。
const pending = new Map<string, Promise<void>>();

export async function queueLibrary<T>(file: string, run: () => Promise<T>): Promise<T> {
  const operation = (pending.get(file) ?? Promise.resolve()).then(run);
  const tail = operation.then(() => undefined, () => undefined);
  pending.set(file, tail);
  try {
    return await operation;
  } finally {
    if (pending.get(file) === tail) pending.delete(file);
  }
}
