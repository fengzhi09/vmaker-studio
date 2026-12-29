import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { mcodeChat, mcodeImage, mcodeInstalled, mcodeVoice } from './mcode-provider.js';

const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0]);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const mp3 = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x24, 0, 0, 0]), Buffer.from('WAVEfmt ')]);
const badImage = Buffer.from('<html>not image</html>');

function flag(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function section(stdin: string, name: string): string | undefined {
  const match = new RegExp('=== ' + name + ' ?开始 ===\\n([\\s\\S]*?)\\n=== ' + name + ' ?结束 ===').exec(stdin);
  return match?.[1];
}

async function fixture(t: TestContext) {
  const parent = join(tmpdir(), 'mcode-provider-tests');
  await mkdir(parent, { recursive: true });
  const home = await mkdtemp(join(parent, 'mock-'));
  const original = {
    HOME: process.env.HOME, PATH: process.env.PATH,
    MINIMAX_CN_API_KEY: process.env.MINIMAX_CN_API_KEY, MINIMAX_API_KEY: process.env.MINIMAX_API_KEY,
  };
  process.env.HOME = home;
  process.env.PATH = '';
  process.env.MINIMAX_CN_API_KEY = 'sk-host-isolation-sentinel-cn-123457';
  process.env.MINIMAX_API_KEY = 'sk-host-isolation-sentinel-123456';
  t.after(async () => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  assert.equal(homedir(), home);
  assert.equal(await mcodeInstalled(), false);
  const bin = join(home, '.minimax-code', 'bin');
  await mkdir(bin, { recursive: true });
  const host = join(bin, 'mcode');
  await writeFile(host, [
    '#!/bin/sh',
    'node -e \'const fs=require("fs");fs.writeFileSync(process.env.HOME+"/host.args",JSON.stringify(process.argv.slice(1)))\' "$@"',
    'cat > "$HOME/host.stdin"',
    '[ -z "$MINIMAX_CN_API_KEY" ] || exit 1',
    '[ -z "$MINIMAX_API_KEY" ] || exit 1',
    'if [ -f run.mjs ]; then',
    '  if [ "$(cat "$HOME/mode")" = cancel ]; then',
    '    exec setsid --wait node --import "$HOME/mock.mjs" run.mjs',
    '  fi',
    '  node --import "$HOME/mock.mjs" run.mjs',
    '  node --import "$HOME/mock.mjs" run.mjs',
    '  status=$?',
    'else',
    '  node "$HOME/mock-chat.mjs" "$@"',
    '  status=$?',
    'fi',
    "echo 'https://secret.invalid/host' >&2",
    'exit "$status"',
  ].join('\n') + '\n', { mode: 0o700 });
  await writeFile(join(bin, 'mcode-tools'), [
    '#!/usr/bin/env node',
    "import fs from 'node:fs';",
    'const args = process.argv.slice(2);',
    'const home = process.env.HOME;',
    "const mode = fs.readFileSync(home + '/mode', 'utf8').trim();",
    'const record = { args };',
    "if (args[0] === 'connector') {",
    "  record.argsFile = JSON.parse(fs.readFileSync(args[args.length - 1], 'utf8'));",
    "  record.requestMode = fs.statSync('request.json').mode & 0o777;",
    '  record.argsMode = fs.statSync(args[args.length - 1]).mode & 0o777;',
    '}',
    "fs.appendFileSync(home + '/calls', JSON.stringify(record) + '\\n');",
    "if (args[0] === 'upload-temp-url') {",
    "  if (mode === 'upload-fail') {",
    "    console.error('permission denied https://secret.invalid/token');",
    '    process.exit(1);',
    '  }',
    "  console.log(JSON.stringify({ temp_url: 'https://secret.invalid/upload/' + args[1] }));",
    "} else if (args[0] === 'connector') {",
    "  if (mode === 'cancel') {",
    "    setTimeout(() => fs.writeFileSync(home + '/orphan', ''), 400);",
    "  } else if (mode === 'quota') {",
    "    console.error('quota exceeded https://secret.invalid/token');",
    '    process.exit(1);',
    "  } else if (mode === 'empty') {",
    "    console.log(JSON.stringify({ success_items: [], message: 'none' }));",
    "  } else if (args[2] === 'connector__matrix__synthesize_speech') {",
    "    console.log(JSON.stringify({ node_id: 'speech-1', file_name: 'a.mp3' }));",
    '  } else {',
    "    console.log(JSON.stringify({ content: [{ text: JSON.stringify({ success_items: [{ node_id: 'image-1', file_name: 'a.jpeg' }] }) }] }));",
    '  }',
    '} else {',
    "  const download_url = mode === 'insecure' ? 'http://secret.invalid/asset' : 'https://secret.invalid/asset';",
    '  console.log(JSON.stringify({ node_id: args[1], download_url }));',
    '}',
  ].join('\n') + '\n', { mode: 0o700 });
  await writeFile(join(home, 'mock.mjs'), [
    "import { readFileSync } from 'node:fs';",
    'globalThis.fetch = async (url, init) => {',
    "  if (String(url) !== 'https://secret.invalid/asset' || init.redirect !== 'error') throw new Error(String(url));",
    "  const mode = readFileSync(process.env.HOME + '/mode', 'utf8').trim();",
    "  const request = JSON.parse(readFileSync('request.json', 'utf8'));",
    "  const data = mode === 'badimage'",
    "    ? readFileSync(process.env.HOME + '/bad.bin')",
    "    : mode === 'wav'",
    "      ? readFileSync(process.env.HOME + '/sound.wav')",
    "      : readFileSync(process.env.HOME + (request.kind === 'image' ? '/image.bin' : '/sound.mp3'));",
    "  const size = mode === 'oversize' ? 70_000_000 : data.length;",
    "  return new Response(mode === 'partial' ? data.subarray(0, 8) : data, { headers: { 'content-length': String(size) } });",
    '};',
  ].join('\n') + '\n');
  await writeFile(join(home, 'mock-chat.mjs'), [
    "import fs from 'node:fs';",
    "import { spawn } from 'node:child_process';",
    "import { setTimeout as wait } from 'node:timers/promises';",
    'const args = process.argv.slice(2);',
    'const home = process.env.HOME;',
    "const mode = fs.readFileSync(home + '/mode', 'utf8').trim();",
    "const answerFile = args[args.indexOf('-o') + 1];",
    "const modelIndex = args.indexOf('--model');",
    "const modelId = modelIndex >= 0 ? args[modelIndex + 1].split('/').pop() : '';",
    'const files = [];',
    "for (let i = 0; i < args.length; i++) if (args[i] === '--file') files.push(args[i + 1]);",
    'const metas = files.map(file => {',
    '  const info = fs.statSync(file);',
    "  return { file, mode: info.mode & 0o777, base64: fs.readFileSync(file).toString('base64') };",
    '});',
    "fs.writeFileSync(home + '/chat.files', JSON.stringify(files));",
    "fs.writeFileSync(home + '/chat.filesMeta', JSON.stringify(metas));",
    'function receipt(extra) {',
    '  return JSON.stringify({',
    "    schemaVersion: 1, type: 'exec.result', status: 'succeeded', output: '回答原文',",
    "    requestedModel: { providerId: 'minimax', modelId },",
    "    model: { providerId: 'minimax_api', modelId },",
    '    usage: { inputTokens: 1431, outputTokens: 7, cacheReadTokens: 128, totalTokens: 1566 },',
    '    usageIncomplete: false,',
    '    ...extra,',
    '  });',
    '}',
    "if (mode === 'fail') process.exit(1);",
    "if (mode === 'cancel') {",
    "  const child = spawn(process.execPath, [home + '/orphan.mjs'], { stdio: 'ignore' });",
    "  fs.writeFileSync(home + '/started', String(child.pid));",
    '  await wait(60_000);',
    '  process.exit(0);',
    '}',
    "if (mode === 'fail-answer') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    '  process.exit(2);',
    '}',
    "if (mode === 'receipt-failed') {",
    "  fs.writeFileSync(answerFile, '不应返回', { mode: 0o600 });",
    "  console.log(JSON.stringify({ type: 'exec.result', status: 'failed', output: 'https://secret.invalid/stdout', model: { providerId: 'minimax_api', modelId }, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } }));",
    '  process.exit(0);',
    '}',
    "if (mode === 'receipt-mismatch') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    "  console.log(receipt({ model: { providerId: 'minimax_api', modelId: 'MiniMax-Other' } }));",
    '  process.exit(0);',
    '}',
    "if (mode === 'receipt-partial') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    "  console.log(JSON.stringify({ type: 'exec.result', status: 'succeeded', model: { providerId: 'minimax_api', modelId }, usage: { inputTokens: 50 } }));",
    '  process.exit(0);',
    '}',
    "if (mode === 'receipt-incomplete') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    "  console.log(JSON.stringify({ type: 'exec.result', status: 'succeeded', model: { providerId: 'minimax_api', modelId }, usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 20, totalTokens: 125 }, usageIncomplete: true }));",
    '  process.exit(0);',
    '}',
    "if (mode === 'receipt-requested-mismatch') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    "  console.log(JSON.stringify({ type: 'exec.result', status: 'succeeded', requestedModel: { providerId: 'minimax', modelId: 'MiniMax-Other' }, model: { providerId: 'minimax_api', modelId }, usage: { inputTokens: 10, outputTokens: 1, totalTokens: 11 } }));",
    '  process.exit(0);',
    '}',
    "if (mode === 'receipt-nocache') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    "  console.log(JSON.stringify({ type: 'exec.result', status: 'succeeded', model: { providerId: 'minimax_api', modelId }, usage: { inputTokens: 1811, outputTokens: 30, totalTokens: 1841 } }));",
    '  process.exit(0);',
    '}',
    "if (mode === 'receipt') {",
    "  fs.writeFileSync(answerFile, '回答原文', { mode: 0o600 });",
    '  console.log(receipt({}));',
    '  process.exit(0);',
    '}',
    "fs.writeFileSync(answerFile, mode === 'tool' ? '{\"action\":\"ok\"}' : '回答原文', { mode: 0o600 });",
  ].join('\n') + '\n');
  await writeFile(join(home, 'orphan.mjs'), [
    "import { writeFileSync } from 'node:fs';",
    "setTimeout(() => writeFileSync(process.env.HOME + '/orphan', ''), 500);",
  ].join('\n') + '\n');
  await writeFile(join(home, 'sound.mp3'), mp3);
  await writeFile(join(home, 'sound.wav'), wav);
  await writeFile(join(home, 'image.bin'), png);
  await writeFile(join(home, 'bad.bin'), badImage);
  const read = async (name: string) => readFile(join(home, name), 'utf8');
  async function reset(mode: string) {
    await writeFile(join(home, 'mode'), mode);
    for (const name of ['host.args', 'host.stdin', 'calls', 'chat.files', 'chat.filesMeta', 'started', 'orphan']) {
      await rm(join(home, name), { force: true });
    }
  }
  async function calls() {
    return (await read('calls')).trim().split('\n').map(line => JSON.parse(line));
  }
  return { home, host, read, reset, calls };
}

test('MCODE 文本把固定提示、系统提示与任务 JSON 分隔后经 STDIN 送入并保留无工具参数', async t => {
  const f = await fixture(t);
  assert.equal(await mcodeInstalled(), true);
  await f.reset('plain');
  const input = { model: 'minimax/MiniMax-M4', system: '你是导演系统提示', data: { title: '标题', instruction: '$(touch hacked)' } };
  assert.deepEqual(await mcodeChat(input, AbortSignal.timeout(10_000)), { answer: '回答原文' });
  const args = JSON.parse(await f.read('host.args'));
  assert.equal(args[0], 'exec');
  const cwd = flag(args, '--cwd');
  assert.ok(cwd);
  assert.equal(flag(args, '--model'), 'minimax/MiniMax-M4');
  assert.equal(flag(args, '--mode'), 'lightweight');
  assert.equal(flag(args, '--advisor'), 'off');
  assert.equal(flag(args, '--timeout'), '300s');
  assert.equal(flag(args, '--max-steps'), '1');
  assert.ok(args.includes('--no-ptc'));
  assert.equal(flag(args, '--input'), '-');
  assert.equal(flag(args, '--output-format'), 'json');
  assert.equal(flag(args, '-o'), join(cwd, 'answer.txt'));
  assert.ok(!args.includes('--system-prompt'));
  assert.ok(!args.includes('--permission'));
  assert.ok(!args.includes('--file'));
  const joined = args.join('\n');
  assert.ok(!joined.includes('$(touch hacked)'));
  assert.ok(!joined.includes('你是导演系统提示'));
  assert.ok(!joined.includes('标题'));
  const stdin = await f.read('host.stdin');
  const fixed = section(stdin, '固定提示');
  assert.ok(fixed);
  assert.match(fixed, /禁止调用任何工具/);
  assert.equal(section(stdin, '任务系统提示'), '你是导演系统提示');
  assert.match(stdin, /=== 固定提示开始 ===[\s\S]*=== 任务系统提示开始 ===[\s\S]*=== 任务输入 JSON 开始 ===/);
  assert.deepEqual(JSON.parse(section(stdin, '任务输入 JSON')!), { data: input.data });
  assert.equal(existsSync(cwd), false);

  await f.reset('tool');
  const toolInput = {
    model: 'MiniMax-M3.1-Flash', system: '角色提示', data: { a: 1 },
    tool: { name: 'update_scene', description: '更新场景', parameters: { type: 'object', properties: { x: { type: 'number' } } } },
  };
  assert.deepEqual(await mcodeChat(toolInput, AbortSignal.timeout(10_000)), { answer: '{"action":"ok"}' });
  const targs = JSON.parse(await f.read('host.args'));
  assert.equal(flag(targs, '--model'), 'minimax/MiniMax-M3.1-Flash');
  const tjoined = targs.join('\n');
  assert.ok(!tjoined.includes('update_scene'));
  assert.ok(!tjoined.includes('properties'));
  assert.ok(!tjoined.includes('"a":1'));
  const tstdin = await f.read('host.stdin');
  const tfixed = section(tstdin, '固定提示');
  assert.ok(tfixed);
  assert.match(tfixed, /update_scene/);
  assert.match(tfixed, /禁止调用任何工具/);
  assert.match(tfixed, /JSON/);
  assert.equal(section(tstdin, '任务系统提示'), '角色提示');
  const tpayload = JSON.parse(section(tstdin, '任务输入 JSON')!);
  assert.equal(tpayload.tool.name, 'update_scene');
});

test('MCODE 文本捕获 JSON 回执，仅回传 succeeded 且模型吻合的 OpenAI usage，拒绝模型不一致与不完整总量', async t => {
  const f = await fixture(t);
  await f.reset('receipt');
  assert.deepEqual(await mcodeChat({ model: 'minimax/MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), {
    answer: '回答原文',
    usage: { prompt_tokens: 1559, completion_tokens: 7, prompt_cache_hit_tokens: 128, total_tokens: 1566 },
  });
  await f.reset('receipt-nocache');
  assert.deepEqual(await mcodeChat({ model: 'MiniMax-M3.1-Flash', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), {
    answer: '回答原文',
    usage: { prompt_tokens: 1811, completion_tokens: 30, total_tokens: 1841 },
  });
  await f.reset('receipt-partial');
  assert.deepEqual(await mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), {
    answer: '回答原文',
    usage: { prompt_tokens: 50 },
  });
  await f.reset('receipt-incomplete');
  assert.deepEqual(await mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), {
    answer: '回答原文',
    usage: { prompt_tokens: 120, completion_tokens: 5, prompt_cache_hit_tokens: 20 },
  });
  await f.reset('receipt-mismatch');
  await assert.rejects(mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), /模型与请求不一致/);
  await f.reset('receipt-requested-mismatch');
  await assert.rejects(mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), /模型与请求不一致/);
  await f.reset('receipt-failed');
  await assert.rejects(mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), err =>
    /未返回有效文本结果/.test(String(err)) && !String(err).includes('secret'));
  await f.reset('fail-answer');
  await assert.rejects(mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), /未返回有效文本结果/);
  await f.reset('fail');
  await assert.rejects(mcodeChat({ model: 'MiniMax-M4', system: 'x', data: { a: 1 } }, AbortSignal.timeout(10_000)), /未返回有效文本结果/);
  await assert.rejects(mcodeChat({ model: 'other/model', system: 'x', data: {} }, AbortSignal.timeout(1000)), /文本模型无效/);
});

