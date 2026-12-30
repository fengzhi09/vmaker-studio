import { rm } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer, WebSocket } from 'ws';
import { ProjectSchema, nextCopyName, totalFrames } from '@vmaker/shared';
import type { Project } from '@vmaker/shared';
import { StoreError, type ProjectStore } from './store.js';
import { renderMp4, type RenderPreset } from './render.js';
import { dispatchAI } from './assets.js';
import { dispatchScene } from './objects.js';
import { dispatchMusic } from './music.js';
import { readMusicSettings, saveMusicSettings } from './music-settings.js';
import { readProviderSettings, saveProviderSettings } from './provider-settings.js';
import { createLibrary } from './library.js';
import { createAudioLibrary } from './audio-library.js';
import { createWorkspaces } from './workspaces.js';
import { createCharacterParts } from './character-parts.js';
import { createModels } from './models.js';
import { createModelRig } from './model-rig.js';
import { dispatchTripo } from './tripo.js';
import type { runTripo } from './tripo-transport.js';
import { generateModel } from './model-program.js';
import { evalScultaRpc, generateScultaModel, getScultaStatus } from './sculta.js';
import { replaceModel, rerenderModel } from './model-replace.js';
import { reviewModel } from './model-review.js';
import { inspectModel } from './model-inspection.js';
import { auditIndustrialModel, fitPropAssembly, reconstructProp, reconstructStatus } from './reconstruction.js';
import { lookupDensityProfile, readDensityCatalog } from './density-catalog.js';
import { repairModel } from './model-repair.js';
import { findVersion, finish, list as listRepairs, withRepairOwner } from './repair-history.js';
import { buildCharacter, designCharacter } from './characters.js';
import { buildScene, designScene } from './scenes.js';
import { getDemoProject, listDemoProjects } from './demos.js';
import { composeAction } from './character-plan.js';
import { studyCharacter } from './character-study.js';
import { designOutfit, fitOutfit } from './outfits.js';
import { createFilms } from './film.js';
import { listUsage, usageOverview, UsageContextSchema, type UsageContext } from './usage.js';
import { createPublish, PublishError } from './publish.js';
import { createTeamRelay, TeamRelayError } from './team-relay.js';
import { cloneSeriesAssets, exportAssetPack, importAssetPack } from './asset-pack.js';
import { checkProjectMedia } from './project-import.js';
import { createMcpAccess, isMcpMethodAllowed } from './mcp-access.js';

export interface RouteOptions {
  store: ProjectStore;
  port: number;
  exportsDir: string;
  tripoTransport?: typeof runTripo;
  render?: typeof renderMp4;
}

export interface Routes {
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  dispose(): void;
}

interface RenderTask {
  requestId: string;
  ws: WebSocket;
  controller: AbortController;
  fileName: string;
  filePath: string;
  cancelled: boolean;
}

interface PendingRender {
  requestId: string;
  ws: WebSocket;
  project: Project;
  mute: boolean;
  agent: boolean;
  preset: RenderPreset;
}

/** 仅本机自动导出可显式选择排队；单活渲染 + 有界等待队列。 */
const MAX_RENDER_QUEUE = 3;

const HANDLED = Symbol('handled');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCENE_METHODS = new Set(['scene.info', 'scene.preview', 'scene.render', 'scene.suggest']);
const AI_METHODS = new Set([
  'character.design.one',
  'character.study.one',
  'character.build.one',
  'character.plan.one',
  'character.outfit.one',
  'character.fit.one',
  'scene.design.one',
  'scene.build.one',
  'model.generate.one',
  'model.sculta.status',
  'model.sculta.generate',
  'model.sculta.eval',
  'model.replace.one',
  'model.rerender.one',
  'model.review.one',
  'model.repair.one',
  'model.inspect.one',
  'model.reconstruct.one',
  'model.reconstruct.status',
  'model.assembly.fit',
  'model.industrial.audit',
  'model.density.catalog',
  'model.density.lookup',
  'tripo.status',
  'tripo.balance',
  'tripo.create',
  'tripo.create.image',
  'tripo.rig',
  'tripo.animate',
  'tripo.task',
  'tripo.download',
  'media.ai.status',
  'media.music.status',
]);
const USAGE_METHODS = new Set([
  'media.voice.generate', 'media.music.generate',
  'media.script.generate', 'media.animation.generate', 'media.video.generate', 'media.ai.suggest', 'media.image.generate',
  'media.storyboard.plan',
]);
const MAX_AI_CONCURRENCY = 4;
const MCP_TOKEN_METHODS = new Set(['mcp.token.status', 'mcp.token.generate', 'mcp.token.revoke']);

