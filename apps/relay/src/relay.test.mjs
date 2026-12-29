import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRelay } from './index.mjs';
import { createLimiter, hashSecret, sha256Hex } from './security.mjs';

const QA_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'vmaker-relay-url-'));
after(() => fs.rmSync(QA_ROOT, { recursive: true, force: true }));

function makeStubFiles() {
  const calls = { list: [], rpc: [], serve: [] };
  const stub = {
    calls,
    shareList: [],
    rpcImpl: null,
    serveImpl: null,
    async rpc(method, params, actor) {
      calls.rpc.push({ method, params, actor });
      if (stub.rpcImpl) return stub.rpcImpl(method, params, actor);
      if (method === 'team.catalog') return { items: [] };
      return { ok: true };
    },
    async serve(req, res, actor) {
      calls.serve.push({ method: req.method, url: req.url, actor });
      if (stub.serveImpl) return stub.serveImpl(req, res, actor);
      const payload = Buffer.from(JSON.stringify({ ok: true, result: { ok: true } }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.length });
      res.end(payload);
      return true;
    },
  };
  stub.list = (teamId) => {
    calls.list.push(teamId);
    return Array.isArray(stub.shareList) ? stub.shareList : [];
  };
  return stub;
}

async function startRelay(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(QA_ROOT, 'case-'));
  const stub = options.files === null ? null : (options.files ?? makeStubFiles());
  const opts = {
    home: dir,
    host: '127.0.0.1',
    port: 0,
    devMail: true,
    publicUrl: 'http://127.0.0.1:5291',
    admins: 'admin@example.com',
    otpCooldownMs: 0,
    ...options,
  };
  if (stub) opts.files = stub;
  else delete opts.files;
  const server = createRelay(opts);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  t.after(async () => {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      server.close(finish);
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      setTimeout(finish, 1000).unref?.();
    });
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { server, base, dir, files: stub, opts };
}

async function rpc(env, method, params = {}, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const response = await fetch(env.base + '/v1/rpc', {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params }),
  });
  let body = null;
  try { body = await response.json(); } catch {}
  return { status: response.status, body };
}

async function requestCodeAndRead(env, email, purpose, token) {
  const mailDir = path.join(env.dir, 'mail');
  const before = new Set(fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : []);
  const res = await rpc(env, 'team.code', { email, purpose }, token);
  if (res.status !== 200) throw new Error('code request failed: ' + JSON.stringify(res));
  const after = fs.existsSync(mailDir) ? fs.readdirSync(mailDir) : [];
  const newFiles = after.filter((name) => !before.has(name));
  const entries = newFiles.map((name) => {
    const full = path.join(mailDir, name);
    const stat = fs.statSync(full);
    return { name, mode: stat.mode & 0o777, data: JSON.parse(fs.readFileSync(full, 'utf8')) };
  }).filter((entry) => entry.data.email === String(email).trim().toLowerCase() && entry.data.purpose === purpose);
  assert.equal(entries.length, 1, 'expected exactly one dev mail file');
  return { res, ...entries[0] };
}

async function registerAndLogin(env, email, phone) {
  const mail = await requestCodeAndRead(env, email, 'login');
  assert.equal(mail.data.code.length, 6);
  assert.equal(mail.mode, 0o600);
  const loginRes = await rpc(env, 'team.login', { email, phone, code: mail.data.code });
  assert.equal(loginRes.status, 200, JSON.stringify(loginRes.body));
  return {
    token: loginRes.body.result.token,
    state: loginRes.body.result.state,
    code: mail.data.code,
    email: email.trim().toLowerCase(),
    phone,
  };
}

async function loginPassword(env, email, phone, password) {
  return rpc(env, 'team.login', { email, phone, password });
}

async function setPasswordFlow(env, user, password) {
  const mail = await requestCodeAndRead(env, user.email, 'password', user.token);
  assert.equal(mail.data.purpose, 'password');
  const res = await rpc(env, 'team.password', { code: mail.data.code, password }, user.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return mail.data.code;
}

test('health, guest state, invite page and invalid requests', async (t) => {
  const env = await startRelay(t);
  const health = await fetch(env.base + '/health');
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { ok: true });

  const state = await rpc(env, 'team.state', {});
  assert.equal(state.status, 200);
  assert.deepEqual(state.body, { ok: true, result: { user: null, team: null, shares: [] } });

  const badJson = await fetch(env.base + '/v1/rpc', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  assert.equal(badJson.status, 400);
  assert.equal((await badJson.json()).ok, false);

  const unknown = await rpc(env, 'team.unknown', {});
  assert.equal(unknown.status, 404);
  assert.equal(unknown.body.ok, false);
  assert.equal(unknown.body.error.code, 'method_not_found');

  const invalidEmail = await rpc(env, 'team.code', { email: 'not-an-email', purpose: 'login' });
  assert.equal(invalidEmail.status, 400);
  assert.equal(invalidEmail.body.error.code, 'invalid_email');

  const guestCreate = await rpc(env, 'team.create', { name: 'x' });
  assert.equal(guestCreate.status, 401);
  assert.equal(guestCreate.body.error.code, 'auth_required');

  const invitePage = await fetch(env.base + '/invite?code=' + encodeURIComponent('<script>alert(1)</script>'));
  assert.equal(invitePage.status, 200);
  const html = await invitePage.text();
  assert.match(html, /vmaker/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(!html.includes('@'));
  assert.ok(!html.includes('vmaker://'));
  assert.ok(html.includes('href="http://127.0.0.1:5288/#team-invite=%3Cscript%3Ealert(1)%3C%2Fscript%3E"'));
  assert.ok(html.includes('设置 → 团队设置'));
  assert.match(html, /匹配/);
  assert.match(html, /不会自动加入/);
  assert.match(html, /确认/);

  const trickyPage = await fetch(env.base + '/invite?code=' + encodeURIComponent('a#b&c"d\'e'));
  assert.equal(trickyPage.status, 200);
  const trickyHtml = await trickyPage.text();
  assert.ok(trickyHtml.includes('href="http://127.0.0.1:5288/#team-invite=a%23b%26c%22d&#39;e"'));
  assert.ok(!trickyHtml.includes('?code='));
  assert.ok(!trickyHtml.includes('vmaker://'));

  const missing = await fetch(env.base + '/nope');
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).ok, false);
});