test('MCODE 文本把 JPEG base64 写入私有工作目录再 --file，拒绝文件路径并清理', async t => {
  const f = await fixture(t);
  await f.reset('plain');
  const encoded = jpeg.toString('base64');
  assert.deepEqual(await mcodeChat({
    model: 'minimax/MiniMax-M4', system: '审核', data: { prompt: '审图' }, images: [encoded, encoded],
  }, AbortSignal.timeout(10_000)), { answer: '回答原文' });
  const args: string[] = JSON.parse(await f.read('host.args'));
  const cwd = flag(args, '--cwd')!;
  const files = args.filter((value, index) => args[index - 1] === '--file');
  assert.deepEqual(files, [join(cwd, 'image-0.jpg'), join(cwd, 'image-1.jpg')]);
  assert.deepEqual(JSON.parse(await f.read('chat.files')), files);
  for (const item of JSON.parse(await f.read('chat.filesMeta'))) {
    assert.equal(item.mode, 0o600);
    assert.equal(item.base64, encoded);
    assert.equal(dirname(item.file), cwd);
    assert.match(basename(item.file), /^image-\d+\.jpg$/);
  }
  assert.ok(!args.join('\n').includes(encoded));
  assert.equal(existsSync(cwd), false);

  await f.reset('plain');
  const filePath = join(f.home, 'existing.jpg');
  await writeFile(filePath, jpeg);
  await assert.rejects(mcodeChat({
    model: 'MiniMax-M4', system: '审核', data: {}, images: [filePath],
  }, AbortSignal.timeout(1000)), /JPEG base64/);
  assert.equal(existsSync(join(f.home, 'host.args')), false);
  await assert.rejects(mcodeChat({
    model: 'MiniMax-M4', system: '审核', data: {}, images: [png.toString('base64')],
  }, AbortSignal.timeout(1000)), /JPEG base64/);
  await assert.rejects(mcodeChat({
    model: 'MiniMax-M4', system: '审核', data: {}, images: Array(17).fill(encoded),
  }, AbortSignal.timeout(1000)), /数量/);
});

