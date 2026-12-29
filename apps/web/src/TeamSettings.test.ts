import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { pbkdf2Sync } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { build } from 'vite';

const chrome = process.env.VMAKER_CHROME || '/usr/bin/google-chrome';

async function until(check: () => boolean | Promise<boolean>, label: string, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error('等待超时：' + label);
}

const fixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import './ProviderSettings.css';
  import { TeamSettings } from './TeamSettings';
  createRoot(document.querySelector('#root')).render(
    <div className="providerSettingsDialog" role="dialog" aria-label="设置"><div className="providerTabPanel"><TeamSettings /></div></div>
  );
`;

const appFixture = `
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import './studio.css';
  import './v5.css';
  import './App.css';
  import './ProviderSettings.css';
  import App from './App';
  createRoot(document.querySelector('#root')).render(<App />);
`;

const publicScripts = ['text-paint.js', 'paper.js', 'type-art.js', 'media-art.js', 'motion.js', 'frame.js'];

async function mount(source = fixture, entryName = '__team_settings_fixture.tsx', scripts = false) {
  const entry = fileURLToPath(new URL('./' + entryName, import.meta.url));
  const result = await build({
    root: fileURLToPath(new URL('..', import.meta.url)),
    configFile: false,
    envFile: false,
    logLevel: 'error',
    define: { 'process.env.NODE_ENV': '"production"' },
    build: { write: false, lib: { entry, name: 'TeamSettingsFixture', formats: ['iife'] } },
    plugins: [{
      name: 'team-settings-fixture',
      resolveId: id => id === entry ? entry : null,
      load: id => id === entry ? source : null,
    }],
  });
  const bundle = Array.isArray(result) ? result[0] : result;
  assert.ok('output' in bundle);
  const browser = await chromium.launch({ executablePath: chrome, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
  const server = createServer((request, response) => {
    const name = (request.url ?? '').split('?')[0].replace(/^\//, '');
    if (scripts && publicScripts.includes(name)) {
      response.writeHead(200, { 'content-type': 'text/javascript' })
        .end(readFileSync(fileURLToPath(new URL('../public/' + name, import.meta.url))));
      return;
    }
    const tags = scripts ? publicScripts.map(script => `<script src="/${script}"></script>`).join('') : '';
    response.writeHead(200, { 'content-type': 'text/html' }).end(`<div id="root"></div>${tags}`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  page.setDefaultTimeout(6000);
  const errors: Error[] = [];
  page.on('pageerror', error => errors.push(error));
  const reload = async (path = '/') => {
    await page.goto('http://127.0.0.1:' + address.port + path);
    for (const chunk of bundle.output) {
      if (chunk.type === 'chunk') await page.addScriptTag({ content: chunk.code });
      else if (chunk.fileName.endsWith('.css')) await page.addStyleTag({ content: String(chunk.source) });
    }
  };
  return {
    page,
    reload,
    errors,
    close: async () => { server.close(); await browser.close(); },
  };
}

const guestState = { user: null, team: null, shares: [] };

function makeState(teamState: any) {
  return {
    teamState: structuredClone(teamState),
    calls: [] as { method: string; params: any }[],
    adminTeams: [] as any[],
    projects: [] as any[],
    loginError: '',
    shareGate: null as Promise<void> | null,
    codeDelivery: '' as '' | 'local',
  };
}

function wire(page: any, state: ReturnType<typeof makeState>) {
  return page.routeWebSocket('**/ws', (socket: any) => socket.onMessage(async (message: any) => {
    const { id, method, params } = JSON.parse(String(message));
    state.calls.push({ method, params: structuredClone(params ?? {}) });
    const reply = (result: unknown) => socket.send(JSON.stringify({ id, ok: true, result }));
    const fail = (msg: string) => socket.send(JSON.stringify({ id, ok: false, error: { code: 'INTERNAL_ERROR', message: msg } }));
    if (method === 'team.state') {
      reply(structuredClone(state.teamState));
      return;
    }
    if (method === 'team.code') {
      reply(state.codeDelivery === 'local' ? { sent: true, delivery: 'local' } : { sent: true });
      return;
    }
    if (method === 'team.login') {
      if (state.loginError) {
        fail(state.loginError);
        return;
      }
      const user = {
        email: params.email,
        phone: params.phone,
        hasPassword: typeof params.password === 'string',
        isAdmin: false,
      };
      state.teamState = { user, team: null, shares: [] };
      reply(structuredClone(state.teamState));
      return;
    }
    if (method === 'team.logout') {
      state.teamState = structuredClone(guestState);
      reply({ ok: true });
      return;
    }
    if (method === 'team.password') {
      if (state.teamState.user) state.teamState.user.hasPassword = true;
      reply({ ok: true });
      return;
    }
    if (method === 'team.create') {
      const user = state.teamState.user;
      state.teamState.team = {
        id: 'T-1001',
        name: params.name,
        owner: true,
        paidUntil: null,
        active: false,
        members: [{ phone: user.phone, email: user.email, owner: true }],
      };
      reply({ ok: true });
      return;
    }
    if (method === 'team.join') {
      const user = state.teamState.user;
      state.teamState.team = {
        id: 'T-2002',
        name: '同队工作室',
        owner: false,
        paidUntil: 1893456000000,
        active: true,
        members: [
          { phone: '13800000000', email: 'owner@example.com', owner: true },
          { phone: user.phone, email: user.email, owner: false },
        ],
      };
      reply({ ok: true });
      return;
    }
    if (method === 'team.invite') {
      reply({ url: 'https://team.example/join?code=INV-ABC', code: 'INV-ABC', expiresAt: 1893456000000 });
      return;
    }
    if (method === 'team.remove') {
      const team = state.teamState.team;
      if (team) {
        team.members = team.members.filter((m: any) => !(m.phone === params.phone && m.email === params.email));
      }
      reply({ ok: true });
      return;
    }
    if (method === 'team.projects') {
      reply({ projects: structuredClone(state.projects) });
      return;
    }
    if (method === 'team.share') {
      socket.send(JSON.stringify({ id, event: 'render.progress', done: 5, total: 10 }));
      if (state.shareGate) await state.shareGate;
      const project = state.projects.find((item: any) => item.id === params.projectId);
      state.teamState.shares.push({
        id: 'share-new',
        name: project?.name ?? '未知工程',
        size: 4096,
        createdAt: 1790000000000,
      });
      reply({ ok: true });
      return;
    }
    if (method === 'team.import') {
      reply({ id: 'proj-copy-1', name: '旧工程' });
      return;
    }
    if (method === 'team.admin.list') {
      reply({ teams: structuredClone(state.adminTeams) });
      return;
    }
    if (method === 'team.admin.set') {
      const target = state.adminTeams.find((item: any) => item.id === params.teamId);
      if (target) {
        target.paidUntil = params.paidUntil;
        target.active = params.paidUntil !== null;
      }
      if (state.teamState.team && state.teamState.team.id === params.teamId) {
        state.teamState.team.paidUntil = params.paidUntil;
        state.teamState.team.active = params.paidUntil !== null;
      }
      reply({ ok: true });
      return;
    }
    if (method === 'provider.settings.get') {
      reply({
        revision: 1,
        routes: { director: 'minimax', code: 'minimax', agent: 'minimax', reason: 'minimax', image: 'minimax', tts: 'minimax' },
        local: {},
        minimaxHasKey: false,
        mcodeInstalled: true,
        music: { revision: 1, provider: 'official', profiles: {} },
      });
      return;
    }
    fail('未预期请求 ' + method);
  }));
}

test('团队设置：未登录说明线下开通，支持验证码与密码登录并退出', { skip: !existsSync(chrome) }, async () => {
  const state = makeState(guestState);
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.getByText('邮箱与手机号需要同时提供。').waitFor();
    assert.equal(await page.getByText('负责人和成员不能自助开通').count(), 0);
    assert.equal(await page.getByText('团队权益需线下收款开通。').count(), 0);
    const loginForm = page.locator('form[aria-label="团队登录"]');
    await loginForm.locator('input[autocomplete="email"]').fill('buyer@example.com');
    await loginForm.locator('input[autocomplete="tel"]').fill('13800138000');
    await loginForm.getByRole('button', { name: '发送验证码' }).click();
    await until(() => state.calls.some(call => call.method === 'team.code'), 'sent login code');
    assert.deepEqual(state.calls.find(call => call.method === 'team.code')?.params,
      { email: 'buyer@example.com', purpose: 'login' });
    await page.getByText('验证码已发送至 buyer@example.com').waitFor();
    await loginForm.locator('input[autocomplete="one-time-code"]').fill('123456');
    await loginForm.getByRole('button', { name: '验证码登录' }).click();
    await page.getByRole('button', { name: '退出登录' }).waitFor();
    await page.getByText('负责人和成员不能自助开通').waitFor();
    const loginCall = state.calls.find(call => call.method === 'team.login');
    assert.deepEqual(loginCall?.params, { email: 'buyer@example.com', phone: '13800138000', code: '123456' });
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    await page.getByRole('button', { name: '退出登录' }).click();
    await page.getByText('邮箱与手机号需要同时提供。').waitFor();
    assert.ok(state.calls.some(call => call.method === 'team.logout'));

    await page.getByRole('button', { name: '密码', exact: true }).click();
    const relogin = page.locator('form[aria-label="团队登录"]');
    await relogin.locator('input[autocomplete="email"]').fill('buyer@example.com');
    await relogin.locator('input[autocomplete="tel"]').fill('13800138000');
    await relogin.locator('input[autocomplete="current-password"]').fill('secret-pass');
    await relogin.getByRole('button', { name: '密码登录' }).click();
    await page.getByRole('button', { name: '退出登录' }).waitFor();
    const passwordLogin = state.calls.filter(call => call.method === 'team.login')[1];
    assert.deepEqual(passwordLogin?.params, { email: 'buyer@example.com', phone: '13800138000', password: 'secret-pass' });
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('团队设置：创建未开通团队查看编号，粘贴邀请链接加入，密码每次需新验证码', { skip: !existsSync(chrome) }, async () => {
  const user = { email: 'owner@example.com', phone: '13800000000', hasPassword: false, isAdmin: false };
  const state = makeState({ user, team: null, shares: [] });
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.getByText('平台管理员 · 团队开通管理').waitFor({ state: 'detached' });
    const createForm = page.locator('form[aria-label="创建团队"]');
    await createForm.locator('input').fill('星辰工作室');
    await createForm.getByRole('button', { name: '创建团队' }).click();
    await until(() => state.calls.some(call => call.method === 'team.create'), 'created team');
    assert.deepEqual(state.calls.find(call => call.method === 'team.create')?.params, { name: '星辰工作室' });
    await page.getByText('T-1001').waitFor();
    await page.getByText('团队当前不可用。').waitFor();
    assert.equal(await page.locator('summary', { hasText: '邀请成员' }).count(), 0);
    assert.equal(await page.getByRole('heading', { name: /项目分享/ }).count(), 0);

    state.teamState = { user, team: null, shares: [] };
    await reload();
    const joinForm = page.locator('form[aria-label="加入团队"]');
    await joinForm.locator('input').fill('https://team.example/join?code=ABC-123');
    await joinForm.getByRole('button', { name: '加入团队' }).click();
    await until(() => state.calls.some(call => call.method === 'team.join'), 'joined team');
    assert.deepEqual(state.calls.find(call => call.method === 'team.join')?.params, { code: 'ABC-123' });
    await page.getByText('同队工作室').waitFor();
    await page.getByRole('heading', { name: /项目分享/ }).waitFor();

    await page.locator('summary', { hasText: '设置登录密码' }).click();
    const passwordForm = page.locator('form').filter({ has: page.locator('input[autocomplete="new-password"]') });
    await passwordForm.waitFor();
    assert.equal(await passwordForm.getByRole('button', { name: '保存密码' }).isDisabled(), true);
    await passwordForm.getByRole('button', { name: '发送邮箱验证码' }).click();
    await until(() => state.calls.some(call => call.method === 'team.code' && call.params.purpose === 'password'), 'password code sent');
    assert.deepEqual(state.calls.find(call => call.method === 'team.code' && call.params.purpose === 'password')?.params,
      { email: 'owner@example.com', purpose: 'password' });
    await passwordForm.locator('input[autocomplete="one-time-code"]').fill('111111');
    const passwordInputs = passwordForm.locator('input[autocomplete="new-password"]');
    await passwordInputs.nth(0).fill('new-password-1');
    await passwordInputs.nth(1).fill('new-password-1');
    await passwordForm.getByRole('button', { name: '保存密码' }).click();
    await until(() => state.calls.some(call => call.method === 'team.password'), 'password saved');
    assert.deepEqual(state.calls.find(call => call.method === 'team.password')?.params,
      { code: '111111', password: 'new-password-1' });
    await page.getByText('密码已保存。').waitFor();
    await page.getByRole('heading', { name: '修改登录密码' }).or(page.locator('summary', { hasText: '修改登录密码' })).first().waitFor();
    assert.equal(await passwordForm.getByRole('button', { name: '确认修改密码' }).isDisabled(), true);
    assert.equal(await passwordForm.locator('input[autocomplete="one-time-code"]').inputValue(), '');
    await passwordForm.getByRole('button', { name: '发送邮箱验证码' }).click();
    await until(() => state.calls.filter(call => call.method === 'team.code' && call.params.purpose === 'password').length === 2, 'second password code');
    assert.equal(state.calls.filter(call => call.method === 'team.password').length, 1);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('团队设置：负责人邀请复制、双字段确认解绑、分享进度与导入提示', { skip: !existsSync(chrome) }, async () => {
  const owner = { email: 'owner@example.com', phone: '13800000000', hasPassword: true, isAdmin: false };
  const state = makeState({
    user: owner,
    team: {
      id: 'T-2002',
      name: '同队工作室',
      owner: true,
      paidUntil: 1893456000000,
      active: true,
      members: [
        { phone: owner.phone, email: owner.email, owner: true },
        { phone: '13900000001', email: 'bob@example.com', owner: false },
      ],
    },
    shares: [{ id: 'share-old', name: '旧工程', size: 2048, createdAt: 1760000000000 }],
  });
  state.projects = [{ id: 'proj-1', name: '演示工程', revision: 3 }];
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.getByText('T-2002').waitFor();
    await page.getByText('1893456000000', { exact: false }).waitFor({ state: 'detached' });
    assert.equal(await page.getByText('平台管理员 · 团队开通管理').count(), 0);

    const ownerRow = page.locator('li.teamMember').filter({ hasText: 'owner@example.com' });
    assert.equal(await ownerRow.getByRole('button', { name: '解绑' }).count(), 0);

    await page.locator('summary', { hasText: '邀请成员' }).click();
    const inviteForm = page.locator('form[aria-label="邀请成员"]');
    await inviteForm.locator('input[type="email"]').fill('bob@example.com');
    await inviteForm.locator('input[type="tel"]').fill('13900000001');
    await inviteForm.getByRole('button', { name: '生成邀请' }).click();
    await until(() => state.calls.some(call => call.method === 'team.invite'), 'invite created');
    assert.deepEqual(state.calls.find(call => call.method === 'team.invite')?.params,
      { email: 'bob@example.com', phone: '13900000001' });
    const linkInput = inviteForm.locator('input[readonly]').nth(0);
    const codeInput = inviteForm.locator('input[readonly]').nth(1);
    assert.equal(await linkInput.inputValue(), 'https://team.example/join?code=INV-ABC');
    assert.equal(await codeInput.inputValue(), 'INV-ABC');
    await page.evaluate("window.__copied=''; Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:function(v){window.__copied=v; return Promise.resolve();}}});");
    await inviteForm.getByRole('button', { name: '复制链接' }).click();
    await page.getByText('邀请链接已复制').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__copied), 'https://team.example/join?code=INV-ABC');
    await inviteForm.getByRole('button', { name: '复制邀请码' }).click();
    await page.getByText('邀请码已复制').waitFor();
    assert.equal(await page.evaluate(() => (window as any).__copied), 'INV-ABC');

    const bobRow = page.locator('li.teamMember').filter({ hasText: 'bob@example.com' });
    await bobRow.getByRole('button', { name: '解绑' }).click();
    assert.equal(state.calls.filter(call => call.method === 'team.remove').length, 0);
    const confirmBox = bobRow.getByRole('group', { name: '确认解绑 bob@example.com' });
    await confirmBox.waitFor();
    await confirmBox.getByText('手机号：13900000001').waitFor();
    await confirmBox.getByText('邮箱：bob@example.com').waitFor();
    await confirmBox.getByRole('button', { name: '取消' }).click();
    await confirmBox.waitFor({ state: 'detached' });
    assert.equal(state.calls.filter(call => call.method === 'team.remove').length, 0);
    await bobRow.getByRole('button', { name: '解绑' }).click();
    await bobRow.getByRole('button', { name: '确认解绑' }).click();
    await until(() => state.calls.some(call => call.method === 'team.remove'), 'member removed');
    assert.deepEqual(state.calls.find(call => call.method === 'team.remove')?.params,
      { phone: '13900000001', email: 'bob@example.com' });
    await until(async () => await page.locator('li.teamMember').filter({ hasText: 'bob@example.com' }).count() === 0, 'bob row gone');

    await page.locator('summary', { hasText: '分享已保存工程' }).click();
    await until(() => state.calls.some(call => call.method === 'team.projects'), 'projects loaded');
    const projectRow = page.locator('li.teamProject').filter({ hasText: '演示工程' });
    await projectRow.waitFor();
    let releaseShare!: () => void;
    state.shareGate = new Promise<void>(resolve => { releaseShare = resolve; });
    const shareButton = projectRow.getByRole('button', { name: '分享给同队' });
    await shareButton.click();
    await until(() => state.calls.some(call => call.method === 'team.share'), 'share started');
    assert.deepEqual(state.calls.find(call => call.method === 'team.share')?.params, { projectId: 'proj-1' });
    await projectRow.getByText('正在打包上传 50%').waitFor();
    const uploadingButton = projectRow.getByRole('button', { name: '正在上传…' });
    assert.equal(await uploadingButton.isDisabled(), true);
    await uploadingButton.evaluate((el: HTMLButtonElement) => el.click());
    assert.equal(state.calls.filter(call => call.method === 'team.share').length, 1);
    releaseShare();
    await page.getByText('已分享「演示工程」到团队，同队成员可导入副本。').waitFor();
    const newShareRow = page.locator('li.teamShare').filter({ hasText: '演示工程' });
    await newShareRow.waitFor();

    const oldShareRow = page.locator('li.teamShare').filter({ hasText: '旧工程' });
    await oldShareRow.getByRole('button', { name: '导入副本' }).click();
    await until(() => state.calls.some(call => call.method === 'team.import'), 'import called');
    assert.deepEqual(state.calls.find(call => call.method === 'team.import')?.params, { shareId: 'share-old' });
    await page.getByText('已导入「旧工程」为独立工程副本（编号 proj-copy-1），请在工程列表打开。').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('团队设置：平台管理员按目标团队设置到期与停用', { skip: !existsSync(chrome) }, async () => {
  const admin = { email: 'admin@example.com', phone: '13800000000', hasPassword: true, isAdmin: true };
  const state = makeState({ user: admin, team: null, shares: [] });
  state.adminTeams = [
    { id: 'team-a', name: 'A 团队', paidUntil: 1893456000000, active: true },
    { id: 'team-b', name: 'B 团队', paidUntil: null, active: false },
  ];
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.locator('summary', { hasText: '平台管理员 · 团队开通管理' }).click();
    await until(() => state.calls.some(call => call.method === 'team.admin.list'), 'admin list loaded');
    const rowA = page.locator('li.teamAdminItem').filter({ hasText: 'A 团队' });
    const rowB = page.locator('li.teamAdminItem').filter({ hasText: 'B 团队' });
    await rowA.waitFor();
    await rowB.waitFor();
    assert.equal(await rowA.getByRole('button', { name: '续期 / 修改到期' }).count(), 1);
    assert.equal(await rowB.getByRole('button', { name: '开通 / 设置到期' }).count(), 1);
    assert.equal(await rowB.getByRole('button', { name: '已停用' }).isDisabled(), true);

    await rowA.getByRole('button', { name: '停用' }).click();
    assert.equal(state.calls.filter(call => call.method === 'team.admin.set').length, 0);
    const confirmDisable = rowA.getByRole('group', { name: '确认停用 A 团队' });
    await confirmDisable.waitFor();
    await confirmDisable.getByText('目标编号：team-a').waitFor();
    await confirmDisable.getByRole('button', { name: '确认停用团队' }).click();
    await until(() => state.calls.some(call => call.method === 'team.admin.set'), 'disabled team');
    assert.deepEqual(state.calls.find(call => call.method === 'team.admin.set')?.params,
      { teamId: 'team-a', paidUntil: null });
    await page.getByText('已停用团队「A 团队」，团队功能立即关闭。').waitFor();
    await until(async () => await rowA.getByRole('button', { name: '已停用' }).isDisabled(), 'row A stopped');

    await rowB.getByRole('button', { name: '开通 / 设置到期' }).click();
    const editor = page.locator('form[aria-label="设置 B 团队 到期时间"]');
    await editor.waitFor();
    await editor.getByText('目标团队：B 团队').waitFor();
    await editor.getByText('编号：team-b').waitFor();
    const expiry = '2027-06-30T12:30';
    await editor.locator('input[type="datetime-local"]').fill(expiry);
    await editor.getByRole('button', { name: '确认开通 / 续期' }).click();
    await until(() => state.calls.filter(call => call.method === 'team.admin.set').length === 2, 'renewed team');
    const renewCall = state.calls.filter(call => call.method === 'team.admin.set')[1];
    assert.equal(renewCall?.params.teamId, 'team-b');
    assert.equal(renewCall?.params.paidUntil, new Date(expiry).getTime());
    await page.getByText('已开通/续期团队「B 团队」').waitFor();
    await until(async () => await rowB.getByText('已开通', { exact: true }).count() === 1, 'row B active');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('团队设置：本机联调验证码写入 Relay 本地收件箱，发送按钮均明确提示且不自动发送', { skip: !existsSync(chrome) }, async () => {
  const state = makeState(guestState);
  state.codeDelivery = 'local';
  const { page, reload, errors, close } = await mount();
  try {
    await wire(page, state);
    await reload();
    await page.getByText('邮箱与手机号需要同时提供。').waitFor();
    assert.equal(state.calls.filter(call => call.method === 'team.code').length, 0);
    const loginForm = page.locator('form[aria-label="团队登录"]');
    await loginForm.locator('input[autocomplete="email"]').fill('buyer@example.com');
    await loginForm.locator('input[autocomplete="tel"]').fill('13800138000');
    await loginForm.getByRole('button', { name: '发送验证码' }).click();
    await until(() => state.calls.some(call => call.method === 'team.code'), 'local login code sent');
    await page.getByText('本机联调，验证码已写入 Relay 本地收件箱，未发外部邮件').waitFor();
    assert.equal(await page.getByText('验证码已发送至 buyer@example.com').count(), 0);
    await loginForm.locator('input[autocomplete="one-time-code"]').fill('123456');
    await loginForm.getByRole('button', { name: '验证码登录' }).click();
    await page.getByRole('button', { name: '退出登录' }).waitFor();
    await page.locator('summary', { hasText: '设置登录密码' }).click();
    const passwordForm = page.locator('form[aria-label="设置登录密码"]');
    assert.equal(state.calls.filter(call => call.method === 'team.code' && call.params.purpose === 'password').length, 0);
    await passwordForm.getByRole('button', { name: '发送邮箱验证码' }).click();
    await until(() => state.calls.some(call => call.method === 'team.code' && call.params.purpose === 'password'), 'local password code sent');
    await page.getByText('本机联调，验证码已写入 Relay 本地收件箱，未发外部邮件').waitFor();
    assert.equal(await passwordForm.getByText('验证码已发送至').count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('设置深链：登录前提示邀请、登录后预填但不自动加入，普通打开仍默认模型', { skip: !existsSync(chrome) }, async () => {
  const inviteCode = 'Invite_Code-12345';
  const state = makeState(guestState);
  const { page, reload, errors, close } = await mount(appFixture, '__team_settings_app_fixture.tsx', true);
  try {
    await wire(page, state);
    await reload('/#team-invite=' + inviteCode);
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    assert.equal(await page.getByRole('tab', { name: '团队设置' }).getAttribute('aria-selected'), 'true');
    assert.equal(await page.evaluate(() => location.hash), '');
    await page.getByText('已收到团队邀请。').waitFor();
    const bodyText = await page.locator('body').innerText();
    assert.equal(bodyText.includes(inviteCode), false);
    assert.equal(state.calls.filter(call => call.method === 'team.join').length, 0);
    assert.equal(await page.evaluate(() => localStorage.length), 0);

    const loginForm = page.locator('form[aria-label="团队登录"]');
    await loginForm.locator('input[autocomplete="email"]').fill('invitee@example.com');
    await loginForm.locator('input[autocomplete="tel"]').fill('13900139000');
    await loginForm.locator('input[autocomplete="one-time-code"]').fill('123456');
    await loginForm.getByRole('button', { name: '验证码登录' }).click();
    await page.getByRole('button', { name: '退出登录' }).waitFor();
    const joinForm = page.locator('form[aria-label="加入团队"]');
    await joinForm.waitFor();
    await page.getByText('已预填收到的邀请码').waitFor();
    assert.equal(await joinForm.locator('input').inputValue(), inviteCode);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(state.calls.filter(call => call.method === 'team.join').length, 0);
    assert.equal(await page.evaluate(() => localStorage.length), 0);
    await joinForm.getByRole('button', { name: '加入团队' }).click();
    await until(() => state.calls.some(call => call.method === 'team.join'), 'invite joined after confirm');
    assert.deepEqual(state.calls.find(call => call.method === 'team.join')?.params, { code: inviteCode });

    await page.getByRole('tab', { name: '模型设置' }).click();
    assert.equal(await page.getByRole('tab', { name: '模型设置' }).getAttribute('aria-selected'), 'true');
    await page.getByRole('tab', { name: '团队设置' }).click();
    assert.equal(await page.getByRole('tab', { name: '团队设置' }).getAttribute('aria-selected'), 'true');
    await dialog.getByRole('button', { name: '关闭' }).click();
    await dialog.waitFor({ state: 'detached' });
    await page.locator('#musicSettings').click();
    const reopened = page.getByRole('dialog', { name: '设置' });
    await reopened.waitFor();
    assert.equal(await page.getByRole('tab', { name: '模型设置' }).getAttribute('aria-selected'), 'true');

    await page.evaluate(() => { location.hash = '#team-invite=bad'; });
    await page.waitForTimeout(150);
    assert.equal(await page.evaluate(() => location.hash), '');
    assert.equal(await page.getByRole('tab', { name: '模型设置' }).getAttribute('aria-selected'), 'true');
    await reload('/?case=bad#team-invite=bad');
    assert.equal(await page.getByRole('dialog', { name: '设置' }).count(), 0);
    assert.equal(await page.evaluate(() => location.hash), '');

    await page.locator('#musicSettings').waitFor();
    state.teamState = structuredClone(guestState);
    await page.evaluate(code => { location.hash = '#team-invite=' + code; }, 'HashChange_Code-1');
    await page.getByRole('dialog', { name: '设置' }).waitFor();
    assert.equal(await page.getByRole('tab', { name: '团队设置' }).getAttribute('aria-selected'), 'true');
    await page.getByText('已收到团队邀请。').waitFor();
    assert.equal(await page.evaluate(() => location.hash), '');
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});

test('设置深链：锁屏时必须先输入 PIN，解锁后才打开团队设置', { skip: !existsSync(chrome) }, async () => {
  const inviteCode = 'Locked_Invite-9';
  const state = makeState(guestState);
  const { page, reload, errors, close } = await mount(appFixture, '__team_settings_app_fixture.tsx', true);
  try {
    await wire(page, state);
    await reload('/');
    const salt = Buffer.from(Array.from({ length: 16 }, (_, i) => i));
    const hash = pbkdf2Sync('1234', salt, 120000, 32, 'sha256').toString('base64');
    const config = JSON.stringify({
      version: 1,
      salt: salt.toString('base64'),
      hash,
      iterations: 120000,
      createdAt: Date.now(),
    });
    await page.evaluate(({ config }) => {
      localStorage.setItem('vmaker.workspaceLock.config.v1', config);
      localStorage.setItem('vmaker.workspaceLock.state.v1', JSON.stringify({ locked: true, updatedAt: Date.now() }));
    }, { config });
    await reload('/?case=lock#team-invite=' + inviteCode);
    await page.getByText('工作台已锁定').waitFor();
    assert.equal(await page.getByRole('dialog', { name: '设置' }).count(), 0);
    assert.equal(await page.evaluate(() => location.hash), '');
    await page.locator('#workspaceLockUnlockPin').fill('1234');
    await page.getByRole('button', { name: '解锁' }).click();
    const dialog = page.getByRole('dialog', { name: '设置' });
    await dialog.waitFor();
    assert.equal(await page.getByRole('tab', { name: '团队设置' }).getAttribute('aria-selected'), 'true');
    await page.getByText('已收到团队邀请。').waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await close();
  }
});
