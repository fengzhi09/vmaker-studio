import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRelay } from './index.mjs';

function makeGlb(tag = 'shaver') {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' }, extras: { tag } }));
  const pad = (4 - (json.length % 4)) % 4;
  const chunk = Buffer.concat([json, Buffer.alloc(pad, 0x20)]);
  const total = 12 + 8 + chunk.length;
  const buf = Buffer.alloc(total);
  buf.write('glTF', 0, 'ascii');
  buf.writeUInt32LE(2, 4);
  buf.writeUInt32LE(total, 8);
  buf.writeUInt32LE(chunk.length, 12);
  buf.writeUInt32LE(0x4e4f534a, 16);
  chunk.copy(buf, 20);
  return buf;
}

async function rpc(base, token, method, params = {}) {
  const res = await fetch(`${base}/v1/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ method, params }),
  });
  return { status: res.status, body: await res.json() };
}

async function login(base, home, email, phone) {
  const mailDir = path.join(home, 'mail');
  const before = new Set(fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : []);
  const codeRes = await rpc(base, null, 'team.code', { email, purpose: 'login' });
  assert.equal(codeRes.status, 200, JSON.stringify(codeRes.body));
  const after = fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : [];
  const fresh = after.filter((f) => !before.has(f));
  assert.equal(fresh.length, 1);
  const mail = JSON.parse(fs.readFileSync(path.join(mailDir, fresh[0]), 'utf8'));
  const res = await rpc(base, null, 'team.login', { email, phone, code: mail.code });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.ok, true);
  return res.body.result.token;
}

test('创作者一键分享 3D 模型（名称/场景/标签/积分档位/M4评分）与积分兑换及 70% 分成闭环', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'vmaker-relay-credits-'));
  const server = createRelay({
    home,
    host: '127.0.0.1',
    port: 0,
    devMail: true,
    publicUrl: 'http://127.0.0.1:5291',
    admins: 'admin@vmaker.test',
    otpCooldownMs: 0,
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => {
      server.close(resolve);
      server.closeAllConnections?.();
    });
    fs.rmSync(home, { recursive: true, force: true });
  });

  const creatorTok = await login(base, home, 'creator@vmaker.test', '13800001001');
  const buyerTok = await login(base, home, 'buyer@vmaker.test', '13800001002');
  const adminTok = await login(base, home, 'admin@vmaker.test', '13800001000');

  // 1. 拒绝非法积分档位（如 15 积分）
  const badMeta = Buffer.from(JSON.stringify({
    name: '非法档位模型',
    kind: 'model',
    sceneName: '暗金棚拍',
    tags: ['工业产品'],
    creditsCost: 15,
    description: '测试非法积分档位',
  })).toString('base64url');
  const badUpload = await fetch(`${base}/v1/catalog/share`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${creatorTok}`,
      'content-type': 'application/octet-stream',
      'x-vmaker-meta': badMeta,
    },
    body: makeGlb('bad'),
  });
  assert.equal(badUpload.status, 400);

  // 2. 创作者一键上架 30 积分档（含场景名、标签、M4 评分）与 200 积分高精档
  const shareGlb = makeGlb('shaver-s9');
  const goodMeta = Buffer.from(JSON.stringify({
    name: '极锋S9磁悬浮剃须刀',
    kind: 'model',
    sceneName: '暗金科技棚拍',
    tags: ['工业产品', '暗金棚拍', '三刀头'],
    creditsCost: 30,
    m4Score: 9.2,
    description: 'M4 四视角高分通过的整体工业产品模型',
  })).toString('base64url');
  const uploadRes = await fetch(`${base}/v1/catalog/share`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${creatorTok}`,
      'content-type': 'application/octet-stream',
      'x-vmaker-meta': goodMeta,
    },
    body: shareGlb,
  });
  assert.equal(uploadRes.status, 200);
  const uploaded = await uploadRes.json();
  assert.equal(uploaded.ok, true);
  const item = uploaded.result.item;
  assert.equal(item.name, '极锋S9磁悬浮剃须刀');
  assert.equal(item.sceneName, '暗金科技棚拍');
  assert.deepEqual(item.tags, ['工业产品', '暗金棚拍', '三刀头']);
  assert.equal(item.creditsCost, 30);
  assert.equal(item.m4Score, 9.2);
  assert.equal(item.owned, true);

  // 创作者本人可直接下载
  const authorDl = await fetch(`${base}/v1/catalog/${item.id}`, {
    headers: { authorization: `Bearer ${creatorTok}` },
  });
  assert.equal(authorDl.status, 200);
  assert.deepEqual(Buffer.from(await authorDl.arrayBuffer()), shareGlb);

  // 再上架一个 200 积分场景测试余额不足
  const expensiveMeta = Buffer.from(JSON.stringify({
    name: '湖畔民谣大舞台',
    kind: 'scene',
    sceneName: '民谣音乐MV',
    tags: ['音乐MV舞台', '暖光室内'],
    creditsCost: 200,
    m4Score: 8.8,
    description: '完整民谣演出舞台场景',
  })).toString('base64url');
  const expRes = await fetch(`${base}/v1/catalog/share`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${creatorTok}`,
      'content-type': 'application/octet-stream',
      'x-vmaker-meta': expensiveMeta,
    },
    body: makeGlb('stage'),
  });
  assert.equal(expRes.status, 200);
  const expItem = (await expRes.json()).result.item;

  // 3. 买家初始 100 积分，未兑换前禁止下载
  const buyerCredits0 = await rpc(base, buyerTok, 'team.credits');
  assert.equal(buyerCredits0.status, 200);
  assert.equal(buyerCredits0.body.result.credits, 100);

  const preDl = await fetch(`${base}/v1/catalog/${item.id}`, {
    headers: { authorization: `Bearer ${buyerTok}` },
  });
  assert.equal(preDl.status, 403);

  // 4. 买家兑换 30 积分模型：买家剩 70，创作者得 70%（+21 -> 121），可下载，重复兑换不二次扣费
  const redeem1 = await rpc(base, buyerTok, 'team.catalog.redeem', { itemId: item.id });
  assert.equal(redeem1.status, 200);
  assert.equal(redeem1.body.result.credits, 70);

  const creatorCredits1 = await rpc(base, creatorTok, 'team.credits');
  assert.equal(creatorCredits1.body.result.credits, 121);

  const buyerDl = await fetch(`${base}/v1/catalog/${item.id}`, {
    headers: { authorization: `Bearer ${buyerTok}` },
  });
  assert.equal(buyerDl.status, 200);
  assert.deepEqual(Buffer.from(await buyerDl.arrayBuffer()), shareGlb);

  const redeemAgain = await rpc(base, buyerTok, 'team.catalog.redeem', { itemId: item.id });
  assert.equal(redeemAgain.status, 200);
  assert.equal(redeemAgain.body.result.alreadyOwned, true);
  assert.equal(redeemAgain.body.result.credits, 70);

  // 5. 买家仅剩 70 积分，兑换 200 积分场景失败（402），管理员充值 200 后兑换成功
  const failRedeem = await rpc(base, buyerTok, 'team.catalog.redeem', { itemId: expItem.id });
  assert.equal(failRedeem.status, 402);

  const topUp = await rpc(base, adminTok, 'team.admin.credits', {
    email: 'buyer@vmaker.test',
    delta: 200,
    reason: '测试充值',
  });
  assert.equal(topUp.status, 200);
  assert.equal(topUp.body.result.credits, 270);

  const okRedeem = await rpc(base, buyerTok, 'team.catalog.redeem', { itemId: expItem.id });
  assert.equal(okRedeem.status, 200);
  assert.equal(okRedeem.body.result.credits, 70);
});