class ProtocolError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ProtocolError';
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function sanitizeMessage(raw: string): string {
  let s = raw;
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  s = s.replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, '***');
  s = s.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '***');
  s = s.replace(/((?:api[_-]?key|token|secret|authorization|password|credential)\s*[:=]\s*)[^\s,;'"&]+/gi, '$1***');
  if (s.length > 300) s = s.slice(0, 300) + '…';
  return s;
}

function codedError(err: unknown): { code: string; message: string } | null {
  if (isRecord(err) && typeof err.code === 'string' && err.code.length > 0) {
    return { code: err.code, message: sanitizeMessage(errorMessage(err, '操作失败')) };
  }
  return null;
}

export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) return false;
  const value = hostHeader.trim().toLowerCase();
  if (value.startsWith('[')) return false;
  const idx = value.lastIndexOf(':');
  const hostname = idx === -1 ? value : value.slice(0, idx);
  const portPart = idx === -1 ? undefined : value.slice(idx + 1);
  if (hostname !== '127.0.0.1' && hostname !== 'localhost') return false;
  if (portPart === undefined) return port === 80;
  return /^\d+$/.test(portPart) && Number(portPart) === port;
}

export function isAllowedOrigin(origin: string | undefined, port: number): boolean {
  if (origin === undefined) return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:') return false;
  if (url.username !== '' || url.password !== '') return false;
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') return false;
  const effectivePort = url.port === '' ? 80 : Number(url.port);
  if (effectivePort !== port) return false;
  return url.pathname === '/' && url.search === '' && url.hash === '';
}

export function sendText(res: ServerResponse, status: number, body: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const buf = Buffer.from(body, 'utf8');
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Content-Length', buf.length);
  res.end(buf);
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  try {
    ws.send(JSON.stringify(payload));
  } catch (err) {
    console.error('发送 WebSocket 消息失败', err instanceof Error ? err.name : '未知错误');
  }
}

function sendError(ws: WebSocket, id: string, code: string, message: string): void {
  sendJson(ws, { id, ok: false, error: { code, message } });
}

function parseProject(value: unknown): Project {
  if (value === undefined || value === null) {
    throw new ProtocolError('BAD_REQUEST', '缺少 project 参数');
  }
  const parsed = ProjectSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue && issue.path.length > 0 ? issue.path.join('.') : 'project';
    throw new ProtocolError('BAD_REQUEST', `工程数据不合法（${where}: ${issue ? issue.message : '格式错误'}）`);
  }
  return parsed.data as Project;
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    if (!socket.destroyed && socket.writable) {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } catch (err) {
    console.error('拒绝 WebSocket 升级失败', err instanceof Error ? err.name : '未知错误');
  }
  socket.destroy();
}