test('workbench URL default, configured loopback/HTTPS and invalid values', async (t) => {
  const env = await startRelay(t);
  const defaultPage = await (await fetch(env.base + '/invite?code=abc')).text();
  assert.ok(defaultPage.includes('href="http://127.0.0.1:5288/#team-invite=abc"'));
  assert.ok(defaultPage.includes('<code>http://127.0.0.1:5288/</code>'));
  assert.match(defaultPage, /预填/);
  assert.match(defaultPage, /复制/);
  assert.match(defaultPage, /仍需手动确认/);

  const loopbackEnv = await startRelay(t, { env: { VMAKER_RELAY_WORKBENCH_URL: 'http://localhost:6123/studio//' } });
  const loopbackPage = await (await fetch(loopbackEnv.base + '/invite?code=' + encodeURIComponent('<x>&'))).text();
  assert.ok(loopbackPage.includes('href="http://localhost:6123/studio/#team-invite=%3Cx%3E%26"'));
  assert.ok(loopbackPage.includes('<code>http://localhost:6123/studio/</code>'));
  assert.ok(!loopbackPage.includes('?code='));

  const ipv6Env = await startRelay(t, { workbenchUrl: 'http://[::1]:6124' });
  const ipv6Page = await (await fetch(ipv6Env.base + '/invite?code=abc')).text();
  assert.ok(ipv6Page.includes('href="http://[::1]:6124/#team-invite=abc"'));

  const httpsEnv = await startRelay(t, { workbenchUrl: 'https://wb.example.com/app&tools' });
  const httpsPage = await (await fetch(httpsEnv.base + '/invite?code=' + encodeURIComponent('a#b&c"d\'e'))).text();
  assert.ok(httpsPage.includes('href="https://wb.example.com/app&amp;tools/#team-invite=a%23b%26c%22d&#39;e"'));
  assert.ok(httpsPage.includes('<code>https://wb.example.com/app&amp;tools/</code>'));
  assert.ok(!httpsPage.includes('href="https://wb.example.com/app&tools/'));
  assert.ok(!httpsPage.includes('?code='));
  const noCode = await (await fetch(httpsEnv.base + '/invite')).text();
  assert.ok(noCode.includes('href="https://wb.example.com/app&amp;tools/"'));

  const guardDir = fs.mkdtempSync(path.join(QA_ROOT, 'workbench-'));
  try {
    const badValues = [
      'http://example.com/',
      'http://192.168.1.10:5288/',
      'http://[::ffff:127.0.0.1]:5288/',
      'ftp://127.0.0.1:5288/',
      'javascript:alert(1)',
      'https://user:pass@wb.example.com/',
      'https://user@wb.example.com/',
      'https://wb.example.com/?a=1',
      'https://wb.example.com/?',
      'https://wb.example.com/#team-invite=x',
      'https://wb.example.com/#',
      'not a url',
    ];
    for (const workbenchUrl of badValues) {
      assert.throws(() => createRelay({
        home: guardDir, host: '127.0.0.1', port: 0, devMail: true,
        publicUrl: 'http://127.0.0.1:5291', workbenchUrl, files: makeStubFiles(),
      }), /VMAKER_RELAY_WORKBENCH_URL/, workbenchUrl);
    }
    assert.throws(() => createRelay({
      home: guardDir, host: '127.0.0.1', port: 0, devMail: true,
      publicUrl: 'http://127.0.0.1:5291',
      env: { VMAKER_RELAY_WORKBENCH_URL: 'http://example.com/' },
      files: makeStubFiles(),
    }), /VMAKER_RELAY_WORKBENCH_URL/);
  } finally {
    fs.rmSync(guardDir, { recursive: true, force: true });
  }
});

test('email code login, pairing, rate limit and attempt limit', async (t) => {
  const env = await startRelay(t);
  const email = 'Owner@Example.com';
  const phone = '13800138000';
  const mailDir = path.join(env.dir, 'mail');
  const res = await rpc(env, 'team.code', { email, purpose: 'login' });
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.result, { sent: true, delivery: 'local' });
  assert.ok(!JSON.stringify(res.body).includes('123456'));
  assert.ok(!JSON.stringify(res.body).includes('owner@example.com'));
  assert.ok(!JSON.stringify(res.body).includes(env.dir));
  const files = fs.readdirSync(mailDir);
  assert.equal(files.length, 1);
  const mailPath = path.join(mailDir, files[0]);
  assert.equal(fs.statSync(mailPath).mode & 0o777, 0o600);
  const mailed = JSON.parse(fs.readFileSync(mailPath, 'utf8'));
  assert.equal(mailed.email, 'owner@example.com');
  assert.equal(mailed.purpose, 'login');
  assert.match(mailed.code, /^\d{6}$/);

  const wrongCode = await rpc(env, 'team.login', { email, phone, code: '000000' === mailed.code ? '000001' : '000000' });
  assert.equal(wrongCode.status, 400);
  assert.equal(wrongCode.body.error.code, 'invalid_code');

  const ok = await rpc(env, 'team.login', { email, phone, code: mailed.code });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const { token, state } = ok.body.result;
  assert.equal(typeof token, 'string');
  assert.ok(token.length >= 32);
  assert.deepEqual(state.user, { email: 'owner@example.com', phone, hasPassword: false, isAdmin: false });
  assert.equal(state.team, null);
  assert.deepEqual(state.shares, []);

  const reused = await rpc(env, 'team.login', { email, phone, code: mailed.code });
  assert.equal(reused.status, 400);
  assert.equal(reused.body.error.code, 'invalid_code');

  const reloginMail = await requestCodeAndRead(env, email, 'login');
  const wrongPhone = await rpc(env, 'team.login', { email, phone: '13900139000', code: reloginMail.data.code });
  assert.equal(wrongPhone.status, 403);
  assert.equal(wrongPhone.body.error.code, 'email_phone_mismatch');
  const rightPhone = await rpc(env, 'team.login', { email, phone, code: reloginMail.data.code });
  assert.equal(rightPhone.status, 200, JSON.stringify(rightPhone.body));

  const db = new DatabaseSync(path.join(env.dir, 'relay.sqlite'), { readOnly: true });
  try {
    const sessionHashes = db.prepare('SELECT token_hash FROM sessions').all().map((row) => row.token_hash);
    assert.ok(sessionHashes.includes(sha256Hex(token)));
    assert.ok(sessionHashes.every((hash) => hash !== token));
    const otp = db.prepare('SELECT code_hash FROM otps ORDER BY id DESC LIMIT 1').get();
    assert.notEqual(otp.code_hash, mailed.code);
    assert.equal(otp.code_hash.length, 128);
  } finally {
    db.close();
  }

  const secondEmail = 'second@example.com';
  const secondMail = await requestCodeAndRead(env, secondEmail, 'login');
  const takenPhone = await rpc(env, 'team.login', { email: secondEmail, phone, code: secondMail.data.code });
  assert.equal(takenPhone.status, 409);
  assert.equal(takenPhone.body.error.code, 'phone_in_use');

  const intl = await registerAndLogin(env, 'intl@example.com', '+14155550123');
  assert.equal(intl.state.user.phone, '+14155550123');

  const badPhone = await rpc(env, 'team.login', { email: 'x@example.com', phone: '12345', code: '123456' });
  assert.equal(badPhone.status, 400);
  assert.equal(badPhone.body.error.code, 'invalid_phone');

  const rateEnv = await startRelay(t, { otpCooldownMs: 60000 });
  const first = await rpc(rateEnv, 'team.code', { email: 'rate@example.com', purpose: 'login' });
  assert.equal(first.status, 200);
  const second = await rpc(rateEnv, 'team.code', { email: 'rate@example.com', purpose: 'login' });
  assert.equal(second.status, 429);
  assert.equal(second.body.error.code, 'rate_limited');
});