test('MCODE 文本取消终止宿主进程组并清理工作目录', async t => {
  const f = await fixture(t);
  await f.reset('cancel');
  const abort = new AbortController();
  const rejected = assert.rejects(mcodeChat({ model: 'minimax/MiniMax-M4', system: 'x', data: {} }, abort.signal), { name: 'AbortError' });
  for (let i = 0; i < 500 && !existsSync(join(f.home, 'started')); i++) await wait(10);
  assert.ok(existsSync(join(f.home, 'started')));
  abort.abort();
  await rejected;
  const cwd = JSON.parse(await f.read('host.args'))[2];
  assert.equal(existsSync(cwd), false);
  await wait(650);
  assert.ok(!existsSync(join(f.home, 'orphan')));
});

test('MCODE 语音生成复用固定脚本，私有输入，只提交一次并只返回有效 MP3', async t => {
  const f = await fixture(t);
  await f.reset('plain');
  const bytes = await mcodeVoice({ text: '你好 $(echo bad)', voice: 'male-qn-qingse', speed: 1.2 }, AbortSignal.timeout(10_000));
  assert.deepEqual(bytes, mp3);
  const args = JSON.parse(await f.read('host.args'));
  assert.equal(args[0], 'exec');
  const cwd = args[2];
  assert.deepEqual(args.slice(3), [
    '--model', 'minimax/MiniMax-M3.1-Flash', '--advisor', 'off', '--timeout', '600s', '--max-steps', '5', '--input', '-',
  ]);
  assert.equal(existsSync(cwd), false);
  const calls = await f.calls();
  assert.deepEqual(calls.map(item => item.args), [
    ['connector', 'call', 'connector__matrix__synthesize_speech', '--args-file', 'args.json'],
    ['get-asset-url', 'speech-1'],
  ]);
  assert.deepEqual(calls[0].argsFile, { text: '你好 $(echo bad)', voice_id: 'male-qn-qingse', speed: 1.2 });
  assert.equal(JSON.stringify(calls[0].argsFile).includes('model'), false);
  assert.equal(calls[0].requestMode, 0o600);
  assert.equal(calls[0].argsMode, 0o600);
  const instruction = await f.read('host.stdin');
  assert.match(instruction, /node run\.mjs/);
  assert.ok(!instruction.includes('你好'));

  await f.reset('wav');
  await assert.rejects(mcodeVoice({ text: '测试', voice: 'male-qn-qingse', speed: 1 }, AbortSignal.timeout(10_000)), err =>
    /MP3/.test(String(err)) && !String(err).includes('secret'));

  await f.reset('quota');
  await assert.rejects(mcodeVoice({ text: '测试', voice: '', speed: 1 }, AbortSignal.timeout(10_000)), err =>
    /额度/.test(String(err)) && !String(err).includes('secret'));
  assert.equal((await f.calls()).filter(item => item.args[0] === 'connector').length, 1);
  const failures: [string, RegExp][] = [['insecure', /下载/], ['partial', /下载/], ['oversize', /下载/], ['empty', /连接器调用失败/]];
  for (const [mode, pattern] of failures) {
    await f.reset(mode);
    await assert.rejects(mcodeVoice({ text: '测试', voice: 'male-qn-qingse', speed: 1 }, AbortSignal.timeout(10_000)), err =>
      pattern.test(String(err)) && !String(err).includes('secret'));
    assert.equal((await f.calls()).filter(item => item.args[0] === 'connector').length, 1);
  }
  await assert.rejects(mcodeVoice({ text: '', voice: 'male-qn-qingse', speed: 1 }, AbortSignal.timeout(1000)), /语音文本无效/);
  await assert.rejects(mcodeVoice({ text: '测试', voice: 'male-qn-qingse', speed: 3 }, AbortSignal.timeout(1000)), /语速/);
});

