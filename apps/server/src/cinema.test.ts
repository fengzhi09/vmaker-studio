import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { type Camera } from '@vmaker/shared';
import { drawFrame, parseProgram } from './animation/program.js';
import { dispatchAI } from './assets.js';
import { ensureMediaDir, sha256Hex } from './media-files.js';
import { V5_MODELS } from './provider-targets.js';

const program = 'shot 1\ndock\nlight 0.5\nlet x = -1+t\nyoung x .54 2 0\ncam x 1.5 6-t x 1.5 2 32 4';

test('摄影控制作用在渲染器命令上，固定机位不跟人，缓推保留跟随与头顶空间', () => {
  const frame = (camera: Camera, i: number) => drawFrame(parseProgram(program, 1, camera)[0], i, 31);
  const lens = (camera: Camera, i: number) => frame(camera,i).split('\n').find(line => line.startsWith('orbit '))!.split(' ').slice(1).map(Number);
  assert.equal(frame({},15), drawFrame(parseProgram(program,1)[0],15,31));
  assert.deepEqual(lens({ move: '固定' },30), lens({ move: '固定' },0));
  assert.match(frame({ move: '固定' },30), /actor 4 0 0.54/);
  const camera: Camera = { framing:'中景', move:'缓推', angle:'平视', focus:'浅焦', light:'晨雾侧光' };
  const current = lens(camera,30);
  assert.ok(current[5] < lens(camera,0)[5]);
  assert.equal(current[0], 0);
  assert.equal(current[4], 0);
  assert.ok(current[5] * Math.tan(current[6] * Math.PI / 360) > 0.8);
  assert.ok(current[7] > lens({focus:'深焦'},30)[7]);
  assert.equal(frame(camera,30).split('\n').filter(s => s.startsWith('light ')).length,1);
  assert.notEqual(frame(camera,30),frame({...camera, light:'夕阳逆光'},30));
});

test('H3 参考图仅上传本地摘要匹配的 JPEG，不接受任意网址、符号链接和损坏文件，也不重试', async t => {
  const home = await mkdtemp(join(tmpdir(), 'cinema-'));
  const dir = await ensureMediaDir(home);
  const model = V5_MODELS.image;
  const original = globalThis.fetch;
  t.after(async () => {
    globalThis.fetch = original;
    await rm(home, { recursive:true, force:true });
  });
  await writeFile(join(home, 'music-settings.json'), JSON.stringify({
    revision: 1, provider: 'mcode', profiles: {}, minimaxKey: 'synthetic',
  }));
  const calls: {url:string; body:Record<string,unknown>}[] = [];
  globalThis.fetch = async (url, init) => {
    calls.push({url:String(url),body:JSON.parse(String(init?.body))});
    return new Response('',{status:429});
  };
  const request = (reference?: string) => dispatchAI('media.image.generate',{ prompt:'晨雾', reference },home,new AbortController().signal);
  const bytes = Buffer.from([0xff,0xd8,0xff,0xe0,0x12,0xff,0xd9]);
  const reference = sha256Hex(bytes);
  const file = join(dir, reference+'.jpg');
  await writeFile(file,bytes);
  await writeFile(join(dir, 'b'.repeat(64)+'.jpg'),bytes);
  await symlink(file,join(dir,'c'.repeat(64)+'.jpg'));
  for (const id of ['https://example.net','a'.repeat(64),'b'.repeat(64),'c'.repeat(64)]) await assert.rejects(request(id),/参考图/);
  assert.equal(calls.length,0);
  await assert.rejects(request(reference),/429/);
  await assert.rejects(request(),/429/);
  assert.equal(calls.length,2);
  assert.equal(calls[0].url, 'https://api.minimaxi.com/v1/images/edits');
  assert.deepEqual(calls[0].body.images,[{image_url:'data:image/jpeg;base64,'+bytes.toString('base64')}]);
  assert.equal(calls[0].body.model, model);
  assert.equal(calls[1].url, 'https://api.minimaxi.com/v1/images/generations');
  assert.equal(calls[1].body.images,undefined);
});