test('otp attempt limit and expiry', async (t) => {
  const env = await startRelay(t);
  const mail = await requestCodeAndRead(env, 'limits@example.com', 'login');
  for (let i = 0; i < 5; i++) {
    const wrong = mailedWrong(mail.data.code);
    const res = await rpc(env, 'team.login', { email: 'limits@example.com', phone: '13800138001', code: wrong });
    assert.equal(res.status, i === 4 ? 429 : 400);
  }
  const afterLimit = await rpc(env, 'team.login', { email: 'limits@example.com', phone: '13800138001', code: mail.data.code });
  assert.equal(afterLimit.status, 429);
  assert.equal(afterLimit.body.error.code, 'too_many_attempts');

  let clock = 1700000000000;
  const expiryEnv = await startRelay(t, { now: () => clock, otpTtlMs: 1000, sessionTtlMs: 2000 });
  const expMail = await requestCodeAndRead(expiryEnv, 'expire@example.com', 'login');
  clock += 1500;
  const expiredOtp = await rpc(expiryEnv, 'team.login', { email: 'expire@example.com', phone: '13800138002', code: expMail.data.code });
  assert.equal(expiredOtp.status, 400);
  assert.equal(expiredOtp.body.error.code, 'invalid_code');

  const freshMail = await requestCodeAndRead(expiryEnv, 'expire@example.com', 'login');
  const login = await rpc(expiryEnv, 'team.login', { email: 'expire@example.com', phone: '13800138002', code: freshMail.data.code });
  assert.equal(login.status, 200);
  const token = login.body.result.token;
  clock += 2500;
  const create = await rpc(expiryEnv, 'team.create', { name: 'Expired Session' }, token);
  assert.equal(create.status, 401);
  assert.equal(create.body.error.code, 'auth_required');
  const guestState = await rpc(expiryEnv, 'team.state', {}, token);
  assert.equal(guestState.status, 200);
  assert.equal(guestState.body.result.user, null);
});

function mailedWrong(code) {
  return code === '000000' ? '000001' : '000000';
}

test('password setup, modification, session revocation and password login', async (t) => {
  const env = await startRelay(t);
  const user = await registerAndLogin(env, 'pw@example.com', '13800138003');
  const second = await registerAndLogin(env, 'pw@example.com', '13800138003');
  const token1 = user.token;
  const token2 = second.token;

  const noAuth = await rpc(env, 'team.code', { email: user.email, purpose: 'password' });
  assert.equal(noAuth.status, 401);
  const wrongEmail = await rpc(env, 'team.code', { email: 'other@example.com', purpose: 'password' }, token1);
  assert.equal(wrongEmail.status, 403);

  const loginMail = await requestCodeAndRead(env, user.email, 'login');
  const wrongPurpose = await rpc(env, 'team.password', { code: loginMail.data.code, password: 'new-password-1' }, token1);
  assert.equal(wrongPurpose.status, 400);
  assert.equal(wrongPurpose.body.error.code, 'invalid_code');

  const weak = await requestCodeAndRead(env, user.email, 'password', token1);
  const weakRes = await rpc(env, 'team.password', { code: weak.data.code, password: 'short' }, token1);
  assert.equal(weakRes.status, 400);
  assert.equal(weakRes.body.error.code, 'invalid_password');

  const pwMail = await requestCodeAndRead(env, user.email, 'password', token1);
  const setRes = await rpc(env, 'team.password', { code: pwMail.data.code, password: 'new-password-1' }, token1);
  assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
  assert.deepEqual(setRes.body.result, { ok: true });

  const reuse = await rpc(env, 'team.password', { code: pwMail.data.code, password: 'new-password-2' }, token1);
  assert.equal(reuse.status, 400);
  assert.equal(reuse.body.error.code, 'invalid_code');

  const state2 = await rpc(env, 'team.state', {}, token2);
  assert.equal(state2.body.result.user, null);
  const create2 = await rpc(env, 'team.create', { name: 'X' }, token2);
  assert.equal(create2.status, 401);

  const state1 = await rpc(env, 'team.state', {}, token1);
  assert.equal(state1.body.result.user.hasPassword, true);

  const db = new DatabaseSync(path.join(env.dir, 'relay.sqlite'), { readOnly: true });
  try {
    const row = db.prepare('SELECT password_hash, password_salt FROM users WHERE email = ?').get('pw@example.com');
    assert.ok(row.password_hash && row.password_salt);
    assert.notEqual(row.password_hash, 'new-password-1');
    assert.equal(row.password_hash.length, 128);
    assert.equal(row.password_salt.length, 32);
    const sessionCount = db.prepare('SELECT COUNT(*) AS c FROM sessions').get().c;
    assert.equal(sessionCount, 1);
  } finally {
    db.close();
  }

  const badPw = await loginPassword(env, user.email, user.phone, 'wrong-password');
  assert.equal(badPw.status, 401);
  const badPair = await loginPassword(env, user.email, '13900139003', 'new-password-1');
  assert.equal(badPair.status, 401);
  const loginOk = await loginPassword(env, user.email, user.phone, 'new-password-1');
  assert.equal(loginOk.status, 200);
  assert.equal(loginOk.body.result.state.user.hasPassword, true);
  const passwordToken = loginOk.body.result.token;

  const changeMail = await requestCodeAndRead(env, user.email, 'password', token1);
  const changeRes = await rpc(env, 'team.password', { code: changeMail.data.code, password: 'new-password-2' }, token1);
  assert.equal(changeRes.status, 200);
  const oldLogin = await loginPassword(env, user.email, user.phone, 'new-password-1');
  assert.equal(oldLogin.status, 401);
  const newLogin = await loginPassword(env, user.email, user.phone, 'new-password-2');
  assert.equal(newLogin.status, 200);
  const revoked = await rpc(env, 'team.create', { name: 'Revoked' }, passwordToken);
  assert.equal(revoked.status, 401);

  const logout = await rpc(env, 'team.logout', {}, token1);
  assert.equal(logout.status, 200);
  assert.deepEqual(logout.body.result, { ok: true });
  const again = await rpc(env, 'team.logout', {}, token1);
  assert.equal(again.status, 401);
});