test('MCODE 语音取消终止宿主和工具进程组', async t => {
  const f = await fixture(t);
  await f.reset('cancel');
  const abort = new AbortController();
  const result = assert.rejects(mcodeVoice({ text: '测试', voice: 'male-qn-qingse', speed: 1 }, abort.signal), { name: 'AbortError' });
  for (let i = 0; i < 500 && !existsSync(join(f.home, 'calls')); i++) await wait(10);
  abort.abort();
  await result;
  await wait(450);
  assert.ok(!existsSync(join(f.home, 'orphan')));
});

test('MCODE 图像上传参考图并以固定参数生成，校验图片并隔离工作目录', async t => {
  const f = await fixture(t);
  await f.reset('plain');
  const bytes = await mcodeImage({
    prompt: '画一只猫', size: '5120x3328',
    images: [{ mime: 'image/png', bytes: png }, { mime: 'image/jpeg', bytes: png }],
  }, AbortSignal.timeout(10_000));
  assert.deepEqual(bytes, png);
  const calls = await f.calls();
  assert.deepEqual(calls.map(item => item.args), [
    ['upload-temp-url', 'ref-0.png', '--mime-type', 'image/png'],
    ['upload-temp-url', 'ref-1.jpg', '--mime-type', 'image/jpeg'],
    ['connector', 'call', 'connector__matrix__generate_image', '--args-file', 'args.json'],
    ['get-asset-url', 'image-1'],
  ]);
  assert.deepEqual(calls[2].argsFile, {
    requests: [{
      prompt: '画一只猫', aspect_ratio: '20:13', area: '4K', n: 1,
      reference_images: [
        { url: 'https://secret.invalid/upload/ref-0.png', mime_type: 'image/png' },
        { url: 'https://secret.invalid/upload/ref-1.jpg', mime_type: 'image/jpeg' },
      ],
    }],
  });
  assert.equal(JSON.stringify(calls[2].argsFile).includes('model'), false);
  const args = JSON.parse(await f.read('host.args'));
  assert.equal(existsSync(args[2]), false);
  assert.ok(!(await f.read('host.stdin')).includes('画一只猫'));

  await f.reset('plain');
  assert.deepEqual(await mcodeImage({ prompt: '风景', size: '1280x720', images: [] }, AbortSignal.timeout(10_000)), png);
  const plainCalls = await f.calls();
  assert.deepEqual(plainCalls.map(item => item.args[0]), ['connector', 'get-asset-url']);
  assert.deepEqual(plainCalls[0].argsFile, { requests: [{ prompt: '风景', aspect_ratio: '16:9', area: '1K', n: 1 }] });

  await f.reset('plain');
  await mcodeImage({ prompt: '自动', size: 'auto', images: [] }, AbortSignal.timeout(10_000));
  assert.deepEqual((await f.calls())[0].argsFile, { requests: [{ prompt: '自动', aspect_ratio: 'auto', n: 1 }] });

  await f.reset('badimage');
  await assert.rejects(mcodeImage({ prompt: '坏图', size: '1024x1024', images: [] }, AbortSignal.timeout(10_000)), /未返回有效的图像文件/);
  await f.reset('upload-fail');
  await assert.rejects(mcodeImage({
    prompt: '图', size: '1024x1024', images: [{ mime: 'image/png', bytes: png }],
  }, AbortSignal.timeout(10_000)), err => /连接器调用失败/.test(String(err)) && !String(err).includes('secret'));
  await assert.rejects(mcodeImage({ prompt: '图', size: 'bad', images: [] }, AbortSignal.timeout(1000)), /尺寸格式/);
  await assert.rejects(mcodeImage({
    prompt: '图', size: '1024x1024', images: [{ mime: 'image/gif', bytes: png }],
  }, AbortSignal.timeout(1000)), /参考图无效/);
});
