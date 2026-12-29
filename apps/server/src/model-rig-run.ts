// 试绑子进程：减面、蒙皮和动作都在独立进程里算，父进程只负责校验、取消和落盘。
// 标准输入读入原 GLB，标准输出先写一行统计 JSON，再写衍生 GLB；被拒绝时把原因写到标准错误并以 1 退出。
// 也可单独运行：node --import tsx apps/server/src/model-rig-run.ts <输入.glb> <输出.glb>
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { MeshoptSimplifier } from 'meshoptimizer';
import { rigHumanoid, RigError } from '../../../engines/rig/index.js';
import type { Decimate } from '../../../engines/rig/rig.js';

/** 减面交给 meshoptimizer，engines/rig 自己不依赖它。法线和贴图坐标跟位置一起计入误差，脸部由 lock 锁住不动。 */
export const decimate: Decimate = async (mesh, lock, budget) => {
  await MeshoptSimplifier.ready;
  const value = new Float32Array(mesh.position.length / 3 * 5);
  for (let i = 0; i < value.length / 5; i++) {
    value.set(mesh.normal.subarray(3 * i, 3 * i + 3), 5 * i);
    if (mesh.uv) value.set(mesh.uv.subarray(2 * i, 2 * i + 2), 5 * i + 3);
  }
  return MeshoptSimplifier.simplifyWithAttributes(mesh.index, mesh.position, 3, value, 5, [.14, .14, .14, .48, .48], lock, 3 * budget, .009, [])[0];
};

async function main() {
  try {
    const [from, to] = process.argv.slice(2);
    const chunks: Buffer[] = [];
    if (from) chunks.push(await readFile(from));
    else for await (const chunk of process.stdin) chunks.push(chunk);
    const { glb, ...stats } = await rigHumanoid(Buffer.concat(chunks), { decimate });
    const line = JSON.stringify(stats) + '\n';
    if (to) {
      await writeFile(to, glb);
      process.stdout.write(line);
    } else process.stdout.write(Buffer.concat([Buffer.from(line), glb]));
  } catch (err) {
    // 只有引擎给出的拒绝原因可以回给网页；其余异常留在本机日志，网页只看到笼统提示。
    const known = err instanceof RigError;
    if (!known) console.error(err);
    const error = err instanceof RigError ? { code: err.code, message: err.message } : { code: 'RIG_FAILED', message: '试绑失败，请稍后重试。' };
    process.stderr.write(JSON.stringify({ error }) + '\n');
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