test('admin whitelist activates and deactivates teams', async (t) => {
  const env = await startRelay(t);
  const admin = await registerAndLogin(env, 'ADMIN@example.com', '13800138004');
  assert.equal(admin.state.user.isAdmin, true);
  const plain = await registerAndLogin(env, 'plain@example.com', '13800138005');
  assert.equal(plain.state.user.isAdmin, false);

  let clock = 1700000000000;
  const clockEnv = await startRelay(t, { now: () => clock });

  const listGuest = await rpc(env, 'team.admin.list', {});
  assert.equal(listGuest.status, 401);
  const setPlain = await rpc(env, 'team.admin.set', { teamId: 'x', paidUntil: 1 }, plain.token);
  assert.equal(setPlain.status, 403);
  assert.equal(setPlain.body.error.code, 'admin_required');

  assert.equal((await rpc(env, 'team.create', { name: 'Admin Team' }, admin.token)).status, 200);
  const state = await rpc(env, 'team.state', {}, admin.token);
  const teamId = state.body.result.team.id;
  assert.equal(state.body.result.team.active, false);
  assert.equal(state.body.result.team.paidUntil, null);

  const setNull = await rpc(env, 'team.admin.set', { teamId, paidUntil: null }, admin.token);
  assert.equal(setNull.status, 200);
  const badTime = await rpc(env, 'team.admin.set', { teamId, paidUntil: 'tomorrow' }, admin.token);
  assert.equal(badTime.status, 400);
  const missing = await rpc(env, 'team.admin.set', { teamId: 'team_missing', paidUntil: 1 }, admin.token);
  assert.equal(missing.status, 404);

  const future = 4102444800000;
  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: future }, admin.token)).status, 200);
  const list = await rpc(env, 'team.admin.list', {}, admin.token);
  assert.equal(list.status, 200);
  const entry = list.body.result.teams.find((row) => row.id === teamId);
  assert.deepEqual(entry, { id: teamId, name: 'Admin Team', paidUntil: future, active: true });

  const activeState = await rpc(env, 'team.state', {}, admin.token);
  assert.equal(activeState.body.result.team.active, true);
  assert.equal(activeState.body.result.team.paidUntil, future);

  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: null }, admin.token)).status, 200);
  const inactiveList = await rpc(env, 'team.admin.list', {}, admin.token);
  assert.equal(inactiveList.body.result.teams.find((row) => row.id === teamId).active, false);

  const admin2 = await registerAndLogin(clockEnv, 'admin@example.com', '13800138006');
  assert.equal((await rpc(clockEnv, 'team.create', { name: 'Clock Team' }, admin2.token)).status, 200);
  const clockTeamId = (await rpc(clockEnv, 'team.state', {}, admin2.token)).body.result.team.id;
  const until = clock + 1000;
  assert.equal((await rpc(clockEnv, 'team.admin.set', { teamId: clockTeamId, paidUntil: until }, admin2.token)).status, 200);
  assert.equal((await rpc(clockEnv, 'team.state', {}, admin2.token)).body.result.team.active, true);
  clock += 1001;
  assert.equal((await rpc(clockEnv, 'team.state', {}, admin2.token)).body.result.team.active, false);
});