export function createRoutes(options: RouteOptions): Routes {
  const { store, port, exportsDir } = options;
  const render = options.render ?? renderMp4;
  const mediaRoot = path.dirname(exportsDir);
  const films = createFilms(mediaRoot);
  const library = createLibrary(mediaRoot);
  const audioLibrary = createAudioLibrary(mediaRoot);
  const workspaces = createWorkspaces(mediaRoot);
  const parts = createCharacterParts(mediaRoot);
  const models = createModels(mediaRoot);
  const rigging = createModelRig(mediaRoot);
  const publish = createPublish({ exportsDir, mediaRoot });
  const teamRelay = createTeamRelay({ store, mediaRoot });
  const mcpAccess = createMcpAccess(mediaRoot);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const mcpWss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
  const adminConnections = new WeakSet<WebSocket>();
  const mcpClients = new Set<WebSocket>();
  let active: RenderTask | null = null;
  const renderQueue: PendingRender[] = [];
  let aiActive = 0;
  const aiTasks = new Map<WebSocket, Set<AbortController>>();
  const reviewingRepairs = new Set<string>();

  async function runRender(task: RenderTask, project: Project, mute: boolean, agent: boolean, preset: RenderPreset): Promise<void> {
    let failure = null as { code: string; message: string } | null;
    let mix;
    try {
      mix = await render(
        project,
        task.filePath,
        (done, total) => {
          if (active !== task || task.cancelled || task.controller.signal.aborted) return;
          sendJson(task.ws, { event: 'render.progress', id: task.requestId, done, total });
        },
        task.controller.signal,
        mute,
        agent,
        preset,
      );
    } catch (err) {
      if (!task.cancelled && !task.controller.signal.aborted) {
        const detail = sanitizeMessage(errorMessage(err, '未知错误'));
        console.error('渲染失败：', detail);
        failure = { code: 'RENDER_FAILED', message: `渲染失败：${detail}` };
      }
    }
    const cancelled = task.cancelled || task.controller.signal.aborted;
    if (cancelled || failure !== null) {
      try {
        await rm(task.filePath, { force: true });
      } catch (err) {
        console.error('清理渲染临时文件失败', err instanceof Error ? err.name : '未知错误');
      }
    }
    if (active === task) active = null;
    if (cancelled) {
      sendError(task.ws, task.requestId, 'CANCELLED', '渲染已取消');
    } else if (failure !== null) {
      sendError(task.ws, task.requestId, failure.code, failure.message);
    } else {
      sendJson(task.ws, {
        id: task.requestId,
        ok: true,
        result: { url: `/exports/${task.fileName}`, frames: totalFrames(project.shots), mix },
      });
    }
    drainRenderQueue();
  }

  function startRender(entry: PendingRender): void {
    const fileName = `${randomUUID()}.mp4`;
    const task: RenderTask = {
      requestId: entry.requestId,
      ws: entry.ws,
      controller: new AbortController(),
      fileName,
      filePath: path.join(exportsDir, fileName),
      cancelled: false,
    };
    active = task;
    void runRender(task, entry.project, entry.mute, entry.agent, entry.preset);
  }

  function notifyRenderQueue(): void {
    renderQueue.forEach((entry, index) => {
      sendJson(entry.ws, { event: 'render.queued', id: entry.requestId, position: index + 1 });
    });
  }

  function drainRenderQueue(): void {
    if (active !== null) return;
    while (renderQueue.length > 0) {
      const next = renderQueue.shift()!;
      if (next.ws.readyState !== WebSocket.OPEN) continue;
      sendJson(next.ws, { event: 'render.started', id: next.requestId });
      notifyRenderQueue();
      startRender(next);
      return;
    }
  }

  function abortOwnedBy(ws: WebSocket): void {
    if (active !== null && active.ws === ws && !active.cancelled) {
      active.cancelled = true;
      active.controller.abort();
    }
    let removed = false;
    for (let i = renderQueue.length - 1; i >= 0; i -= 1) {
      if (renderQueue[i]!.ws === ws) {
        renderQueue.splice(i, 1);
        removed = true;
      }
    }
    if (removed) notifyRenderQueue();
  }

  function abortAI(ws: WebSocket): void {
    const set = aiTasks.get(ws);
    if (set) {
      aiTasks.delete(ws);
      for (const controller of set) {
        if (!controller.signal.aborted) controller.abort();
      }
    }
    abortOwnedBy(ws);
  }

  function invalidateMcpOperations(): void {
    for (const client of mcpClients) abortOwnedBy(client);
  }

  function abortAllAI(): void {
    for (const set of aiTasks.values()) {
      for (const controller of set) {
        if (!controller.signal.aborted) controller.abort();
      }
    }
    aiTasks.clear();
  }

  async function repairOne(params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (signal.aborted) throw new Error('操作已取消');
    return withRepairOwner(() => repairModel(params, mediaRoot, signal));
  }

  async function reviewOne(params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
    if (params.repairId === undefined) return await reviewModel(params, mediaRoot, signal);
    const repairId = params.repairId;
    if (typeof repairId !== 'string' || !UUID_RE.test(repairId)) {
      throw new StoreError('BAD_REQUEST', '修复版本编号无效。');
    }
    const version = await findVersion(mediaRoot, repairId, signal);
    if (version === undefined) throw new StoreError('NOT_FOUND', '未找到对应的修复版本。');
    if (version.review !== undefined) {
      throw new StoreError('CONFLICT', '该修复版本已完成 M4 复验，每轮最多复验一次。');
    }
    const input = { ...params };
    delete input.repairId;
    if (typeof input.action !== 'string' || input.action.trim() !== version.action.trim()) {
      throw new StoreError('BAD_REQUEST', '复验动作必须与修复版本一致。');
    }
    const inspection = input.inspection;
    if (!isRecord(inspection) || inspection.src !== version.src || inspection.key !== version.key) {
      throw new StoreError('BAD_REQUEST', '复验几何检查必须使用修复后的新模型编号和动作标识。');
    }
    const lock = path.resolve(mediaRoot) + '\0' + version.id;
    if (reviewingRepairs.has(lock)) throw new StoreError('BUSY', '该修复版本正在复验，请等待完成。');
    reviewingRepairs.add(lock);
    try {
      const result = await reviewModel(input, mediaRoot, signal);
      await finish(mediaRoot, version.id, result, signal);
      return result;
    } finally {
      reviewingRepairs.delete(lock);
    }
  }

  async function runAI(
    ws: WebSocket,
    requestId: string,
    method: string,
    params: Record<string, unknown>,
    context?: UsageContext,
  ): Promise<unknown> {
    if (active !== null && active.ws === ws) {
      throw new ProtocolError('BUSY', '当前连接正在导出视频，请等待完成或取消后再试');
    }
    if (aiTasks.has(ws)) {
      throw new ProtocolError('BUSY', '当前连接已有 AI 操作进行中，请等待完成');
    }
    if (aiActive >= MAX_AI_CONCURRENCY) {
      throw new ProtocolError('BUSY', 'AI 服务当前繁忙，请稍后再试');
    }
    const controller = new AbortController();
    aiTasks.set(ws, new Set([controller]));
    aiActive += 1;
    try {
      if (method === 'character.design.one') return await designCharacter(params, mediaRoot, controller.signal);
      if (method === 'character.study.one') return await studyCharacter(params, mediaRoot, controller.signal);
      if (method === 'character.build.one') return await buildCharacter(params, mediaRoot, controller.signal);
      if (method === 'character.plan.one') return await composeAction(params, mediaRoot, controller.signal);
      if (method === 'character.outfit.one') return await designOutfit(params, mediaRoot, controller.signal);
      if (method === 'character.fit.one') return await fitOutfit(params, mediaRoot, controller.signal);
      if (method === 'scene.design.one') return await designScene(params, mediaRoot, controller.signal);
      if (method === 'scene.build.one') return await buildScene(params, mediaRoot, controller.signal);
      if (method === 'model.generate.one') return await generateModel(params, mediaRoot, controller.signal);
      if (method === 'model.sculta.status') {
        const sculta = await getScultaStatus(controller.signal);
        return { sculta };
      }
      if (method === 'model.sculta.generate') return await generateScultaModel(params, mediaRoot, controller.signal);
      if (method === 'model.sculta.eval') return await evalScultaRpc(params, mediaRoot, controller.signal);
      if (method === 'model.replace.one') return await replaceModel(mediaRoot, params, controller.signal, progress => {
        if (controller.signal.aborted) return;
        sendJson(ws, { event: 'render.progress', id: requestId, ...progress });
      });
      if (method === 'model.rerender.one') return await rerenderModel(mediaRoot, params, controller.signal, progress => {
        if (controller.signal.aborted) return;
        sendJson(ws, { event: 'render.progress', id: requestId, ...progress });
      });
      if (method === 'model.review.one') return await reviewOne(params, controller.signal);
      if (method === 'model.repair.one') return await repairOne(params, controller.signal);
      if (method === 'model.inspect.one') return await inspectModel(params, mediaRoot, controller.signal);
      if (method === 'model.reconstruct.one') return await reconstructProp(params, mediaRoot, controller.signal);
      if (method === 'model.reconstruct.status') return await reconstructStatus(params, controller.signal);
      if (method === 'model.density.catalog') {
        if (Object.keys(params).length > 0) throw new StoreError('BAD_REQUEST', '密度选型目录请求不需要参数。');
        return readDensityCatalog(mediaRoot);
      }
      if (method === 'model.density.lookup') return lookupDensityProfile(mediaRoot, params);
      if (method === 'model.assembly.fit') return await fitPropAssembly(params, mediaRoot, controller.signal);
      if (method === 'model.industrial.audit') return await auditIndustrialModel(params, mediaRoot, controller.signal);
      if (method.startsWith('tripo.')) return await dispatchTripo(method, params, mediaRoot, controller.signal, options.tripoTransport);
      if (SCENE_METHODS.has(method)) return await dispatchScene(method, params, mediaRoot, controller.signal);
      if (method.startsWith('media.music.')) return await dispatchMusic(method, params, mediaRoot, controller.signal, context);
      return await dispatchAI(method, params, mediaRoot, controller.signal, context);
    } catch (err) {
      if (controller.signal.aborted) {
        throw new ProtocolError('CANCELLED', '操作已取消');
      }
      if (method.startsWith('tripo.')) {
        if (err instanceof StoreError) throw err;
        throw new ProtocolError('TRIPO_FAILED', 'Tripo 操作失败，请检查本机配置。');
      }
      if ((method.startsWith('model.') || method.startsWith('character.') || method === 'scene.design.one' || method === 'scene.build.one') && err instanceof StoreError) throw err;
      if (method === 'model.replace.one') {
        const message = err instanceof Error && err.message === '三维渲染超时'
          ? '镜头重渲染超时，请减少部件或稍后重试。'
          : '原模型重渲染失败，未替换镜头。请检查本机 Blender、FFmpeg 与场景文件。';
        throw new ProtocolError('MODEL_FAILED', message);
      }
      if (method === 'model.rerender.one') {
        const message = err instanceof Error && err.message === '三维渲染超时'
          ? '镜头本机重渲超时，请稍后重试。'
          : '本机重渲失败，原片未改动。请检查本机 Three.js 渲染环境与建模文件。';
        throw new ProtocolError('MODEL_FAILED', message);
      }
      if (SCENE_METHODS.has(method)) {
        const code = err instanceof StoreError ? err.code : 'SCENE_FAILED';
        const message = err instanceof Error && /[\u4e00-\u9fff]/.test(err.message) && !err.message.includes('/')
          ? err.message : '无法处理三维对象，请检查素材与本机渲染环境。';
        throw new ProtocolError(code, sanitizeMessage(message));
      }
      const detail = sanitizeMessage(errorMessage(err, '未知错误'));
      console.error('AI 请求失败：', method, detail);
      throw new ProtocolError('AI_FAILED', `AI 服务调用失败：${detail}`);
    } finally {
      aiActive = Math.max(0, aiActive - 1);
      const set = aiTasks.get(ws);
      if (set) {
        set.delete(controller);
        if (set.size === 0) aiTasks.delete(ws);
      }
    }
  }

  async function dispatch(
    ws: WebSocket,
    requestId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (method === 'usage.overview') return usageOverview(mediaRoot, store, params);
    if (method === 'usage.list') return listUsage(mediaRoot, params);
    if (USAGE_METHODS.has(method)) {
      const { usageContext, ...input } = params;
      const context = UsageContextSchema.optional().safeParse(usageContext);
      if (!context.success) throw new ProtocolError('BAD_REQUEST', '用量关联的工程编号或镜号无效。');
      return runAI(ws, requestId, method, input, context.data);
    }
    if (AI_METHODS.has(method) || SCENE_METHODS.has(method)) {
      return await runAI(ws, requestId, method, params);
    }
    if (method.startsWith('film.')) {
      try {
        return await films.dispatch(method, params);
      } catch (err) {
        throw new ProtocolError('FILM_FAILED', sanitizeMessage(errorMessage(err, '动画制作失败')));
      }
    }
    if (method.startsWith('publish.')) {
      try {
        return await publish.dispatch(method, params);
      } catch (err) {
        if (err instanceof PublishError) {
          const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code : 'PUBLISH_FAILED';
          throw new ProtocolError(code, sanitizeMessage(err.message || '发布操作失败'));
        }
        throw new ProtocolError('PUBLISH_FAILED', '发布操作失败，请稍后重试');
      }
    }
    if (method.startsWith('team.')) {
      try {
        return await teamRelay.dispatch(method, params);
      } catch (err) {
        if (err instanceof TeamRelayError) {
          const code = /^[A-Z][A-Z0-9_]{0,63}$/.test(err.code) ? err.code : 'TEAM_FAILED';
          throw new ProtocolError(code, sanitizeMessage(err.message || '团队操作失败'));
        }
        if (err instanceof StoreError) throw err;
        throw new ProtocolError('TEAM_FAILED', '团队操作失败，请稍后重试');
      }
    }
    switch (method) {
      case 'music.settings.get':
        try {
          return await readMusicSettings(mediaRoot);
        } catch (err) {
          throw new ProtocolError('BAD_REQUEST', sanitizeMessage(errorMessage(err, '读取音乐设置失败')));
        }
      case 'music.settings.save':
        try {
          return await saveMusicSettings(mediaRoot, params);
        } catch (err) {
          throw new ProtocolError('BAD_REQUEST', sanitizeMessage(errorMessage(err, '保存音乐设置失败')));
        }
      case 'provider.settings.get':
        try {
          return await readProviderSettings(mediaRoot);
        } catch (err) {
          throw new ProtocolError('BAD_REQUEST', sanitizeMessage(errorMessage(err, '读取模型设置失败')));
        }
      case 'provider.settings.save':
        try {
          return await saveProviderSettings(mediaRoot, params);
        } catch (err) {
          throw new ProtocolError('BAD_REQUEST', sanitizeMessage(errorMessage(err, '保存模型设置失败')));
        }
      case 'model.list.all':
      case 'model.save.one':
      case 'model.delete.one':
        return models(method, params);
      case 'model.repair.list':
        return { versions: await listRepairs(mediaRoot, params) };
      case 'model.rig.one':
        return rigging.run(ws, params);
      case 'library.list.all':
      case 'library.save.one':
      case 'library.delete.one':
        return library(method, params);
      case 'assets.series.clone':
        return cloneSeriesAssets({ mediaRoot, library, models, audioLibrary }, params);
      case 'assets.series.export':
        return exportAssetPack({ mediaRoot, library, models, audioLibrary }, params);
      case 'assets.series.import':
        return importAssetPack({ mediaRoot, library, models, audioLibrary }, params, new AbortController().signal);
      case 'audio.list.all':
      case 'audio.save.one':
      case 'audio.delete.one':
        return audioLibrary(method, params);
      case 'workspace.list.all':
      case 'workspace.save.one':
      case 'workspace.delete.one':
        return workspaces(method, params);
      case 'parts.list.all':
      case 'parts.save.one':
      case 'parts.delete.one':
        return parts(method, params);
      case 'project.list.all':
        return params.detailed === true ? await store.listDetailed() : await store.list();
      case 'project.get.one': {
        const id = params.id;
        if (typeof id !== 'string' || !UUID_RE.test(id)) {
          throw new ProtocolError('BAD_REQUEST', '项目 id 必须是有效 UUID');
        }
        return await store.get(id);
      }
      case 'project.import.check': {
        const project = parseProject(params.project);
        const existingNames = (await store.list()).map((item) => item.name);
        const missing = await checkProjectMedia(mediaRoot, project);
        return {
          duplicate: existingNames.includes(project.name),
          suggestedName: nextCopyName(project.name, existingNames),
          existingNames,
          missing,
        };
      }
      case 'project.save.one': {
        const project = parseProject(params.project);
        return await store.save(project);
      }
      case 'project.delete.one': {
        const id = params.id;
        if (typeof id !== 'string' || !UUID_RE.test(id)) {
          throw new ProtocolError('BAD_REQUEST', '项目 id 必须是有效 UUID');
        }
        return await store.delete(id);
      }
      case 'demo.list.all':
        return await listDemoProjects(mediaRoot);
      case 'demo.get.one': {
        const id = params.id;
        if (typeof id !== 'string' || !UUID_RE.test(id)) {
          throw new ProtocolError('BAD_REQUEST', '示例 id 必须是有效 UUID');
        }
        return await getDemoProject(mediaRoot, id);
      }
      case 'media.render.mp4': {
        const project = parseProject(params.project);
        const rawMute = params.mute;
        if (rawMute !== undefined && typeof rawMute !== 'boolean') {
          throw new ProtocolError('BAD_REQUEST', 'mute 参数必须是布尔值');
        }
        const mute = rawMute === true;
        if (params.agent !== undefined && typeof params.agent !== 'boolean') {
          throw new ProtocolError('BAD_REQUEST', 'agent 参数必须是布尔值');
        }
        const rawPreset = params.preset;
        if (rawPreset !== undefined && rawPreset !== '720p' && rawPreset !== '1080p' && rawPreset !== 'portrait') {
          throw new ProtocolError('BAD_REQUEST', 'preset 参数必须是 720p、1080p 或 portrait');
        }
        const preset: RenderPreset = rawPreset ?? '720p';
        if (params.queue !== undefined && typeof params.queue !== 'boolean') {
          throw new ProtocolError('BAD_REQUEST', 'queue 参数必须是布尔值');
        }
        const queue = params.queue === true;
        const agent = params.agent === true;
        if (queue && agent) {
          throw new ProtocolError('BAD_REQUEST', '自动导出排队仅限本机渲染，不允许与 agent 参数同时使用');
        }
        if (aiTasks.has(ws)) {
          throw new ProtocolError('BUSY', '当前连接正在执行 AI 操作，请等待完成后再导出');
        }
        const entry: PendingRender = { requestId, ws, project, mute, agent, preset };
        if (active === null) {
          startRender(entry);
          return HANDLED;
        }
        if (!queue) {
          throw new ProtocolError('BUSY', '已有渲染任务进行中，请稍后再试');
        }
        if (renderQueue.length >= MAX_RENDER_QUEUE) {
          throw new ProtocolError('BUSY', `本机渲染队列已满（最多等待 ${MAX_RENDER_QUEUE} 个任务），请稍后再试`);
        }
        renderQueue.push(entry);
        sendJson(ws, { event: 'render.queued', id: requestId, position: renderQueue.length });
        return HANDLED;
      }
      case 'media.render.cancel': {
        const requestIdToCancel = params.requestId;
        if (typeof requestIdToCancel !== 'string' || requestIdToCancel.length === 0) {
          throw new ProtocolError('BAD_REQUEST', 'requestId 必须是非空字符串');
        }
        let cancelled = false;
        if (
          active !== null &&
          active.ws === ws &&
          active.requestId === requestIdToCancel &&
          !active.cancelled
        ) {
          active.cancelled = true;
          active.controller.abort();
          cancelled = true;
        } else {
          const index = renderQueue.findIndex(entry => entry.ws === ws && entry.requestId === requestIdToCancel);
          if (index !== -1) {
            renderQueue.splice(index, 1);
            notifyRenderQueue();
            sendError(ws, requestIdToCancel, 'CANCELLED', '渲染已取消');
            cancelled = true;
          }
        }
        return { cancelled };
      }
      case 'mcp.token.status':
        return await mcpAccess.status(params);
      case 'mcp.token.generate': {
        const generated = await mcpAccess.generate(params);
        invalidateMcpOperations();
        return generated;
      }
      case 'mcp.token.revoke': {
        const revoked = await mcpAccess.revoke(params);
        invalidateMcpOperations();
        return revoked;
      }
      default:
        throw new ProtocolError('METHOD_NOT_FOUND', `不支持的方法：${method}`);
    }
  }

  async function handleRawMessage(ws: WebSocket, text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendError(ws, '', 'BAD_REQUEST', '消息不是有效 JSON');
      return;
    }
    if (!isRecord(parsed)) {
      sendError(ws, '', 'BAD_REQUEST', '消息必须是 JSON 对象');
      return;
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'token')) {
      const tokenFrameId = parsed.id;
      sendError(ws, typeof tokenFrameId === 'string' ? tokenFrameId : '', 'FORBIDDEN', '工作台连接不接受令牌字段');
      return;
    }
    const rawId = parsed.id;
    if (typeof rawId !== 'string' || rawId.length === 0) {
      sendError(ws, '', 'BAD_REQUEST', '缺少有效的请求 id');
      return;
    }
    const id = rawId;
    const method = parsed.method;
    if (typeof method !== 'string' || method.length === 0) {
      sendError(ws, id, 'BAD_REQUEST', '缺少有效的请求 method');
      return;
    }
    const rawParams = parsed.params === undefined ? {} : parsed.params;
    if (!isRecord(rawParams)) {
      sendError(ws, id, 'BAD_REQUEST', 'params 必须是对象');
      return;
    }
    if (method.startsWith('mcp.')) {
      if (!MCP_TOKEN_METHODS.has(method)) {
        sendError(ws, id, 'FORBIDDEN', '不支持的工作台 MCP 方法');
        return;
      }
      if (!adminConnections.has(ws)) {
        sendError(ws, id, 'FORBIDDEN', '仅同源工作台可管理 MCP 令牌');
        return;
      }
    }
    try {
      const result = await dispatch(ws, id, method, rawParams);
      if (result !== HANDLED) sendJson(ws, { id, ok: true, result });
    } catch (err) {
      if (err instanceof ProtocolError) {
        sendError(ws, id, err.code, err.message);
        return;
      }
      const coded = codedError(err);
      if (coded !== null) {
        sendError(ws, id, coded.code, coded.message);
        return;
      }
      console.error('处理请求失败', sanitizeMessage(errorMessage(err, '未知错误')));
      sendError(ws, id, 'INTERNAL_ERROR', '服务内部错误');
    }
  }

  async function handleMcpMessage(ws: WebSocket, text: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      sendError(ws, '', 'BAD_REQUEST', '消息不是有效 JSON');
      return;
    }
    if (!isRecord(parsed)) {
      sendError(ws, '', 'BAD_REQUEST', '消息必须是 JSON 对象');
      return;
    }
    const rawId = parsed.id;
    if (typeof rawId !== 'string' || rawId.length === 0) {
      sendError(ws, '', 'BAD_REQUEST', '缺少有效的请求 id');
      return;
    }
    const id = rawId;
    let authorized = false;
    try {
      authorized = await mcpAccess.verify(parsed.token);
    } catch {
      authorized = false;
    }
    if (!authorized) {
      sendError(ws, id, 'UNAUTHORIZED', 'MCP 令牌无效或已失效');
      return;
    }
    const method = parsed.method;
    if (typeof method !== 'string' || method.length === 0) {
      sendError(ws, id, 'BAD_REQUEST', '缺少有效的请求 method');
      return;
    }
    if (!isMcpMethodAllowed(method)) {
      sendError(ws, id, 'FORBIDDEN', '当前方法未授权给 MCP');
      return;
    }
    const rawParams = parsed.params === undefined ? {} : parsed.params;
    if (!isRecord(rawParams)) {
      sendError(ws, id, 'BAD_REQUEST', 'params 必须是对象');
      return;
    }
    if (method === 'mcp.ping') {
      if (Object.keys(rawParams).length !== 0) {
        sendError(ws, id, 'BAD_REQUEST', 'ping 不需要参数');
        return;
      }
      sendJson(ws, { id, ok: true, result: { online: true } });
      return;
    }
    if (method === 'media.render.mp4' && rawParams.agent !== undefined && rawParams.agent !== false) {
      sendError(ws, id, 'FORBIDDEN', 'MCP 导出仅允许本机普通渲染');
      return;
    }
    try {
      const result = await dispatch(ws, id, method, rawParams);
      if (result !== HANDLED) sendJson(ws, { id, ok: true, result });
    } catch (err) {
      if (err instanceof ProtocolError) {
        sendError(ws, id, err.code, err.message);
        return;
      }
      const coded = codedError(err);
      if (coded !== null) {
        sendError(ws, id, coded.code, coded.message);
        return;
      }
      console.error('处理 MCP 请求失败', sanitizeMessage(errorMessage(err, '未知错误')));
      sendError(ws, id, 'INTERNAL_ERROR', '服务内部错误');
    }
  }

  mcpWss.on('connection', (ws) => {
    mcpClients.add(ws);
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendError(ws, '', 'BAD_REQUEST', '仅接受文本 JSON 消息');
        return;
      }
      let text: string;
      if (Array.isArray(data)) text = Buffer.concat(data).toString('utf8');
      else if (Buffer.isBuffer(data)) text = data.toString('utf8');
      else text = Buffer.from(data).toString('utf8');
      void handleMcpMessage(ws, text);
    });
    ws.on('close', () => {
      mcpClients.delete(ws);
      abortOwnedBy(ws);
    });
    ws.on('error', (err) => console.error('MCP WebSocket 连接错误', err instanceof Error ? err.name : '未知错误'));
  });

  wss.on('connection', (ws, req) => {
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin.length > 0 && isAllowedOrigin(origin, port)) {
      adminConnections.add(ws);
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        sendError(ws, '', 'BAD_REQUEST', '仅接受文本 JSON 消息');
        return;
      }
      let text: string;
      if (Array.isArray(data)) text = Buffer.concat(data).toString('utf8');
      else if (Buffer.isBuffer(data)) text = data.toString('utf8');
      else text = Buffer.from(data).toString('utf8');
      void handleRawMessage(ws, text);
    });
    ws.on('close', () => abortAI(ws));
    ws.on('error', (err) => console.error('WebSocket 连接错误', err instanceof Error ? err.name : '未知错误'));
  });

  function handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!isAllowedHost(req.headers.host, port)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (url.pathname === '/mcp/ws') {
      if (!isAllowedOrigin(req.headers.origin, port)) {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
      if (url.search !== '' || url.hash !== '') {
        rejectUpgrade(socket, 403, 'Forbidden');
        return;
      }
      mcpWss.handleUpgrade(req, socket, head, (ws) => {
        mcpWss.emit('connection', ws, req);
      });
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, port)) {
      rejectUpgrade(socket, 403, 'Forbidden');
      return;
    }
    if (url.pathname !== '/ws') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  }

  function dispose(): void {
    if (active !== null && !active.cancelled) {
      active.cancelled = true;
      active.controller.abort();
    }
    for (const entry of renderQueue.splice(0)) {
      sendError(entry.ws, entry.requestId, 'CANCELLED', '渲染已取消');
    }
    abortAllAI();
    rigging.dispose();
    films.dispose();
    for (const client of wss.clients) {
      try {
        client.close(1001, '服务关闭');
      } catch {
        client.terminate();
      }
    }
    for (const client of mcpClients) {
      try {
        client.close(1001, '服务关闭');
      } catch {
        client.terminate();
      }
    }
    mcpClients.clear();
    wss.close();
    mcpWss.close();
  }

  return { handleUpgrade, dispose };
}