test('team lifecycle: inactive ops blocked, invite binding, join once, remove dual fields', async (t) => {
  const env = await startRelay(t);
  const owner = await registerAndLogin(env, 'owner@example.com', '13800138010');
  assert.equal((await rpc(env, 'team.create', { name: '  Studio One  ' }, owner.token)).status, 200);
  let ownerState = (await rpc(env, 'team.state', {}, owner.token)).body.result;
  assert.equal(ownerState.team.name, 'Studio One');
  assert.equal(ownerState.team.owner, true);
  assert.equal(ownerState.team.active, false);
  assert.equal(ownerState.team.paidUntil, null);
  assert.deepEqual(ownerState.team.members, [{ phone: owner.phone, email: owner.email, owner: true }]);
  const teamId = ownerState.team.id;
  env.files.shareList = [{ id: 'share1', name: 'demo', size: 3, createdAt: 123 }];
  assert.equal(env.files.calls.list.length, 0);
  assert.deepEqual(ownerState.shares, []);

  const inactiveInvite = await rpc(env, 'team.invite', { email: 'member@example.com', phone: '13800138011' }, owner.token);
  assert.equal(inactiveInvite.status, 403);
  assert.equal(inactiveInvite.body.error.code, 'team_inactive');
  const inactiveRemove = await rpc(env, 'team.remove', { email: 'member@example.com', phone: '13800138011' }, owner.token);
  assert.equal(inactiveRemove.status, 403);

  const admin = await registerAndLogin(env, 'admin@example.com', '13800138012');
  const future = Date.now() + 86400000;
  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: future }, admin.token)).status, 200);
  ownerState = (await rpc(env, 'team.state', {}, owner.token)).body.result;
  assert.equal(ownerState.team.active, true);
  assert.equal(ownerState.team.paidUntil, future);
  assert.deepEqual(ownerState.shares, [{ id: 'share1', name: 'demo', size: 3, createdAt: 123 }]);
  assert.deepEqual(env.files.calls.list, [teamId]);

  const invite = await rpc(env, 'team.invite', { email: 'Member@Example.com', phone: '13800138011' }, owner.token);
  assert.equal(invite.status, 200, JSON.stringify(invite.body));
  const { url, code, expiresAt } = invite.body.result;
  assert.equal(url, 'http://127.0.0.1:5291/invite?code=' + encodeURIComponent(code));
  assert.ok(expiresAt > Date.now());

  const intruder = await registerAndLogin(env, 'intruder@example.com', '13900139011');
  const mismatch = await rpc(env, 'team.join', { code }, intruder.token);
  assert.equal(mismatch.status, 403);
  assert.equal(mismatch.body.error.code, 'invite_mismatch');
  const intruderOther = await registerAndLogin(env, 'other@example.com', '13800138088');
  assert.equal((await rpc(env, 'team.join', { code }, intruderOther.token)).status, 403);

  const member = await registerAndLogin(env, 'member@example.com', '13800138011');
  const join = await rpc(env, 'team.join', { code }, member.token);
  assert.equal(join.status, 200, JSON.stringify(join.body));
  assert.deepEqual(join.body.result, { ok: true });
  const joinAgain = await rpc(env, 'team.join', { code }, member.token);
  assert.equal(joinAgain.status, 400);

  ownerState = (await rpc(env, 'team.state', {}, owner.token)).body.result;
  assert.deepEqual(ownerState.team.members, [
    { phone: owner.phone, email: owner.email, owner: true },
    { phone: member.phone, email: member.email, owner: false },
  ]);
  const memberState = (await rpc(env, 'team.state', {}, member.token)).body.result;
  assert.equal(memberState.team.owner, false);
  assert.equal(memberState.team.active, true);
  assert.deepEqual(memberState.shares, ownerState.shares);

  assert.equal((await rpc(env, 'team.invite', { email: 'x@example.com', phone: '13800138099' }, member.token)).status, 403);
  assert.equal((await rpc(env, 'team.remove', { email: owner.email, phone: owner.phone }, member.token)).status, 403);
  assert.equal((await rpc(env, 'team.create', { name: 'Second' }, member.token)).status, 409);
  assert.equal((await rpc(env, 'team.create', { name: 'Second' }, owner.token)).status, 409);

  const wrongRemove = await rpc(env, 'team.remove', { email: member.email, phone: '13900139011' }, owner.token);
  assert.equal(wrongRemove.status, 404);
  const selfRemove = await rpc(env, 'team.remove', { email: owner.email, phone: owner.phone }, owner.token);
  assert.equal(selfRemove.status, 403);
  assert.equal(selfRemove.body.error.code, 'cannot_remove_self');
  const remove = await rpc(env, 'team.remove', { email: member.email, phone: member.phone }, owner.token);
  assert.equal(remove.status, 200);

  const removedState = (await rpc(env, 'team.state', {}, member.token)).body.result;
  assert.equal(removedState.team, null);
  assert.deepEqual(removedState.shares, []);
  ownerState = (await rpc(env, 'team.state', {}, owner.token)).body.result;
  assert.equal(ownerState.team.members.length, 1);

  await fetch(env.base + '/v1/shares/share1', { headers: { Authorization: 'Bearer ' + member.token } });
  const removedCall = env.files.calls.serve.at(-1);
  assert.deepEqual(removedCall.actor, { email: member.email, isAdmin: false, teamId: null, active: false });

  await fetch(env.base + '/v1/shares/share1', { headers: { Authorization: 'Bearer ' + owner.token } });
  const ownerCall = env.files.calls.serve.at(-1);
  assert.deepEqual(ownerCall.actor, { email: owner.email, isAdmin: false, teamId, active: true });

  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: null }, admin.token)).status, 200);
  const beforeCalls = env.files.calls.list.length;
  ownerState = (await rpc(env, 'team.state', {}, owner.token)).body.result;
  assert.equal(ownerState.team.active, false);
  assert.equal(ownerState.team.paidUntil, null);
  assert.deepEqual(ownerState.shares, []);
  assert.equal(env.files.calls.list.length, beforeCalls);
  const expiredInvite = await rpc(env, 'team.invite', { email: 'new@example.com', phone: '13800138077' }, owner.token);
  assert.equal(expiredInvite.status, 403);
  assert.equal(expiredInvite.body.error.code, 'team_inactive');

  await fetch(env.base + '/v1/shares/share1', { headers: { Authorization: 'Bearer ' + owner.token } });
  const inactiveCall = env.files.calls.serve.at(-1);
  assert.equal(inactiveCall.actor.active, false);
  assert.equal(inactiveCall.actor.teamId, teamId);
});

test('invite expiry rejects join', async (t) => {
  let clock = 1800000000000;
  const env = await startRelay(t, { now: () => clock, inviteTtlMs: 1000 });
  const owner = await registerAndLogin(env, 'owner@example.com', '13800138020');
  const admin = await registerAndLogin(env, 'admin@example.com', '13800138021');
  const member = await registerAndLogin(env, 'member@example.com', '13800138022');
  assert.equal((await rpc(env, 'team.create', { name: 'Expire Team' }, owner.token)).status, 200);
  const teamId = (await rpc(env, 'team.state', {}, owner.token)).body.result.team.id;
  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: clock + 3600000 }, admin.token)).status, 200);
  const invite = await rpc(env, 'team.invite', { email: member.email, phone: member.phone }, owner.token);
  assert.equal(invite.status, 200);
  assert.equal(invite.body.result.expiresAt, clock + 1000);
  clock += 1001;
  const join = await rpc(env, 'team.join', { code: invite.body.result.code }, member.token);
  assert.equal(join.status, 400);
  assert.equal(join.body.error.code, 'invalid_invite');
});

test('files endpoints and rpc forwarding use authenticated actors and safe errors', async (t) => {
  const env = await startRelay(t);
  const guest = await fetch(env.base + '/v1/shares/abc');
  assert.equal(guest.status, 401);
  assert.equal((await guest.json()).error.code, 'auth_required');
  const badBearer = await fetch(env.base + '/v1/shares/abc', { headers: { Authorization: 'Bearer nope' } });
  assert.equal(badBearer.status, 401);

  const user = await registerAndLogin(env, 'files@example.com', '13800138030');
  const admin = await registerAndLogin(env, 'admin@example.com', '13800138031');

  const put = await fetch(env.base + '/v1/shares?name=p1', {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + user.token, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('abc'),
  });
  assert.equal(put.status, 200);
  assert.deepEqual(await put.json(), { ok: true, result: { ok: true } });
  assert.deepEqual(env.files.calls.serve.at(-1), {
    method: 'PUT',
    url: '/v1/shares?name=p1',
    actor: { email: user.email, isAdmin: false, teamId: null, active: false },
  });

  const getShare = await fetch(env.base + '/v1/shares/abc', { headers: { Authorization: 'Bearer ' + user.token } });
  assert.equal(getShare.status, 200);
  assert.equal(env.files.calls.serve.at(-1).url, '/v1/shares/abc');
  const getCatalog = await fetch(env.base + '/v1/catalog/item12345', { headers: { Authorization: 'Bearer ' + user.token } });
  assert.equal(getCatalog.status, 200);
  assert.equal(env.files.calls.serve.at(-1).url, '/v1/catalog/item12345');

  const catalogGuest = await rpc(env, 'team.catalog', {});
  assert.equal(catalogGuest.status, 200);
  assert.deepEqual(catalogGuest.body.result, { items: [] });
  const callGuest = env.files.calls.rpc.at(-1);
  assert.equal(callGuest.method, 'team.catalog');
  assert.equal(callGuest.actor, null);
  assert.deepEqual(callGuest.params, {});

  const catalogUser = await rpc(env, 'team.catalog', {}, user.token);
  assert.equal(catalogUser.status, 200);
  assert.deepEqual(env.files.calls.rpc.at(-1).actor, {
    email: user.email, isAdmin: false, teamId: null, active: false,
  });

  const grantByUser = await rpc(env, 'team.admin.grant', { email: user.email, itemId: 'item12345', enabled: true }, user.token);
  assert.equal(grantByUser.status, 403);
  assert.equal(grantByUser.body.error.code, 'admin_required');
  const grantByGuest = await rpc(env, 'team.admin.grant', { email: user.email, itemId: 'item12345', enabled: true });
  assert.equal(grantByGuest.status, 401);
  const grant = await rpc(env, 'team.admin.grant', { email: user.email, itemId: 'item12345', enabled: true }, admin.token);
  assert.equal(grant.status, 200);
  assert.deepEqual(grant.body.result, { ok: true });
  const grantCall = env.files.calls.rpc.at(-1);
  assert.equal(grantCall.method, 'team.admin.grant');
  assert.deepEqual(grantCall.params, { email: user.email, itemId: 'item12345', enabled: true });
  assert.deepEqual(grantCall.actor, { email: admin.email, isAdmin: true, teamId: null, active: false });

  env.files.rpcImpl = () => {
    const err = new Error('item is not purchased');
    err.status = 403;
    err.code = 'NOT_PURCHASED';
    throw err;
  };
  const denied = await rpc(env, 'team.catalog', {}, user.token);
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body, { ok: false, error: { code: 'NOT_PURCHASED', message: 'item is not purchased' } });

  env.files.rpcImpl = () => { throw new Error('secret /home/user/private.sqlite'); };
  const unknown = await rpc(env, 'team.catalog', {});
  assert.equal(unknown.status, 500);
  assert.deepEqual(unknown.body, { ok: false, error: { code: 'internal_error', message: '服务内部错误' } });
  assert.ok(!JSON.stringify(unknown.body).includes('secret'));

  env.files.rpcImpl = null;
  env.files.serveImpl = async () => false;
  for (const pathname of ['/v1/shares/a/b', '/v1/catalog/a/b', '/v1/shares/']) {
    const unhandled = await fetch(env.base + pathname, {
      headers: { Authorization: 'Bearer ' + user.token },
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(unhandled.status, 404, pathname);
    assert.equal((await unhandled.json()).ok, false, pathname);
  }
  const plainSharesGet = await fetch(env.base + '/v1/shares', {
    headers: { Authorization: 'Bearer ' + user.token },
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(plainSharesGet.status, 404);
  const plainCatalogGet = await fetch(env.base + '/v1/catalog', {
    headers: { Authorization: 'Bearer ' + user.token },
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(plainCatalogGet.status, 404);

  env.files.serveImpl = () => {
    const err = new Error('share belongs to another team');
    err.status = 403;
    err.code = 'FORBIDDEN';
    throw err;
  };
  const serveDenied = await fetch(env.base + '/v1/shares/abc', { headers: { Authorization: 'Bearer ' + user.token } });
  assert.equal(serveDenied.status, 403);
  assert.deepEqual(await serveDenied.json(), { ok: false, error: { code: 'FORBIDDEN', message: 'share belongs to another team' } });
});

test('mail configuration: missing Resend env fails clearly, Resend payload, dev mail loopback guard', async (t) => {
  const missingEnv = await startRelay(t, { devMail: false });
  const noConfig = await rpc(missingEnv, 'team.code', { email: 'a@example.com', purpose: 'login' });
  assert.equal(noConfig.status, 400);
  assert.equal(noConfig.body.ok, false);
  assert.equal(noConfig.body.error.code, 'mail_not_configured');
  assert.match(noConfig.body.error.message, /RESEND_API_KEY/);
  const filesAfter = fs.existsSync(path.join(missingEnv.dir, 'mail')) ? fs.readdirSync(path.join(missingEnv.dir, 'mail')) : [];
  assert.equal(filesAfter.length, 0);

  const calls = [];
  const fetchStub = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200 };
  };
  const resendEnv = await startRelay(t, {
    devMail: false,
    resendKey: 're_test_key',
    mailFrom: 'relay@example.com',
    fetch: fetchStub,
  });
  const sent = await rpc(resendEnv, 'team.code', { email: 'user@example.com', purpose: 'login' });
  assert.equal(sent.status, 200);
  assert.deepEqual(sent.body.result, { sent: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.resend.com/emails');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer re_test_key');
  const payload = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(payload).sort(), ['from', 'subject', 'text', 'to']);
  assert.equal(payload.from, 'relay@example.com');
  assert.deepEqual(payload.to, ['user@example.com']);
  assert.match(payload.text, /\d{6}/);
  assert.ok(!JSON.stringify(sent.body).includes(payload.text.match(/\d{6}/)[0]));

  const failingEnv = await startRelay(t, {
    devMail: false,
    resendKey: 'k',
    mailFrom: 'relay@example.com',
    fetch: async () => ({ ok: false, status: 500 }),
  });
  const failed = await rpc(failingEnv, 'team.code', { email: 'user@example.com', purpose: 'login' });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error.code, 'mail_delivery_failed');
  assert.ok(!JSON.stringify(failed.body).includes('user@example.com'));
  const retry = await rpc(failingEnv, 'team.code', { email: 'user@example.com', purpose: 'login' });
  assert.equal(retry.status, 502);
  assert.equal(retry.body.error.code, 'mail_delivery_failed');

  const redirectCalls = [];
  const redirectEnv = await startRelay(t, {
    devMail: false,
    resendKey: 'k',
    mailFrom: 'relay@example.com',
    fetch: async (url, init) => {
      redirectCalls.push({ url, init });
      return { ok: false, status: 307, headers: { get: () => 'https://evil.example/redirect' } };
    },
  });
  const redirected = await rpc(redirectEnv, 'team.code', { email: 'user@example.com', purpose: 'login' });
  assert.equal(redirected.status, 502);
  assert.equal(redirected.body.error.code, 'mail_delivery_failed');
  assert.equal(redirectCalls.length, 1);
  assert.equal(redirectCalls[0].init.redirect, 'manual');
  assert.ok(!JSON.stringify(redirected.body).includes('evil.example'));

  const throwingEnv = await startRelay(t, {
    devMail: false,
    resendKey: 'k',
    mailFrom: 'relay@example.com',
    fetch: async () => { throw new Error('connect ECONNREFUSED /home/secret/path'); },
  });
  const thrown = await rpc(throwingEnv, 'team.code', { email: 'user@example.com', purpose: 'login' });
  assert.equal(thrown.status, 502);
  assert.equal(thrown.body.error.code, 'mail_delivery_failed');
  assert.ok(!JSON.stringify(thrown.body).includes('ECONNREFUSED'));
  assert.ok(!JSON.stringify(thrown.body).includes('/home/secret/path'));

  const guardDir = fs.mkdtempSync(path.join(QA_ROOT, 'guard-'));
  try {
    assert.throws(() => createRelay({ home: guardDir, host: '0.0.0.0', port: 0, devMail: true, publicUrl: 'http://127.0.0.1:5291', files: makeStubFiles() }), /DEV_MAIL/);
    assert.throws(() => createRelay({ home: guardDir, host: '127.0.0.1', port: 0, devMail: true, publicUrl: 'https://example.com', files: makeStubFiles() }), /DEV_MAIL/);
  } finally {
    fs.rmSync(guardDir, { recursive: true, force: true });
  }
});

function makeGlb() {
  const json = Buffer.from(JSON.stringify({ asset: { version: '2.0' } }), 'utf8');
  const paddedLen = Math.ceil(json.length / 4) * 4;
  const chunk = Buffer.alloc(paddedLen, 0x20);
  json.copy(chunk);
  const total = 12 + 8 + paddedLen;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(paddedLen, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  chunk.copy(out, 20);
  return out;
}

test('integration with real files module: shares, catalog, grants and inactive/removed denial', async (t) => {
  const env = await startRelay(t, { files: null });
  const admin = await registerAndLogin(env, 'admin@example.com', '13800138040');
  const owner = await registerAndLogin(env, 'owner@example.com', '13800138041');
  const member = await registerAndLogin(env, 'member@example.com', '13800138042');
  const buyer = await registerAndLogin(env, 'buyer@example.com', '13800138043');

  assert.equal((await rpc(env, 'team.create', { name: 'Real Team' }, owner.token)).status, 200);
  const teamId = (await rpc(env, 'team.state', {}, owner.token)).body.result.team.id;
  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: Date.now() + 3600000 }, admin.token)).status, 200);
  const invite = await rpc(env, 'team.invite', { email: member.email, phone: member.phone }, owner.token);
  assert.equal(invite.status, 200);
  assert.equal((await rpc(env, 'team.join', { code: invite.body.result.code }, member.token)).status, 200);

  const payload = Buffer.from('vmaker-share-payload');
  const upload = await fetch(env.base + '/v1/shares?name=' + encodeURIComponent('项目 1'), {
    method: 'PUT',
    headers: { Authorization: 'Bearer ' + owner.token, 'Content-Type': 'application/octet-stream' },
    body: payload,
  });
  assert.equal(upload.status, 200);
  assert.deepEqual(await upload.json(), { ok: true, result: { ok: true } });

  const ownerState = (await rpc(env, 'team.state', {}, owner.token)).body.result;
  assert.equal(ownerState.shares.length, 1);
  assert.equal(ownerState.shares[0].name, '项目 1');
  assert.equal(ownerState.shares[0].size, payload.length);
  const shareId = ownerState.shares[0].id;

  const memberDownload = await fetch(env.base + '/v1/shares/' + shareId, {
    headers: { Authorization: 'Bearer ' + member.token },
  });
  assert.equal(memberDownload.status, 200);
  assert.deepEqual(Buffer.from(await memberDownload.arrayBuffer()), payload);

  const crossTeam = await fetch(env.base + '/v1/shares/' + shareId, {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(crossTeam.status, 403);
  assert.equal((await crossTeam.json()).error.code, 'NO_TEAM');

  assert.equal((await rpc(env, 'team.remove', { email: member.email, phone: member.phone }, owner.token)).status, 200);
  const removedDownload = await fetch(env.base + '/v1/shares/' + shareId, {
    headers: { Authorization: 'Bearer ' + member.token },
  });
  assert.equal(removedDownload.status, 403);

  assert.equal((await rpc(env, 'team.admin.set', { teamId, paidUntil: null }, admin.token)).status, 200);
  const expiredDownload = await fetch(env.base + '/v1/shares/' + shareId, {
    headers: { Authorization: 'Bearer ' + owner.token },
  });
  assert.equal(expiredDownload.status, 403);
  assert.equal((await rpc(env, 'team.state', {}, owner.token)).body.result.shares.length, 0);

  const catalogGuest = await rpc(env, 'team.catalog', {});
  assert.equal(catalogGuest.status, 200);
  assert.deepEqual(catalogGuest.body.result, { items: [] });

  const glb = makeGlb();
  const catalogDir = path.join(env.dir, 'files', 'catalog');
  fs.mkdirSync(catalogDir, { recursive: true });
  fs.writeFileSync(path.join(catalogDir, 'catalogitem01'), glb, { mode: 0o600 });
  const db = new DatabaseSync(path.join(env.dir, 'relay.sqlite'));
  try {
    db.prepare(
      'INSERT INTO catalog_items (id, name, kind, price_cents, size, description, file_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).run('catalogitem01', 'Virtual Model', 'model', 19900, glb.length, 'demo item', 'catalogitem01', Date.now());
  } finally {
    db.close();
  }

  const guestCatalog = await rpc(env, 'team.catalog', {});
  assert.equal(guestCatalog.body.result.items.length, 1);
  assert.deepEqual(guestCatalog.body.result.items[0], {
    id: 'catalogitem01', name: 'Virtual Model', kind: 'model', priceCents: 19900,
    size: glb.length, description: 'demo item', owned: false, listed: true,
  });
  const buyerCatalogBefore = await rpc(env, 'team.catalog', {}, buyer.token);
  assert.equal(buyerCatalogBefore.body.result.items[0].owned, false);

  const noGrant = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(noGrant.status, 403);
  assert.equal((await noGrant.json()).error.code, 'NOT_PURCHASED');

  const grant = await rpc(env, 'team.admin.grant', { email: buyer.email, itemId: 'catalogitem01', enabled: true }, admin.token);
  assert.equal(grant.status, 200);
  assert.deepEqual(grant.body.result, { ok: true });
  const buyerCatalogAfter = await rpc(env, 'team.catalog', {}, buyer.token);
  assert.equal(buyerCatalogAfter.body.result.items[0].owned, true);

  const download1 = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(download1.status, 200);
  assert.deepEqual(Buffer.from(await download1.arrayBuffer()), glb);
  const download2 = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(download2.status, 200);
  assert.deepEqual(Buffer.from(await download2.arrayBuffer()), glb);

  assert.equal((await rpc(env, 'team.admin.grant', { email: buyer.email, itemId: 'catalogitem01', enabled: false }, admin.token)).status, 200);
  const afterRevoke = await fetch(env.base + '/v1/catalog/catalogitem01', {
    headers: { Authorization: 'Bearer ' + buyer.token },
  });
  assert.equal(afterRevoke.status, 403);
  assert.equal((await afterRevoke.json()).error.code, 'NOT_PURCHASED');

  for (const pathname of ['/v1/shares/a/b', '/v1/catalog/a/b']) {
    const unmatched = await fetch(env.base + pathname, {
      headers: { Authorization: 'Bearer ' + buyer.token },
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(unmatched.status, 404, pathname);
    assert.equal((await unmatched.json()).error.code, 'not_found', pathname);
  }
  const catalogGuestUnmatched = await fetch(env.base + '/v1/catalog/a/b', { signal: AbortSignal.timeout(2000) });
  assert.equal(catalogGuestUnmatched.status, 401);
});

test('password login failure rate limit is per-account, windowed and clears on success', async (t) => {
  let clock = 1700000000000;
  const env = await startRelay(t, {
    now: () => clock,
    passwordMaxFailures: 3,
    passwordFailureWindowMs: 5000,
    passwordFailureMaxEntries: 2,
  });
  const alice = await registerAndLogin(env, 'alice@example.com', '13800138050');
  const bob = await registerAndLogin(env, 'bob@example.com', '13800138051');
  await setPasswordFlow(env, alice, 'alice-password-1');
  await setPasswordFlow(env, bob, 'bob-password-1');

  const wrong1 = await loginPassword(env, alice.email, alice.phone, 'wrong-pass');
  assert.equal(wrong1.status, 401);
  assert.equal(wrong1.body.error.code, 'invalid_credentials');
  const wrong2 = await loginPassword(env, alice.email, alice.phone, 'wrong-pass');
  assert.equal(wrong2.status, 401);
  const wrong3 = await loginPassword(env, alice.email, alice.phone, 'wrong-pass');
  assert.equal(wrong3.status, 429);
  assert.equal(wrong3.body.error.code, 'rate_limited');
  assert.ok(!JSON.stringify(wrong3.body).includes(alice.email));
  assert.ok(!JSON.stringify(wrong3.body).includes('wrong-pass'));

  const blockedRight = await loginPassword(env, alice.email, alice.phone, 'alice-password-1');
  assert.equal(blockedRight.status, 429);
  assert.equal(blockedRight.body.error.code, 'rate_limited');

  const bobOk = await loginPassword(env, bob.email, bob.phone, 'bob-password-1');
  assert.equal(bobOk.status, 200);
  assert.equal(bobOk.body.result.state.user.email, bob.email);

  const ghostFailures = [];
  for (let i = 0; i < 3; i++) {
    ghostFailures.push(await loginPassword(env, 'ghost@example.com', '13800138052', 'wrong-pass'));
  }
  assert.deepEqual(ghostFailures.map((res) => res.status), [401, 401, 429]);
  const ghostBlocked = await loginPassword(env, 'ghost@example.com', '13800138052', 'wrong-pass');
  assert.equal(ghostBlocked.status, 429);
  assert.deepEqual(ghostBlocked.body, wrong3.body);

  clock += 5001;
  const aliceAgain = await loginPassword(env, alice.email, alice.phone, 'alice-password-1');
  assert.equal(aliceAgain.status, 200);
  assert.equal(aliceAgain.body.result.state.user.hasPassword, true);
  assert.equal(aliceAgain.body.result.state.team, null);

  const failBeforeReset1 = await loginPassword(env, alice.email, alice.phone, 'bad-again');
  const failBeforeReset2 = await loginPassword(env, alice.email, alice.phone, 'bad-again');
  assert.equal(failBeforeReset1.status, 401);
  assert.equal(failBeforeReset2.status, 401);
  const resetOk = await loginPassword(env, alice.email, alice.phone, 'alice-password-1');
  assert.equal(resetOk.status, 200);
  const postReset1 = await loginPassword(env, alice.email, alice.phone, 'bad-again');
  const postReset2 = await loginPassword(env, alice.email, alice.phone, 'bad-again');
  const postReset3 = await loginPassword(env, alice.email, alice.phone, 'bad-again');
  assert.deepEqual([postReset1.status, postReset2.status, postReset3.status], [401, 401, 429]);
});

test('password hashing concurrency and queue are bounded', async (t) => {
  let active = 0;
  let peak = 0;
  let total = 0;
  const hashStub = async (secret, salt) => {
    active += 1;
    total += 1;
    if (active > peak) peak = active;
    try {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return await hashSecret(secret, salt);
    } finally {
      active -= 1;
    }
  };
  const env = await startRelay(t, {
    hashSecret: hashStub,
    passwordHashConcurrency: 2,
    passwordHashQueueMax: 1,
  });
  const user = await registerAndLogin(env, 'parallel@example.com', '13800138060');
  await setPasswordFlow(env, user, 'parallel-password-1');
  active = 0;
  peak = 0;
  total = 0;

  const attempts = await Promise.all(Array.from({ length: 8 }, () => (
    loginPassword(env, user.email, user.phone, 'parallel-password-1')
  )));
  const statuses = attempts.map((res) => res.status).sort();
  assert.ok(peak <= 2, 'peak hash concurrency exceeded bound: ' + peak);
  assert.equal(peak, 2);
  assert.ok(total <= 3, 'hash ran more than concurrency plus queue: ' + total);
  assert.equal(statuses.filter((status) => status === 503).length, 5);
  assert.equal(statuses.filter((status) => status === 200).length, 3);
  const busy = attempts.find((res) => res.status === 503);
  assert.equal(busy.body.error.code, 'service_busy');
  assert.ok(!JSON.stringify(busy.body).includes('parallel@example.com'));

  const limiter = createLimiter({ maxConcurrent: 1, maxQueue: 1 });
  const gate = [];
  const first = limiter.run(() => new Promise((resolve) => gate.push(resolve)));
  const second = limiter.run(() => Promise.resolve('queued'));
  await assert.rejects(limiter.run(() => Promise.resolve('overflow')), (err) => err.code === 'limiter_busy');
  assert.equal(limiter.active, 1);
  assert.equal(limiter.queued, 1);
  gate[0]('first');
  assert.equal(await first, 'first');
  assert.equal(await second, 'queued');
  assert.equal(limiter.active, 0);
});
