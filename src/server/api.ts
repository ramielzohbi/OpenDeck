import { inlineType } from '../shared/files.ts';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import type { Platform } from './platform.ts';
import { agentPath, HOME, WORKSPACE } from './computer.ts';
import { readLogs } from './log.ts';
import { serverKey } from './mcp-auth.ts';
import { callsEnabled, callVoice, describeCall, describeConversation, setCallsEnabled, setCallVoice } from './calls.ts';
import fs from 'node:fs';
import { Readable } from 'node:stream';
import { userPrompt } from './prompt.ts';
import { validateCron } from './scheduler.ts';
import { ownerTargets } from './teams.ts';
import { installOnAgent, readAgentSkill, readSkillUploads, SKILL_LIMITS, zipSkill, type SkillFile, type SkillPackage } from './skill-import.ts';
import { SESSION_COOKIE } from './accounts.ts';
import { composioMode } from './composio.ts';
import { assertPublicUrl } from './netguard.ts';
import { DEFAULT_WORKSPACE, MEMORY_KINDS, type User, type BusEvent, type Agent, type Attachment, type CloneOptions, type McpServerConfig, type MemoryKind } from '../shared/types.ts';
import { CHANNEL_KINDS, channelKind, type ChannelKind } from '../shared/channels.ts';
import { MODEL_ID } from '../shared/video-models.ts';

function zipResponse(c: Context, name: string, files: SkillFile[]) {
  return c.body(new Uint8Array(zipSkill(name, files)), 200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${name}.zip"`,
  });
}

class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 500 | 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

const mcpServerSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[a-zA-Z0-9_-]+$/, 'Use letters, numbers, dashes and underscores.'),
  type: z.enum(['http', 'sse', 'stdio']),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().default(true),
  id: z.string().max(64).optional(),
  auth: z.enum(['none', 'token', 'oauth']).optional(),
  tokenName: z
    .string()
    .trim()
    .max(100)
    .regex(/^[A-Za-z0-9_-]*$/, 'A header or variable name uses letters, numbers, dashes and underscores.')
    .optional(),
  hasToken: z.boolean().optional(),
  token: z.string().max(10_000).optional(),
}) satisfies z.ZodType<McpServerConfig>;

const agentSchema = z.object({
  name: z.string().trim().min(1).max(60),
  role: z.string().max(500).optional(),
  persona: z.string().max(50_000).optional(),
  model: z.string().max(100).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
  mcpServers: z.array(mcpServerSchema).max(50).optional(),
  composioEnabled: z.boolean().optional(),
  browserEnabled: z.boolean().optional(),
  ownComputer: z.boolean().optional(),
  storyboardEnabled: z.boolean().optional(),
  workspaceId: z.string().optional(),
});

const aspectSchema = z.enum(['16:9', '9:16', '1:1', '4:5']);
const sceneSchema = z.object({
  id: z.string().max(64).optional(),
  title: z.string().max(120).optional(),
  prompt: z.string().optional(),
  shotId: z.string().max(64).nullable().optional(),
  trimIn: z.number().min(0).max(36_000).optional(),
  trimOut: z.number().min(0).max(36_000).nullable().optional(),
  refIds: z.array(z.string().max(64)).max(12).optional(),
  duration: z.number().min(0.5).max(120).optional(),
  transition: z.enum(['cut', 'fade', 'dissolve']).optional(),
  sound: z.number().min(0).max(2).optional(),
  model: z.string().regex(MODEL_ID).nullable().optional(),
  modelOptions: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean()])).optional(),
  plan: z
    .object({
      prompt: z.string().min(1).max(20_000),
      model: z.string().regex(MODEL_ID).optional(),
      options: z.record(z.string().max(40), z.union([z.string().max(200), z.number(), z.boolean()])).optional(),
      notes: z.string().max(6000).optional(),
    })
    .nullable()
    .optional(),
});
const audioSchema = z.object({
  id: z.string().max(64).optional(),
  mediaId: z.string().max(64),
  start: z.number().min(0).max(7200).optional(),
  trimIn: z.number().min(0).max(36_000).optional(),
  length: z.number().min(0.1).max(7200).nullable().optional(),
  volume: z.number().min(0).max(2).optional(),
  fadeIn: z.number().min(0).max(30).optional(),
  fadeOut: z.number().min(0).max(30).optional(),
});
const storyboardSchema = z.object({
  title: z.string().max(120).optional(),
  aspect: aspectSchema.optional(),
  brief: z.string().max(8000).optional(),
  musicId: z.string().max(64).nullable().optional(),
  audio: z.array(audioSchema).max(40).optional(),
  scenes: z.array(sceneSchema).max(60).optional(),
  model: z.string().regex(MODEL_ID).nullable().optional(),
});
const renderSchema = z.object({
  sceneIds: z.array(z.string().max(64)).max(60).optional(),
  assemble: z.boolean().optional(),
  note: z.string().max(4000).optional(),
  /** Only study the scenes and write their prompts; no generation, no credits. */
  plan: z.boolean().optional(),
});

const workspaceSchema = z.object({
  name: z.string().trim().min(1).max(60),
  description: z.string().max(1000).optional(),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional(),
});

const cloneSchema = z.object({
  /** Workspace to clone from. */
  from: z.string(),
  /** Agents to clone; all agents of the source workspace when left out. */
  agentIds: z.array(z.string()).max(100).optional(),
  options: z
    .object({
      memories: z.boolean().default(true),
      sharedMemories: z.boolean().default(true),
      skills: z.boolean().default(true),
      files: z.boolean().default(false),
      schedules: z.boolean().default(true),
      teams: z.boolean().default(true),
    })
    .default({ memories: true, sharedMemories: true, skills: true, files: false, schedules: true, teams: true }) satisfies z.ZodType<CloneOptions>,
});

const skillName = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9-]*$/, 'Use lowercase letters, numbers and dashes.');

const MAX_UPLOAD = 200 * 1024 * 1024;

function attachmentName(filename: string, used: Set<string>) {
  const safe = path.posix.basename(filename).replace(/[^\w.\- ()]+/g, '_');
  const base = !safe || safe === '.' || safe === '..' ? 'file' : safe;
  const { name, ext } = path.posix.parse(base);
  let candidate = base;
  for (let n = 2; used.has(candidate); n++) candidate = `${name} (${n})${ext}`;
  used.add(candidate);
  return candidate;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

/** Serves bytes whole, or the part a Range header asks for (video players on phones need it). */
export function fileResponse(data: Buffer, range: string | undefined, headers: Record<string, string>): Response {
  const size = data.length;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    start = Math.max(0, start);
    return new Response(new Uint8Array(data.subarray(start, end + 1)), {
      status: 206,
      headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(new Uint8Array(data), { headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
}

/** Serves a file from disk, whole or the range asked for, without reading it all into memory. */
export function diskResponse(file: string, range: string | undefined, headers: Record<string, string>): Response {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return new Response('Not found', { status: 404 });
  }
  const stream = (start: number, end: number) => Readable.toWeb(fs.createReadStream(file, { start, end })) as unknown as ReadableStream;
  const m = range ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (m && (m[1] || m[2]) && size > 0) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = Math.min(m[1] && m[2] ? Number(m[2]) : size - 1, size - 1);
    if (start > end || start >= size) return new Response(null, { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` } });
    return new Response(stream(start, end), {
      status: 206,
      headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) },
    });
  }
  return new Response(size ? stream(0, size - 1) : new Uint8Array(), { headers: { ...headers, 'Accept-Ranges': 'bytes', 'Content-Length': String(size) } });
}

/** Lets the chat size an agent's HTML page to its content. */
export function withHeightReporter(html: string): string {
  const script =
    '<script>(function(){var last=0;function send(){var h=Math.ceil(Math.max(document.documentElement.scrollHeight,document.body?document.body.scrollHeight:0));if(h!==last){last=h;parent.postMessage({agentdeckHeight:h},"*");}}addEventListener("load",send);new ResizeObserver(send).observe(document.documentElement);setInterval(send,1000);})();</script>';
  return /<\/body>/i.test(html) ? html.replace(/<\/body>(?![\s\S]*<\/body>)/i, `${script}</body>`) : html + script;
}

export function createApi(platform: Platform) {
  const { store, bus, runs, computer, settings, scheduler, composio, imageGen, log, mcpAuth, storyboards, videoModels, accounts, feedback } = platform;
  const app = new Hono();

  /** The person making the current request. Every lookup below checks it owns what it touches. */
  const requestUser = new AsyncLocalStorage<User>();
  const me = (): User => {
    const user = requestUser.getStore();
    if (!user) throw new HttpError(401, 'Sign in first.');
    return user;
  };
  const isAdmin = () => requestUser.getStore()?.role === 'admin';
  const ownsWorkspace = (workspaceId: string | null | undefined) => !!workspaceId && accounts.ownerOf(workspaceId) === me().id;
  const ownsAgent = (agentId: string | null | undefined) => !!agentId && ownsWorkspace(store.agent(agentId)?.workspaceId);
  const skillsOf = () => platform.skillsFor(me().id);
  const adminOnly = () => {
    if (!isAdmin()) throw new HttpError(403, 'Only an OpenDeck admin can do this.');
  };
  /** The workspace a resource in the URL belongs to: undefined when it does not exist (the route answers 404). */
  const workspaceOfResource = (kind: string, id: string): string | null | undefined => {
    const viaAgent = (agentId: string | null | undefined) => (agentId ? (store.agent(agentId)?.workspaceId ?? null) : undefined);
    switch (kind) {
      case 'agents':
        return store.agent(id)?.workspaceId;
      case 'threads':
        return viaAgent(store.thread(id)?.agentId);
      case 'runs':
        return viaAgent(store.getRun(id)?.agentId);
      case 'storyboards':
        return viaAgent(storyboards.get(id)?.agentId);
      case 'schedules':
        return viaAgent(store.schedule(id)?.agentId);
      case 'channels':
        return viaAgent(store.channel(id)?.agentId);
      case 'memories': {
        const memory = store.memory(id);
        return memory ? memory.workspaceId : undefined;
      }
      case 'teams':
        return store.team(id)?.workspaceId;
      case 'tasks': {
        const task = store.task(id);
        return task ? viaAgent(task.assigneeId) : undefined;
      }
      case 'workspaces':
        return store.workspace(id) ? id : undefined;
      default:
        return undefined;
    }
  };

  // Players read a video in many small ranges; keep recently read files briefly instead of copying them out of the computer each time.
  const served = new Map<string, { data: Buffer; at: number }>();
  const readForServe = async (agent: Agent, file: string, ranged: boolean) => {
    const key = `${agent.id}:${file}`;
    const hit = served.get(key);
    if (ranged && hit && Date.now() - hit.at < 60_000) return hit.data;
    const data = await computer.readFile(agent, file);
    if (ranged || data.length > 1_000_000) {
      served.set(key, { data, at: Date.now() });
      let total = 0;
      for (const [k, v] of [...served].reverse()) {
        total += v.data.length;
        if (total > 400_000_000 || Date.now() - v.at > 60_000) served.delete(k);
      }
    }
    return data;
  };

  // Inbound webhooks (Meta, n8n, Zapier, Twilio...) authenticate with the channel's own key or
  // signature, so they come before the dashboard password and the X-AgentDeck header check.
  app.all('/hooks/:id', (c) => platform.channels.webhook(c.req.param('id'), c.req.raw));

  // Storyboard images an agent shares with a generation service by link. The signed link is the key.
  app.get('/public/storyboard/:board/:media/:token/:name', (c) => {
    const { board: boardId, media: mediaId, token } = c.req.param();
    const board = storyboards.get(boardId);
    const media = board?.media.find((m) => m.id === mediaId);
    if (!board || !media || !storyboards.verify(boardId, mediaId, token)) return c.text('Not found', 404);
    return diskResponse(storyboards.mediaFile(board, media), c.req.header('range'), {
      'Content-Type': inlineType(media.name) ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=3600',
    });
  });


  // Requests that change anything must carry a custom header, which browsers will not send
  // cross-site without a CORS preflight this server never approves.
  app.use('/api/*', async (c, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && c.req.header('x-agentdeck') !== '1')
      return c.json({ error: 'Missing X-AgentDeck header.' }, 403);
    await next();
  });

  // ---------- accounts: continue with OpenAI ----------
  const secure = (c: Context) => c.req.header('x-forwarded-proto') === 'https' || new URL(c.req.url).protocol === 'https:';
  app.get('/api/auth/me', (c) => {
    const user = accounts.sessionUser(getCookie(c, SESSION_COOKIE));
    if (!user) return c.json({ signedIn: false }, 401);
    return c.json({ signedIn: true, user, agentLimit: user.role === 'admin' ? 0 : accounts.agentLimit(), agentCount: accounts.agentCount(user.id) });
  });
  app.post('/api/auth/login', async (c) => {
    try {
      return c.json(await accounts.startLogin());
    } catch (error) {
      throw new HttpError(503, error instanceof Error ? error.message : String(error));
    }
  });
  app.get('/api/auth/login/:id', (c) => {
    const { sessionToken, ...state } = accounts.loginState(c.req.param('id'));
    if (sessionToken) setCookie(c, SESSION_COOKIE, sessionToken, { httpOnly: true, sameSite: 'Lax', path: '/', secure: secure(c), maxAge: 30 * 86_400 });
    return c.json(state);
  });
  app.post('/api/auth/login/:id/cancel', (c) => {
    accounts.cancelLogin(c.req.param('id'));
    return c.json({ ok: true });
  });
  app.post('/api/auth/logout', (c) => {
    accounts.endSession(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // Everything else under /api needs a signed-in, approved person, and only reaches what they own.
  app.use('/api/*', async (c, next) => {
    if (c.req.path.startsWith('/api/auth/') || c.req.path === '/api/health') return next();
    const user = accounts.sessionUser(getCookie(c, SESSION_COOKIE));
    if (!user) return c.json({ error: 'Sign in first.', signedIn: false }, 401);
    if (user.status !== 'active') return c.json({ error: 'Your account is waiting for approval.', pending: true }, 403);
    const parts = c.req.path.split('/');
    // /api/<kind>/<id>/... : the resource must be in one of this person's workspaces.
    if (parts.length >= 4 && parts[3] && !['kinds', 'probe', 'import', 'read', 'callback'].includes(parts[3])) {
      const workspaceId = workspaceOfResource(parts[2], parts[3]);
      if (workspaceId !== undefined && !(workspaceId && accounts.ownerOf(workspaceId) === user.id)) return c.json({ error: 'Not found.' }, 404);
    }
    const agentId = c.req.query('agentId');
    if (agentId && !(store.agent(agentId) && accounts.ownerOf(store.agent(agentId)!.workspaceId) === user.id)) return c.json({ error: 'Agent not found.' }, 404);
    return requestUser.run(user, () => next());
  });

  app.onError((error, c) => {
    if (error instanceof HttpError) return c.json({ error: error.message }, error.status);
    if (error instanceof z.ZodError) return c.json({ error: error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }, 400);
    log.error({ component: 'api', err: error, path: c.req.path }, `API error: ${error.message}`);
    return c.json({ error: error.message || 'Internal error' }, 500);
  });

  /**
   * The workspace a dashboard request is about, from the X-Workspace header the web app sends.
   * Without one, lists cover every workspace; an unknown one falls back to the default workspace.
   */
  const workspaceOf = (c: Context): string => {
    const id = c.req.header('x-workspace') || c.req.query('workspace');
    if (id && ownsWorkspace(id)) return id;
    return accounts.ensureWorkspace(me().id);
  };
  const workspaceOr404 = (id: string) => {
    const workspace = store.workspace(id);
    if (!workspace || !ownsWorkspace(workspace.id)) throw new HttpError(404, 'Workspace not found.');
    return workspace;
  };
  const agentOr404 = (id: string): Agent => {
    const agent = store.agent(id);
    if (!agent || !ownsWorkspace(agent.workspaceId)) throw new HttpError(404, 'Agent not found.');
    return agent;
  };
  const body = async <T>(c: Context, schema: z.ZodType<T>): Promise<T> => {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new HttpError(400, 'Expected a JSON body.');
    }
    return schema.parse(raw);
  };

  // ---------- overview ----------
  app.get('/api/health', async (c) =>
    c.json({ ok: true, docker: await platform.docker.available(), image: await platform.imageReady(), time: Date.now() }),
  );

  app.get('/api/overview', async (c) => {
    const workspaceId = workspaceOf(c);
    const agents = store.agents(workspaceId);
    const statuses = await Promise.all(agents.map((a) => platform.status(a).catch(() => null)));
    return c.json({
      agents,
      statuses: statuses.filter(Boolean),
      stats: store.stats(workspaceId),
      recentRuns: store.runs({ workspaceId, limit: 30 }),
      failures: store.runs({ workspaceId, status: 'failed,interrupted', limit: 10 }),
      notifications: myNotifications(20),
      teams: store.teams(workspaceId),
      memoryCount: store.memories({ workspaceId, limit: 2000 }).length,
      openTasks: store.tasks({ workspaceId, status: 'open,working', limit: 200 }).length,
      // What each working agent is doing right now: the latest step of its running runs.
      activity: store.runs({ workspaceId, status: 'running', limit: 50 }).map((r) => {
        const last = store.events(r.id).filter((e) => e.type !== 'stderr').at(-1);
        return { agentId: r.agentId, runId: r.id, threadId: r.threadId, summary: last?.summary ?? 'Starting', type: last?.type ?? 'status', at: last?.createdAt ?? r.startedAt ?? r.createdAt };
      }),
    });
  });

  // ---------- settings ----------
  app.get('/api/settings', async (c) => c.json(settings.view(await platform.imageReady(), platform.config.image)));
  app.put('/api/settings', async (c) => {
    adminOnly();
    const patch = await body(
      c,
      z.object({
        composioKey: z.string().max(4000).nullable().optional(),
        defaultModel: z.string().max(100).optional(),
        maxRunMinutes: z.number().optional(),
        agentMemoryMb: z.number().optional(),
        maxComputers: z.number().optional(),
        computersPerPerson: z.number().optional(),
        idleMinutes: z.number().optional(),
        agentCpus: z.number().optional(),
        publicUrl: z.union([z.string().url(), z.literal('')]).optional(),
      }),
    );
    if (patch.composioKey?.trim()) {
      const check = await composio.verify(patch.composioKey);
      if (!check.ok) {
        log.warn({ component: 'settings', mode: check.mode, error: check.error }, 'Composio key rejected; not saved');
        throw new HttpError(
          400,
          check.mode === 'connect'
            ? `Composio rejected this consumer key (ck_…): ${check.error}. Copy it again from composio.dev → Connect → Settings → Sessions & API Key.`
            : `Composio rejected this key: ${check.error}. Use a project API key (starts with ak_) from the Composio developer dashboard, or your Connect consumer key (starts with ck_).`,
        );
      }
    }
    settings.update(patch);
    if (patch.composioKey !== undefined) for (const agent of store.agents()) composio.forget(agent);
    log.info({ component: 'settings', changed: Object.keys(patch) }, 'Settings updated');
    return c.json(settings.view(await platform.imageReady(), platform.config.image));
  });
  app.post('/api/image/build', async (c) => {
    adminOnly();
    void platform.buildImage();
    return c.json({ started: true });
  });

  // ---------- agents ----------
  app.get('/api/agents', (c) => {
    // With ?workspace= one workspace; without, every agent the person owns (the dashboard keeps them all).
    if (c.req.query('workspace')) return c.json(store.agents(workspaceOf(c)));
    accounts.ensureWorkspace(me().id);
    return c.json(accounts.workspaceIds(me().id).flatMap((id) => store.agents(id)));
  });
  /** Keeps connector keys out of the agent's settings: stores new ones, keeps saved ones, forgets removed connectors. */
  const storeMcpSecrets = (agentId: string, servers: McpServerConfig[]) => {
    const names = new Set<string>();
    const next = servers.map(({ token, hasToken: _claimed, ...server }) => {
      if (names.has(server.name)) throw new HttpError(400, `Two connectors are called "${server.name}". Give each its own name.`);
      names.add(server.name);
      const withId = { ...server, id: server.id || randomUUID() };
      const key = serverKey(withId);
      if (token?.trim()) mcpAuth.setToken(agentId, key, token.trim());
      return { ...withId, hasToken: !!mcpAuth.token(agentId, key) };
    });
    mcpAuth.prune(agentId, next.map(serverKey));
    return next;
  };

  app.post('/api/agents', async (c) => {
    const input = await body(c, agentSchema);
    const workspaceId = workspaceOr404(input.workspaceId ?? workspaceOf(c)).id;
    const limit = accounts.agentLimit();
    if (!isAdmin() && limit && accounts.agentCount(me().id) >= limit)
      throw new HttpError(403, `You can have up to ${limit} agents. Delete one to make room.`);
    let agent = store.createAgent({ ...input, mcpServers: [], workspaceId });
    if (input.mcpServers?.length) agent = store.updateAgent(agent.id, { mcpServers: storeMcpSecrets(agent.id, input.mcpServers) });
    bus.emit({ type: 'agent', agent });
    log.info({ component: 'agents', agentId: agent.id }, `Agent created: ${agent.name}`);
    return c.json(agent, 201);
  });
  app.get('/api/agents/:id', (c) => c.json(agentOr404(c.req.param('id'))));
  app.patch('/api/agents/:id', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    // Which computer an agent uses is chosen when it is created.
    const { workspaceId: _ignored, ownComputer: _fixed, ...patch } = await body(c, agentSchema.partial());
    if (patch.mcpServers) patch.mcpServers = storeMcpSecrets(agent.id, patch.mcpServers);
    const updated = store.updateAgent(agent.id, patch);
    bus.emit({ type: 'agent', agent: updated });
    log.info({ component: 'agents', agentId: agent.id, changed: Object.keys(patch) }, `Agent updated: ${updated.name}`);
    return c.json(updated);
  });
  app.delete('/api/agents/:id', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    await platform.workspaces.removeAgent(agent, { purge: c.req.query('purge') === '1' });
    return c.json({ deleted: true });
  });
  app.get('/api/agents/:id/status', async (c) => c.json(await platform.status(agentOr404(c.req.param('id')))));

  app.post('/api/agents/:id/:action{start|stop|restart|recreate}', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const action = c.req.param('action');
    log.info({ component: 'computer', agentId: agent.id, action }, `${action} ${agent.name}'s computer`);
    if (action === 'start') {
      try {
        await platform.capacity.start(agent, { wait: false });
      } catch (error) {
        throw new HttpError(409, `${error instanceof Error ? error.message : String(error)} Stop another computer first, or try again in a moment.`);
      }
    } else if (action === 'stop') {
      store.updateAgent(agent.id, { desired: 'stopped' });
      await computer.stop(agent);
    } else if (action === 'restart') {
      // The owner asked: a shared computer restarts even while other agents use it.
      await computer.stop(agent, { force: true });
      await computer.ensureRunning(agent);
    } else {
      // Recreate with the current image; the home volume (files, logins, memory) is kept.
      await computer.remove(agent, { force: true });
      await computer.ensureRunning(agent);
    }
    const status = await platform.status(agent);
    bus.emit({ type: 'status', status });
    return c.json(status);
  });

  // ---------- connector sign-in ----------
  const mcpServerOr404 = (agent: Agent, id: string) => {
    const server = agent.mcpServers.find((s) => serverKey(s) === id);
    if (!server) throw new HttpError(404, 'Connector not found. Save it first.');
    return server;
  };
  app.get('/api/agents/:id/mcp-auth', (c) => c.json(mcpAuth.status(agentOr404(c.req.param('id')))));
  app.post('/api/agents/:id/mcp-auth/:server/sign-in', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const server = mcpServerOr404(agent, c.req.param('server'));
    const { origin } = await body(c, z.object({ origin: z.string().url() }));
    if (!/^https?:$/.test(new URL(origin).protocol)) throw new HttpError(400, 'Open AgentDeck over http or https to sign in.');
    try {
      return c.json(await mcpAuth.start(agent, server, `${new URL(origin).origin}/api/mcp-oauth/callback`));
    } catch (error) {
      throw new HttpError(400, `Could not start signing in to ${server.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  });
  app.post('/api/agents/:id/mcp-auth/:server/sign-out', (c) => {
    const agent = agentOr404(c.req.param('id'));
    mcpAuth.signOut(agent.id, serverKey(mcpServerOr404(agent, c.req.param('server'))));
    return c.json(mcpAuth.status(agent));
  });
  app.post('/api/mcp/probe', async (c) => {
    const { url, type } = await body(c, z.object({ url: z.string().url(), type: z.enum(['http', 'sse']).optional() }));
    if (!isAdmin())
      await assertPublicUrl(url).catch((error) => {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      });
    return c.json(await mcpAuth.probe(url, type));
  });
  app.get('/api/mcp-oauth/callback', async (c) => {
    const page = (ok: boolean, text: string) =>
      c.html(
        `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentDeck sign-in</title>` +
          `<body style="font:15px system-ui;background:#0f1124;color:#e9ebfa;display:grid;place-items:center;min-height:90vh;margin:0;padding:16px">` +
          `<div style="max-width:420px;text-align:center"><h2 style="margin:0 0 8px">${ok ? 'Signed in' : 'Sign-in failed'}</h2><p style="color:#8c92bc">${escapeHtml(text)}</p></div>` +
          `<script>try{window.opener&&window.opener.postMessage({agentdeckMcpAuth:${ok ? '"done"' : '"failed"'}},location.origin)}catch(e){}${ok ? 'setTimeout(function(){window.close()},1200)' : ''}</script></body>`,
        ok ? 200 : 400,
      );
    const error = c.req.query('error');
    if (error) return page(false, `The service said: ${c.req.query('error_description') || error}. Close this tab and try again.`);
    const state = c.req.query('state');
    const code = c.req.query('code');
    if (!state || !code) return page(false, 'The sign-in link is missing its code. Start again from AgentDeck.');
    try {
      const { agentId } = await mcpAuth.finish(state, code);
      const agent = store.agent(agentId);
      if (agent) bus.emit({ type: 'agent', agent });
      return page(true, 'AgentDeck is connected. You can close this tab; the agent uses it from its next message.');
    } catch (e) {
      return page(false, e instanceof Error ? e.message : String(e));
    }
  });

  app.get('/api/agents/:id/container-logs', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    return c.text(await computer.logs(agent, Number(c.req.query('tail') ?? 300)));
  });

  app.post('/api/agents/:id/exec', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const { command, asRoot } = await body(c, z.object({ command: z.string().min(1).max(20_000), asRoot: z.boolean().optional() }));
    log.info({ component: 'terminal', agentId: agent.id, command: command.slice(0, 500) }, 'Owner ran a command');
    const started = Date.now();
    const result = await computer.exec(agent, ['bash', '-lc', command], { timeoutMs: 300_000, user: asRoot ? 'root' : 'agent' });
    return c.json({
      code: result.code,
      stdout: result.stdout.toString('utf8').slice(-200_000),
      stderr: result.stderr.slice(-50_000),
      durationMs: Date.now() - started,
    });
  });

  // ---------- threads & chat ----------
  app.get('/api/agents/:id/threads', (c) => c.json(store.threads(agentOr404(c.req.param('id')).id)));
  app.post('/api/agents/:id/threads', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const { title } = await body(c, z.object({ title: z.string().max(120).optional() }));
    const thread = store.createThread(agent.id, title || 'New chat');
    bus.emit({ type: 'thread', thread });
    return c.json(thread, 201);
  });
  app.patch('/api/threads/:id', async (c) => {
    const thread = store.thread(c.req.param('id'));
    if (!thread) throw new HttpError(404, 'Chat not found.');
    const { title } = await body(c, z.object({ title: z.string().trim().min(1).max(120) }));
    const updated = store.updateThread(thread.id, { title });
    bus.emit({ type: 'thread', thread: updated });
    return c.json(updated);
  });
  app.delete('/api/threads/:id', (c) => {
    store.deleteThread(c.req.param('id'));
    return c.json({ deleted: true });
  });
  app.get('/api/threads/:id/messages', (c) => {
    const thread = store.thread(c.req.param('id'));
    if (!thread) throw new HttpError(404, 'Chat not found.');
    return c.json({ thread, messages: store.messages(thread.id), runs: store.runs({ threadId: thread.id, limit: 200 }) });
  });
  app.post('/api/threads/:id/messages', async (c) => {
    const thread = store.thread(c.req.param('id'));
    if (!thread) throw new HttpError(404, 'Chat not found.');
    const agent = agentOr404(thread.agentId);
    const form = await c.req.parseBody({ all: true });
    const text = typeof form.text === 'string' ? form.text.trim() : '';
    const files = ([] as unknown[]).concat(form.files ?? []).filter((f): f is File => f instanceof File);
    if (!text && !files.length) throw new HttpError(400, 'Write a message or attach a file.');
    // An agent's team chat is its view of the team room: what the owner writes there goes to the room, addressed to this agent.
    const team = thread.kind === 'team' && thread.peer ? store.team(thread.peer) : null;
    if (team) {
      if (files.length) throw new HttpError(400, 'The team chat takes text only. Send files in a private chat.');
      if (!text) throw new HttpError(400, 'Write a message.');
      const addressed = ownerTargets(text, team, store.agents(team.workspaceId)).some((a) => a.id === agent.id);
      const posted = platform.teams.post(team.id, { kind: 'owner' }, addressed ? text : `@${agent.slug} ${text}`);
      return c.json({ teamId: team.id, woke: posted.woke }, 202);
    }
    const attachments: Attachment[] = [];
    if (files.length) {
      await computer.ensureRunning(agent);
      const folder = `${WORKSPACE}/inbox/${randomUUID()}`;
      const used = new Set<string>();
      for (const file of files) {
        if (file.size > MAX_UPLOAD) throw new HttpError(400, `${file.name} is larger than 200 MB.`);
        const safe = attachmentName(file.name, used);
        const target = `${folder}/${safe}`;
        await computer.writeFile(agent, target, Buffer.from(await file.arrayBuffer()));
        attachments.push({ name: safe, path: target, size: file.size });
      }
      log.info({ component: 'chat', agentId: agent.id, files: attachments.map((a) => a.path) }, 'Attachments uploaded');
    }
    const content = text || '(sent files)';
    if (thread.title === 'New chat' && text) {
      const updated = store.updateThread(thread.id, { title: text.slice(0, 80) });
      bus.emit({ type: 'thread', thread: updated });
    }
    const run = runs.enqueue({
      agentId: agent.id,
      threadId: thread.id,
      prompt: userPrompt(content, attachments),
      display: { role: 'user', author: 'You', content, attachments },
      trigger: 'user',
    });
    return c.json(run, 202);
  });

  // ---------- runs ----------
  app.get('/api/runs', (c) =>
    c.json(
      store.runs({
        workspaceId: c.req.query('agentId') ? null : workspaceOf(c),
        agentId: c.req.query('agentId'),
        status: c.req.query('status'),
        limit: Number(c.req.query('limit') ?? 100),
      }),
    ),
  );
  app.get('/api/runs/:id', (c) => {
    const run = store.getRun(c.req.param('id'));
    if (!run) throw new HttpError(404, 'Run not found.');
    return c.json({ run, events: store.events(run.id), thread: store.thread(run.threadId) });
  });
  app.post('/api/runs/:id/cancel', async (c) => c.json(await runs.cancel(c.req.param('id'))));
  app.post('/api/runs/:id/retry', async (c) => {
    const run = store.getRun(c.req.param('id'));
    if (!run) throw new HttpError(404, 'Run not found.');
    // A channel message's answer goes back to the person who sent it.
    const viaChannel = run.trigger === 'channel' ? channels.retry(run) : null;
    if (viaChannel) return c.json(viaChannel, 202);
    const retried = runs.enqueue({
      agentId: run.agentId,
      threadId: run.threadId,
      prompt: run.prompt,
      display: { role: 'system', author: 'You', content: 'Retrying the previous request.' },
      trigger: run.trigger,
      triggerRef: run.triggerRef,
      parentRunId: run.parentRunId,
      depth: run.depth,
    });
    return c.json(retried, 202);
  });

  // ---------- files ----------
  app.get('/api/agents/:id/files', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const dir = agentPath(c.req.query('path') || WORKSPACE);
    return c.json({ path: dir, entries: await computer.list(agent, dir) });
  });
  app.get('/api/agents/:id/files/download', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const file = agentPath(c.req.query('path') ?? '');
    const data = await readForServe(agent, file, !!c.req.header('range'));
    const name = path.posix.basename(file).replace(/"/g, '');
    // Images, video, audio, PDFs and plain text open in the browser (chat previews use this); anything else downloads.
    const type = c.req.query('inline') ? inlineType(file) : null;
    return fileResponse(data, c.req.header('range'), {
      'Content-Type': type ?? 'application/octet-stream',
      'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename="${encodeURIComponent(name)}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox",
      // Agents overwrite files (e.g. a fresh screenshot under the same name), so always revalidate.
      'Cache-Control': 'private, no-cache',
    });
  });
  /**
   * Pages and media an agent made, for showing in the chat: HTML runs with its scripts and
   * animations in a sandbox (no access to AgentDeck), and its relative links load sibling files.
   */
  app.get('/api/agents/:id/view/*', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const rest = decodeURIComponent(new URL(c.req.url).pathname.split('/view/').slice(1).join('/view/'));
    const file = agentPath(`/${rest}`);
    const data = await readForServe(agent, file, !!c.req.header('range'));
    const html = /\.html?$/i.test(file);
    const sandbox = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals";
    return fileResponse(html ? Buffer.from(withHeightReporter(data.toString('utf8'))) : data, html ? undefined : c.req.header('range'), {
      'Content-Type': html ? 'text/html; charset=utf-8' : (inlineType(file) ?? 'application/octet-stream'),
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src * data: blob: 'unsafe-inline' 'unsafe-eval'; ${sandbox}`,
      'Cache-Control': 'private, no-cache',
    });
  });
  app.post('/api/agents/:id/files/upload', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const form = await c.req.parseBody({ all: true });
    const dir = agentPath(typeof form.path === 'string' ? form.path : `${WORKSPACE}/inbox`);
    const files = ([] as unknown[]).concat(form.files ?? []).filter((f): f is File => f instanceof File);
    await computer.ensureRunning(agent);
    const saved: string[] = [];
    for (const file of files) {
      if (file.size > MAX_UPLOAD) throw new HttpError(400, `${file.name} is larger than 200 MB.`);
      const target = agentPath(path.posix.join(dir, path.posix.basename(file.name)));
      await computer.writeFile(agent, target, Buffer.from(await file.arrayBuffer()));
      saved.push(target);
    }
    log.info({ component: 'files', agentId: agent.id, files: saved }, 'Files uploaded');
    return c.json({ saved });
  });
  app.delete('/api/agents/:id/files', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const target = agentPath(c.req.query('path') ?? '');
    if ([HOME, WORKSPACE].includes(target)) throw new HttpError(400, 'That folder cannot be deleted.');
    const result = await computer.exec(agent, ['rm', '-rf', '--', target]);
    if (result.code !== 0) throw new HttpError(500, result.stderr.trim() || 'Delete failed.');
    log.warn({ component: 'files', agentId: agent.id, path: target }, 'File deleted by owner');
    return c.json({ deleted: target });
  });

  // ---------- storyboards ----------
  const boardOr404 = (id: string) => {
    const board = storyboards.get(id);
    if (!board || !ownsAgent(board.agentId)) throw new HttpError(404, 'Storyboard not found.');
    return board;
  };
  const wrap = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (error) {
      if (error instanceof HttpError || error instanceof z.ZodError) throw error;
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  };
  app.get('/api/agents/:id/storyboards', (c) => c.json(storyboards.list(agentOr404(c.req.param('id')).id)));
  // Higgsfield's video models, for the per-scene model picker.
  app.get('/api/agents/:id/video-models', async (c) => c.json(await videoModels.list(agentOr404(c.req.param('id')), { refresh: c.req.query('refresh') === '1' })));
  app.post('/api/agents/:id/storyboards', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const input = await body(c, storyboardSchema.pick({ title: true, aspect: true, brief: true }));
    return c.json(storyboards.create(agent, input), 201);
  });
  app.get('/api/storyboards/:id', (c) => c.json(boardOr404(c.req.param('id'))));
  app.put('/api/storyboards/:id', async (c) => {
    const board = boardOr404(c.req.param('id'));
    const patch = await body(c, storyboardSchema);
    return c.json(wrap(() => storyboards.update(board.id, patch)));
  });
  app.delete('/api/storyboards/:id', (c) => {
    storyboards.remove(boardOr404(c.req.param('id')).id);
    return c.json({ deleted: true });
  });
  // The file is the request body (not a form), so long footage streams straight to disk.
  app.post('/api/storyboards/:id/media', async (c) => {
    const board = boardOr404(c.req.param('id'));
    const name = c.req.query('name') ?? '';
    const stream = c.req.raw.body;
    if (!name || !stream) throw new HttpError(400, 'Send the file as the body, with ?name=.');
    const n = (key: string) => {
      const v = Number(c.req.query(key));
      return Number.isFinite(v) && v > 0 ? v : null;
    };
    try {
      return c.json(await storyboards.addMedia(board.id, { name, stream, duration: n('duration'), width: n('width'), height: n('height') }, 'owner'), 201);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  });
  app.get('/api/storyboards/:id/media/:mediaId', (c) => {
    const board = boardOr404(c.req.param('id'));
    const media = board.media.find((m) => m.id === c.req.param('mediaId'));
    if (!media) throw new HttpError(404, 'File not found.');
    return diskResponse(storyboards.mediaFile(board, media), c.req.header('range'), {
      'Content-Type': inlineType(media.name) ?? 'application/octet-stream',
      'Content-Disposition': `inline; filename="${encodeURIComponent(media.name)}"`,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      'Cache-Control': 'private, max-age=86400, immutable',
    });
  });
  app.delete('/api/storyboards/:id/media/:mediaId', (c) => {
    const board = boardOr404(c.req.param('id'));
    return c.json(wrap(() => storyboards.removeMedia(board.id, c.req.param('mediaId'))));
  });
  app.post('/api/storyboards/:id/render', async (c) => {
    const board = boardOr404(c.req.param('id'));
    const input = await body(c, renderSchema);
    try {
      return c.json(await storyboards.render(agentOr404(board.agentId), board.id, input), 202);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  });
  app.post('/api/storyboards/:id/export', async (c) => {
    const board = boardOr404(c.req.param('id'));
    try {
      const { storyboard } = await storyboards.export(agentOr404(board.agentId), board.id);
      return c.json(storyboard, 202);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  });
  app.post('/api/storyboards/:id/cancel', async (c) => {
    const board = boardOr404(c.req.param('id'));
    if (board.runId) await runs.cancel(board.runId).catch(() => undefined);
    return c.json(storyboards.get(board.id));
  });

  // ---------- skills ----------
  const skillsDir = `${HOME}/.agents/skills`;
  app.get('/api/agents/:id/skills', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    await computer.ensureRunning(agent);
    await computer.exec(agent, ['mkdir', '-p', skillsDir]);
    const entries = (await computer.list(agent, skillsDir)).filter((e) => e.type === 'dir');
    // Every file in every skill folder, and which of them are runnable (portable find, no -printf).
    const listed = async (extra: string[]) =>
      (await computer.exec(agent, ['find', skillsDir, '-mindepth', '2', '-type', 'f', ...extra])).stdout
        .toString('utf8')
        .split('\n')
        .map((line) => line.split('/.agents/skills/')[1])
        .filter(Boolean);
    const [all, runnable] = await Promise.all([listed([]), listed(['-perm', '-u+x'])]);
    const executable = new Set(runnable);
    const byName = new Map<string, { rel: string; mode: number }[]>();
    for (const path of all) {
      const [name, ...rest] = path.split('/');
      byName.set(name, [...(byName.get(name) ?? []), { rel: rest.join('/'), mode: executable.has(path) ? 0o755 : 0o644 }]);
    }
    const skills = await Promise.all(
      entries.map(async (e) => {
        const content = await computer.readFile(agent, `${e.path}/SKILL.md`).then((b) => b.toString('utf8')).catch(() => '');
        const description = /^description:\s*(.+)$/m.exec(content)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
        const files = (byName.get(e.name) ?? []).sort((a, b) => (a.rel === 'SKILL.md' ? -1 : b.rel === 'SKILL.md' ? 1 : a.rel.localeCompare(b.rel)));
        return { name: e.name, description, content, files: files.map((f) => f.rel), scripts: files.filter((f) => f.rel !== 'SKILL.md' && f.mode & 0o111).map((f) => f.rel) };
      }),
    );
    return c.json(skills);
  });
  app.put('/api/agents/:id/skills/:name', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const name = skillName.parse(c.req.param('name'));
    const { content } = await body(c, z.object({ content: z.string().min(1).max(200_000) }));
    await computer.ensureRunning(agent);
    await computer.writeFile(agent, `${skillsDir}/${name}/SKILL.md`, content);
    log.info({ component: 'skills', agentId: agent.id, skill: name }, 'Skill saved');
    return c.json({ saved: name });
  });
  app.delete('/api/agents/:id/skills/:name', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const name = skillName.parse(c.req.param('name'));
    await computer.exec(agent, ['rm', '-rf', '--', `${skillsDir}/${name}`]);
    log.warn({ component: 'skills', agentId: agent.id, skill: name }, 'Skill deleted');
    return c.json({ deleted: name });
  });
  app.post('/api/agents/:id/skills/:name/copy', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const name = skillName.parse(c.req.param('name'));
    const { to } = await body(c, z.object({ to: z.array(z.string()).min(1) }));
    await computer.ensureRunning(agent);
    const files = await readAgentSkill(computer, agent, name).catch((e: Error) => {
      throw new HttpError(404, e.message);
    });
    const skill = { name, description: '', files, size: 0, scripts: [], notes: [] };
    for (const id of to) await installOnAgent(computer, agentOr404(id), skill);
    return c.json({ copied: to.length });
  });
  app.get('/api/agents/:id/skills/:name/download', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const name = skillName.parse(c.req.param('name'));
    await computer.ensureRunning(agent);
    const files = await readAgentSkill(computer, agent, name).catch((e: Error) => {
      throw new HttpError(404, e.message);
    });
    if (!files.length) throw new HttpError(404, `The skill ${name} is empty.`);
    return zipResponse(c, name, files);
  });

  app.post('/api/agents/:id/skills/:name/share', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const name = skillName.parse(c.req.param('name'));
    await computer.ensureRunning(agent);
    const packed = await computer.exec(agent, ['tar', '-c', '-f', '-', '-C', skillsDir, '--', name], { timeoutMs: 60_000 });
    if (packed.code !== 0) throw new HttpError(404, `Could not read the skill ${name}: ${packed.stderr.trim() || 'not found'}`);
    await skillsOf().importTar(name, packed.stdout);
    log.info({ component: 'skills', agentId: agent.id, skill: name }, 'Skill shared with all agents');
    return c.json(skillsOf().get(name));
  });

  // ---------- shared skills (all agents) ----------
  app.get('/api/skills', (c) => c.json(skillsOf().list()));
  app.put('/api/skills/:name', async (c) => {
    const name = skillName.parse(c.req.param('name'));
    const { content } = await body(c, z.object({ content: z.string().min(1).max(200_000) }));
    skillsOf().save(name, content);
    log.info({ component: 'skills', skill: name }, 'Shared skill saved');
    return c.json(skillsOf().get(name));
  });
  app.delete('/api/skills/:name', (c) => {
    const name = skillName.parse(c.req.param('name'));
    skillsOf().remove(name);
    log.warn({ component: 'skills', skill: name }, 'Shared skill deleted');
    return c.json({ deleted: name });
  });

  app.get('/api/skills/:name/download', (c) => {
    const name = skillName.parse(c.req.param('name'));
    const files = skillsOf().read(name);
    if (!files.length) throw new HttpError(404, `No shared skill called ${name}.`);
    return zipResponse(c, name, files);
  });

  // ---------- adding skills from files (.skill, .zip, SKILL.md or a folder) ----------
  // Uploads are read and checked first, then installed where the owner chooses.
  const staged = new Map<string, { skills: SkillPackage[]; expires: number }>();
  app.post('/api/skills/import', async (c) => {
    const form = await c.req.parseBody({ all: true });
    const files = ([] as unknown[]).concat(form.files ?? []).filter((f): f is File => f instanceof File);
    const paths = ([] as unknown[]).concat(form.paths ?? []).map((p) => (typeof p === 'string' ? p : ''));
    if (!files.length) throw new HttpError(400, 'Choose a .skill or .zip file, a SKILL.md, or a skill folder.');
    const size = files.reduce((sum, f) => sum + f.size, 0);
    if (size > SKILL_LIMITS.total) throw new HttpError(400, `That upload is ${Math.round(size / 1024 / 1024)} MB; skills can be up to ${SKILL_LIMITS.total / 1024 / 1024} MB.`);
    const uploads = await Promise.all(files.map(async (f, i) => ({ path: paths[i] || f.name, data: Buffer.from(await f.arrayBuffer()) })));
    let skills: SkillPackage[];
    try {
      skills = readSkillUploads(uploads);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    const now = Date.now();
    for (const [key, entry] of staged) if (entry.expires < now) staged.delete(key);
    const id = randomUUID();
    staged.set(id, { skills, expires: now + 30 * 60_000 });
    const shared = new Set(skillsOf().list().map((s) => s.name));
    log.info({ component: 'skills', skills: skills.map((s) => s.name), files: files.length }, 'Skill upload read');
    return c.json({
      id,
      skills: skills.map((s) => ({ name: s.name, description: s.description, files: s.files.map((f) => f.rel), size: s.size, scripts: s.scripts, notes: s.notes, sharedExists: shared.has(s.name) })),
    });
  });
  app.post('/api/skills/import/:id/install', async (c) => {
    const entry = staged.get(c.req.param('id'));
    if (!entry) throw new HttpError(404, 'This upload expired. Upload the skill again.');
    const input = await body(c, z.object({ names: z.array(z.string()).optional(), shared: z.boolean().default(false), agentIds: z.array(z.string()).default([]) }));
    if (!input.shared && !input.agentIds.length) throw new HttpError(400, 'Choose where to add the skills: every agent, or some agents.');
    const chosen = entry.skills.filter((s) => !input.names || input.names.includes(s.name));
    if (!chosen.length) throw new HttpError(400, 'Choose at least one skill to add.');
    const agents = input.agentIds.map((id) => agentOr404(id));
    const results: { skill: string; target: string; ok: boolean; error?: string }[] = [];
    if (input.shared)
      for (const skill of chosen) {
        skillsOf().installPackage(skill);
        results.push({ skill: skill.name, target: 'shared', ok: true });
      }
    for (const agent of agents)
      for (const skill of chosen)
        try {
          await installOnAgent(computer, agent, skill);
          results.push({ skill: skill.name, target: agent.id, ok: true });
        } catch (error) {
          results.push({ skill: skill.name, target: agent.id, ok: false, error: error instanceof Error ? error.message : String(error) });
        }
    if (results.every((r) => r.ok)) staged.delete(c.req.param('id'));
    log.info({ component: 'skills', skills: chosen.map((s) => s.name), shared: input.shared, agents: agents.map((a) => a.id), failed: results.filter((r) => !r.ok).length }, 'Skills added');
    return c.json({ results });
  });

  // ---------- image generation (ChatGPT plan through Codex) ----------
  app.use('/api/imagegen/*', async (_c, next) => {
    adminOnly();
    await next();
  });
  app.get('/api/imagegen', async (c) => {
    adminOnly();
    return c.json(await imageGen.status());
  });
  app.post('/api/imagegen/login', async (c) => {
    try {
      return c.json(await imageGen.startLogin());
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
  });
  app.post('/api/imagegen/cancel', async (c) => {
    imageGen.cancelLogin();
    return c.json(await imageGen.status());
  });
  app.post('/api/imagegen/logout', async (c) => c.json(await imageGen.signOut()));
  app.post('/api/imagegen/test', async (c) => {
    const { prompt } = await body(c, z.object({ prompt: z.string().trim().min(3).max(2000) }));
    try {
      const image = await imageGen.generate({ prompt });
      const type = image.ext === 'jpg' ? 'image/jpeg' : `image/${image.ext}`;
      return c.json({ seconds: image.seconds, image: `data:${type};base64,${image.data.toString('base64')}` });
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
  });

  // ---------- connectors (Composio) ----------
  // ---------- each person's own Composio key ----------
  const composioView = () => {
    const key = accounts.composioKey(me().id);
    return { set: !!key, hint: key ? `…${key.slice(-4)}` : null, mode: key ? composioMode(key) : null };
  };
  app.get('/api/account/composio', (c) => c.json(composioView()));
  app.put('/api/account/composio', async (c) => {
    const { key } = await body(c, z.object({ key: z.string().max(4000).nullable() }));
    if (key?.trim()) {
      const check = await composio.verify(key);
      if (!check.ok)
        throw new HttpError(
          400,
          check.mode === 'connect'
            ? `Composio rejected this consumer key (ck_…): ${check.error}. Copy it again from composio.dev → Connect → Settings → Sessions & API Key.`
            : `Composio rejected this key: ${check.error}. Use your Connect consumer key (starts with ck_) or a project API key (starts with ak_).`,
        );
    }
    accounts.setComposioKey(me().id, key?.trim() || null);
    for (const id of accounts.workspaceIds(me().id)) for (const agent of store.agents(id)) composio.forget(agent);
    log.info({ component: 'composio', userId: me().id, set: !!key?.trim() }, 'Composio key updated');
    return c.json(composioView());
  });

  const composioFor = (agent: Agent) => composio.enabled(agent);
  app.get('/api/agents/:id/connections', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    if (!composioFor(agent)) return c.json({ enabled: false, accounts: [] });
    try {
      return c.json({ enabled: true, mode: composio.mode(agent), accounts: await composio.accounts(agent) });
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
  });
  app.post('/api/agents/:id/connections', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const { toolkit, alias } = await body(c, z.object({ toolkit: z.string().trim().min(1).max(60), alias: z.string().max(60).optional() }));
    if (!composioFor(agent)) throw new HttpError(403, 'Add your Composio API key under Account first.');
    try {
      const link = await composio.link(agent, toolkit, alias);
      log.info({ component: 'composio', agentId: agent.id, toolkit, alias }, 'Account connection started');
      return c.json(link);
    } catch (error) {
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
  });
  app.delete('/api/agents/:id/connections/:accountId', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    if (!composioFor(agent)) throw new HttpError(403, 'Add your Composio API key under Account first.');
    try {
      // Only an account that belongs to this agent can be removed.
      if (!(await composio.accounts(agent)).some((a) => a.id === c.req.param('accountId'))) throw new HttpError(404, 'Account not found.');
      await composio.disconnect(agent, c.req.param('accountId'));
      return c.json({ deleted: true });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(502, error instanceof Error ? error.message : String(error));
    }
  });

  // ---------- schedules ----------
  app.get('/api/schedules', (c) => c.json(store.schedules(c.req.query('agentId')).filter((s) => ownsAgent(s.agentId))));
  app.post('/api/schedules', async (c) => {
    const input = await body(
      c,
      z.object({
        agentId: z.string(),
        name: z.string().trim().min(1).max(120),
        cron: z.string().trim().min(1),
        timezone: z.string().optional().nullable(),
        prompt: z.string().trim().min(1),
      }),
    );
    agentOr404(input.agentId);
    try {
      if (!validateCron(input.cron, input.timezone)) throw new Error('never runs');
    } catch (error) {
      throw new HttpError(400, `Invalid cron: ${error instanceof Error ? error.message : String(error)}`);
    }
    const schedule = store.createSchedule({ ...input, createdBy: 'owner' });
    scheduler.sync(schedule);
    return c.json(store.schedule(schedule.id), 201);
  });
  app.patch('/api/schedules/:id', async (c) => {
    const current = store.schedule(c.req.param('id'));
    if (!current) throw new HttpError(404, 'Schedule not found.');
    const patch = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(120).optional(),
        cron: z.string().trim().min(1).optional(),
        timezone: z.string().nullable().optional(),
        prompt: z.string().trim().min(1).optional(),
        enabled: z.boolean().optional(),
      }),
    );
    if (patch.cron || patch.timezone !== undefined) {
      try {
        validateCron(patch.cron ?? current.cron, patch.timezone === undefined ? current.timezone : patch.timezone);
      } catch (error) {
        throw new HttpError(400, `Invalid cron: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const schedule = store.updateSchedule(current.id, patch);
    scheduler.sync(schedule);
    return c.json(store.schedule(schedule.id));
  });
  app.post('/api/schedules/:id/run', (c) => {
    const schedule = store.schedule(c.req.param('id'));
    if (!schedule) throw new HttpError(404, 'Schedule not found.');
    scheduler.fire(schedule.id);
    return c.json({ fired: true });
  });
  app.delete('/api/schedules/:id', (c) => {
    scheduler.remove(c.req.param('id'));
    store.deleteSchedule(c.req.param('id'));
    return c.json({ deleted: true });
  });

  // ---------- channels (instant message triggers) ----------
  const { channels } = platform;
  const kinds = CHANNEL_KINDS.map((k) => k.kind) as [ChannelKind, ...ChannelKind[]];
  const channelOr404 = (id: string) => {
    const record = store.channel(id);
    if (!record || !ownsAgent(record.agentId)) throw new HttpError(404, 'Channel not found.');
    return record;
  };
  // ---------- WhatsApp calls ----------
  app.get('/api/agents/:id/calls', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const enabled = callsEnabled(store, agent);
    const voice = callVoice(store, agent);
    if (c.req.query('check') !== '1') return c.json({ enabled, voice });
    try {
      return c.json({ enabled, voice, ...(await platform.calls.status(agent)) });
    } catch (error) {
      return c.json({ enabled, voice, linked: false, state: 'error', error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.patch('/api/agents/:id/calls', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const patch = await body(c, z.object({ enabled: z.boolean().optional(), voice: z.string().regex(/^[a-z]{2}_[a-z]+$/).nullable().optional() }));
    if (patch.enabled !== undefined) {
      setCallsEnabled(store, agent, patch.enabled);
      log.info({ component: 'calls', agentId: agent.id, enabled: patch.enabled }, `WhatsApp calls ${patch.enabled ? 'turned on' : 'turned off'}`);
    }
    if (patch.voice !== undefined) setCallVoice(store, agent, patch.voice);
    return c.json({ enabled: callsEnabled(store, agent), voice: callVoice(store, agent) });
  });
  app.post('/api/agents/:id/calls/link', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    try {
      return c.json(await platform.calls.login(agent));
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
  });
  app.post('/api/agents/:id/calls/hangup', (c) => c.json({ ok: platform.calls.hangup(agentOr404(c.req.param('id'))) }));
  app.get('/api/agents/:id/calls/live', (c) => c.json(platform.calls.live(agentOr404(c.req.param('id')))));
  app.post('/api/agents/:id/calls/converse', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const input = await body(
      c,
      z.object({
        to: z.string().min(7).max(30),
        goal: z.string().trim().min(5).max(1000),
        context: z.string().max(3000).optional(),
        language: z.string().regex(/^[a-z]{2}$/).optional(),
        maxMinutes: z.number().int().min(1).max(20).optional(),
      }),
    );
    try {
      const result = await platform.calls.converse(agent, input);
      return c.json({ ...result, report: describeConversation(input.to, result) });
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
  });
  app.post('/api/agents/:id/calls/test', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const input = await body(c, z.object({ to: z.string().min(7).max(30), message: z.string().trim().min(3).max(1200), language: z.string().regex(/^[a-z]{2}$/).optional() }));
    try {
      const result = await platform.calls.call(agent, input);
      return c.json({ ...result, summary: describeCall(input.to, result) });
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
  });

  // ---------- voices for spoken replies ----------
  app.get('/api/voices', async (c) => {
    try {
      return c.json({ available: true, voices: await platform.voice.voices() });
    } catch (error) {
      return c.json({ available: false, voices: [], error: error instanceof Error ? error.message : String(error) });
    }
  });
  app.get('/api/voices/:id/sample', async (c) => {
    try {
      const audio = await platform.voice.sample(c.req.param('id'));
      return c.body(new Uint8Array(audio), 200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'private, max-age=86400' });
    } catch (error) {
      throw new HttpError(404, error instanceof Error ? error.message : String(error));
    }
  });
  const voiceFields = {
    voice: z.enum(['off', 'mirror', 'always']).optional(),
    voiceId: z.string().regex(/^[a-z]{2}_[a-z]+$/).optional(),
    transcribe: z.boolean().optional(),
  };
  /** Voice settings live in the channel's config beside its connection fields. */
  const applyVoice = (config: Record<string, string>, input: { voice?: string; voiceId?: string; transcribe?: boolean }) => {
    if (input.voice) config.voice = input.voice;
    if (input.voiceId) config.voiceId = input.voiceId;
    if (input.transcribe !== undefined) config.transcribe = input.transcribe ? 'on' : 'off';
    return config;
  };
  app.get('/api/channels', (c) => c.json(channels.list(c.req.query('agentId')).filter((ch) => ownsAgent(ch.agentId))));
  app.get('/api/channel-kinds', (c) => c.json(CHANNEL_KINDS));
  app.post('/api/agents/:id/channels', async (c) => {
    const agent = agentOr404(c.req.param('id'));
    const input = await body(
      c,
      z.object({
        kind: z.enum(kinds),
        name: z.string().trim().min(1).max(80),
        config: z.record(z.string(), z.string()).default({}),
        allowFrom: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
        allowAll: z.boolean().default(false),
        autoReply: z.boolean().default(true),
        ...voiceFields,
      }),
    );
    const info = channelKind(input.kind);
    const config: Record<string, string> = {};
    for (const field of info.fields) if (input.config[field.key]?.trim()) config[field.key] = input.config[field.key].trim();
    applyVoice(config, input);
    const missing = info.fields.filter((f) => f.required && !config[f.key]).map((f) => f.label);
    if (missing.length) throw new HttpError(400, `Fill in: ${missing.join(', ')}.`);
    const record = store.createChannel({ ...input, config, agentId: agent.id, createdBy: 'owner' });
    log.info({ component: 'channel', agentId: agent.id, channelId: record.id }, `${info.label} channel "${record.name}" created`);
    await channels.start(record.id);
    return c.json(channels.get(record.id), 201);
  });
  app.patch('/api/channels/:id', async (c) => {
    const current = channelOr404(c.req.param('id'));
    const patch = await body(
      c,
      z.object({
        name: z.string().trim().min(1).max(80).optional(),
        config: z.record(z.string(), z.string()).optional(),
        allowFrom: z.array(z.string().trim().min(1).max(200)).max(200).optional(),
        allowAll: z.boolean().optional(),
        autoReply: z.boolean().optional(),
        enabled: z.boolean().optional(),
        ...voiceFields,
      }),
    );
    let config = current.config;
    if (patch.config) {
      // Blank or masked secret fields keep the stored value.
      config = { ...current.config };
      for (const field of channelKind(current.kind).fields) {
        const value = patch.config[field.key];
        if (value === undefined || (field.secret && (!value.trim() || value.startsWith('••••')))) continue;
        if (value.trim()) config[field.key] = value.trim();
        else delete config[field.key];
      }
    }
    if (patch.voice || patch.voiceId || patch.transcribe !== undefined) config = applyVoice({ ...config }, patch);
    const { voice: _v, voiceId: _vi, transcribe: _t, ...fields } = patch;
    store.updateChannel(current.id, {
      ...fields,
      config,
      ...(patch.allowFrom ? { pending: current.pending.filter((p) => !patch.allowFrom!.includes(p.id)) } : {}),
    });
    const restart = patch.config !== undefined || patch.enabled !== undefined;
    if (restart) await (patch.enabled === false ? channels.stop(current.id) : channels.start(current.id));
    const view = channels.get(current.id)!;
    bus.emit({ type: 'channel', channel: view });
    return c.json(view);
  });
  app.post('/api/channels/:id/restart', async (c) => {
    await channels.start(channelOr404(c.req.param('id')).id);
    return c.json(channels.get(c.req.param('id')));
  });
  app.post('/api/channels/:id/logout', async (c) => {
    await channels.logout(channelOr404(c.req.param('id')).id);
    return c.json(channels.get(c.req.param('id')));
  });
  app.post('/api/channels/:id/allow', async (c) => {
    const { sender } = await body(c, z.object({ sender: z.string().trim().min(1).max(200) }));
    return c.json(channels.allow(channelOr404(c.req.param('id')).id, sender));
  });
  app.post('/api/channels/:id/dismiss', async (c) => {
    const { sender } = await body(c, z.object({ sender: z.string().trim().min(1).max(200) }));
    return c.json(channels.dismiss(channelOr404(c.req.param('id')).id, sender));
  });
  app.delete('/api/channels/:id', async (c) => {
    await channels.remove(channelOr404(c.req.param('id')).id);
    return c.json({ deleted: true });
  });

  // ---------- memory ----------
  const memoryKinds = MEMORY_KINDS.map((k) => k.kind) as [MemoryKind, ...MemoryKind[]];
  const memoryOr404 = (id: string) => {
    const memory = store.memory(id);
    if (!memory || !ownsWorkspace(memory.workspaceId)) throw new HttpError(404, 'Memory not found.');
    return memory;
  };
  app.get('/api/memories', (c) => {
    const agentId = c.req.query('agentId');
    const scope = (c.req.query('scope') ?? (agentId ? 'visible' : 'all')) as 'agent' | 'shared' | 'visible' | 'all';
    return c.json(
      store.memories({ agentId: agentId ?? null, workspaceId: agentId ? null : workspaceOf(c), scope, q: c.req.query('q') || undefined, limit: Number(c.req.query('limit') ?? 500) }),
    );
  });
  app.post('/api/memories', async (c) => {
    const input = await body(
      c,
      z.object({ agentId: z.string().nullable(), kind: z.enum(memoryKinds).default('fact'), content: z.string().trim().min(2).max(2000), pinned: z.boolean().optional() }),
    );
    if (input.agentId) agentOr404(input.agentId);
    const memory = store.addMemory({ ...input, workspaceId: workspaceOf(c), createdBy: 'owner' });
    bus.emit({ type: 'memory', memory });
    return c.json(memory, 201);
  });
  app.patch('/api/memories/:id', async (c) => {
    const memory = memoryOr404(c.req.param('id'));
    const patch = await body(
      c,
      z.object({ agentId: z.string().nullable().optional(), kind: z.enum(memoryKinds).optional(), content: z.string().trim().min(2).max(2000).optional(), pinned: z.boolean().optional() }),
    );
    if (patch.agentId) agentOr404(patch.agentId);
    const updated = store.updateMemory(memory.id, patch);
    bus.emit({ type: 'memory', memory: updated });
    return c.json(updated);
  });
  app.delete('/api/memories/:id', (c) => {
    const memory = memoryOr404(c.req.param('id'));
    store.deleteMemory(memory.id);
    bus.emit({ type: 'memory_deleted', memoryId: memory.id });
    return c.json({ deleted: true });
  });

  // ---------- teams ----------
  const teamOr404 = (id: string) => {
    const team = store.team(id);
    if (!team || !ownsWorkspace(team.workspaceId)) throw new HttpError(404, 'Team not found.');
    return team;
  };
  const teamSchema = z.object({
    name: z.string().trim().min(1).max(80),
    goal: z.string().max(4000).optional(),
    leadId: z.string(),
    memberIds: z.array(z.string()).max(30).default([]),
  });
  /** Every member of a team must come from the lead's workspace. */
  const sameWorkspace = (leadId: string, ids: string[]) => {
    const lead = agentOr404(leadId);
    for (const id of ids)
      if (agentOr404(id).workspaceId !== lead.workspaceId) throw new HttpError(400, `${agentOr404(id).name} is in another workspace than ${lead.name}.`);
  };
  app.get('/api/teams', (c) => c.json(store.teams(workspaceOf(c))));
  app.post('/api/teams', async (c) => {
    const input = await body(c, teamSchema);
    sameWorkspace(input.leadId, input.memberIds);
    const team = store.createTeam({ ...input, memberIds: [input.leadId, ...input.memberIds] });
    bus.emit({ type: 'team', team });
    log.info({ component: 'teams', teamId: team.id }, `Team "${team.name}" created`);
    return c.json(team, 201);
  });
  app.patch('/api/teams/:id', async (c) => {
    const team = teamOr404(c.req.param('id'));
    const patch = await body(c, teamSchema.partial());
    const lead = patch.leadId ?? team.leadId;
    sameWorkspace(lead, patch.memberIds ?? team.memberIds);
    if (agentOr404(lead).workspaceId !== team.workspaceId) throw new HttpError(400, 'The lead must be in the team workspace.');
    const updated = store.updateTeam(team.id, { ...patch, ...(patch.memberIds ? { memberIds: [lead, ...patch.memberIds] } : {}) });
    bus.emit({ type: 'team', team: updated });
    return c.json(updated);
  });
  app.delete('/api/teams/:id', (c) => {
    const team = teamOr404(c.req.param('id'));
    store.deleteTeam(team.id);
    bus.emit({ type: 'team_deleted', teamId: team.id });
    log.info({ component: 'teams', teamId: team.id }, `Team "${team.name}" deleted`);
    return c.json({ deleted: true });
  });
  app.get('/api/teams/:id/feed', (c) => {
    const team = teamOr404(c.req.param('id'));
    return c.json({ team, messages: store.teamMessages(team.id), tasks: store.tasks({ teamId: team.id, limit: 300 }) });
  });
  app.post('/api/teams/:id/messages', async (c) => {
    const team = teamOr404(c.req.param('id'));
    const { text } = await body(c, z.object({ text: z.string().trim().min(1).max(20_000) }));
    return c.json(platform.teams.post(team.id, { kind: 'owner' }, text), 201);
  });
  app.post('/api/teams/:id/tasks', async (c) => {
    const team = teamOr404(c.req.param('id'));
    const input = await body(c, z.object({ assigneeId: z.string(), title: z.string().trim().min(2).max(200), brief: z.string().trim().min(2).max(20_000) }));
    const assignee = agentOr404(input.assigneeId);
    if (!team.memberIds.includes(assignee.id)) throw new HttpError(400, `${assignee.name} is not in this team.`);
    const { task } = platform.teams.delegate({ team, from: null, assignee, title: input.title, brief: input.brief });
    return c.json(task, 201);
  });
  app.post('/api/tasks/:id/cancel', async (c) => {
    try {
      return c.json(await platform.teams.cancelTask(c.req.param('id')));
    } catch (error) {
      throw new HttpError(404, error instanceof Error ? error.message : String(error));
    }
  });

  // ---------- workspaces ----------
  /** Validates a clone request: agents of one source workspace, all of them when none are listed. */
  const cloneSources = (input: z.infer<typeof cloneSchema>) => {
    const from = workspaceOr404(input.from);
    const all = store.agents(from.id);
    if (!input.agentIds) return all;
    return input.agentIds.map((id) => {
      const agent = all.find((a) => a.id === id);
      if (!agent) throw new HttpError(400, `Agent ${id} is not in "${from.name}".`);
      return agent;
    });
  };
  app.get('/api/workspaces', (c) => {
    accounts.ensureWorkspace(me().id);
    return c.json(store.workspaceSummaries().filter((w) => ownsWorkspace(w.id)));
  });
  app.post('/api/workspaces', async (c) => {
    const input = await body(c, workspaceSchema.extend({ clone: cloneSchema.optional() }));
    const sources = input.clone ? cloneSources(input.clone) : [];
    const workspace = platform.workspaces.create(input);
    accounts.claim(workspace.id, me().id);
    const result = input.clone ? platform.workspaces.clone(workspace, sources, input.clone.options) : { agents: [], teams: [] };
    return c.json({ workspace, agents: result.agents, teams: result.teams }, 201);
  });
  app.patch('/api/workspaces/:id', async (c) => {
    const workspace = workspaceOr404(c.req.param('id'));
    const updated = store.updateWorkspace(workspace.id, await body(c, workspaceSchema.partial()));
    bus.emit({ type: 'workspace', workspace: updated });
    return c.json(updated);
  });
  app.post('/api/workspaces/:id/clone', async (c) => {
    const workspace = workspaceOr404(c.req.param('id'));
    const input = await body(c, cloneSchema);
    const { agents, teams } = platform.workspaces.clone(workspace, cloneSources(input), input.options);
    return c.json({ workspace, agents, teams }, 201);
  });
  app.delete('/api/workspaces/:id', async (c) => {
    const workspace = workspaceOr404(c.req.param('id'));
    if (accounts.workspaceIds(me().id).length <= 1) throw new HttpError(409, 'This is your only workspace. Create another one before deleting it.');
    try {
      await platform.workspaces.remove(workspace.id, { purge: c.req.query('purge') === '1', force: true });
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    return c.json({ deleted: true });
  });

  // ---------- notifications & logs ----------
  const myNotifications = (limit: number) => store.notifications(5000).filter((n) => (n.agentId ? ownsAgent(n.agentId) : isAdmin())).slice(0, limit);
  app.get('/api/notifications', (c) => c.json(myNotifications(Number(c.req.query('limit') ?? 100))));
  app.post('/api/notifications/read', async (c) => {
    const { ids } = await body(c, z.object({ ids: z.array(z.string()).optional() }));
    const mine = new Set(myNotifications(5000).map((n) => n.id));
    store.markNotificationsRead((ids ?? [...mine]).filter((id) => mine.has(id)));
    return c.json({ ok: true });
  });
  app.get('/api/logs', (c) => {
    adminOnly();
    return c.json(
      readLogs(platform.logFile, {
        limit: Number(c.req.query('limit') ?? 300),
        level: c.req.query('level'),
        q: c.req.query('q'),
        agentId: c.req.query('agentId'),
        runId: c.req.query('runId'),
      }),
    );
  });

  // ---------- live updates ----------
  /** Live updates only carry what the person may see. */
  const visibleTo = (user: User, event: BusEvent): boolean => {
    const owns = (workspaceId: string | null | undefined) => !!workspaceId && accounts.ownerOf(workspaceId) === user.id;
    const agentOk = (agentId: string | null | undefined) => !!agentId && owns(store.agent(agentId)?.workspaceId);
    switch (event.type) {
      case 'run':
        return agentOk(event.run.agentId);
      case 'run_event':
      case 'message':
        return agentOk(event.agentId);
      case 'agent':
        return owns(event.agent.workspaceId);
      case 'status':
        return agentOk(event.status.agentId);
      case 'notification':
        return event.notification.agentId ? agentOk(event.notification.agentId) : user.role === 'admin';
      case 'thread':
        return agentOk(event.thread.agentId);
      case 'schedule':
        return agentOk(event.schedule.agentId);
      case 'channel':
        return agentOk(event.channel.agentId);
      case 'memory':
        return owns(event.memory.workspaceId);
      case 'team':
        return owns(event.team.workspaceId);
      case 'team_message':
        return owns(store.team(event.message.teamId)?.workspaceId);
      case 'task':
        return agentOk(event.task.assigneeId);
      case 'workspace':
        return owns(event.workspace.id);
      case 'storyboard':
        return agentOk(event.storyboard.agentId);
      case 'log':
      case 'image_build':
        return user.role === 'admin';
      default:
        // Deletions carry only an id.
        return true;
    }
  };
  app.get('/api/stream', (c) => {
    const user = me();
    return streamSSE(c, async (stream) => {
      const queue: string[] = [];
      let wake: (() => void) | null = null;
      const unsubscribe = bus.subscribe((event) => {
        try {
          if (!visibleTo(user, event)) return;
        } catch {
          return;
        }
        queue.push(JSON.stringify(event));
        if (queue.length > 5000) queue.splice(0, queue.length - 5000);
        wake?.();
      });
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      await stream.writeSSE({ event: 'ready', data: '{}' });
      while (!stream.aborted) {
        if (!queue.length)
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, 15_000);
          });
        wake = null;
        if (stream.aborted) break;
        if (!queue.length) {
          await stream.writeSSE({ event: 'ping', data: String(Date.now()) });
          continue;
        }
        const batch = queue.splice(0, queue.length);
        for (const data of batch) await stream.writeSSE({ event: 'bus', data });
      }
      unsubscribe();
    });
  });

  // ---------- beta feedback ----------
  const feedbackSchema = z.object({
    answers: z.object({
      items: z
        .record(
          z.string().max(80),
          z.object({ rating: z.number().int().min(1).max(5).nullable().optional(), picks: z.array(z.string().max(60)).max(12).optional(), text: z.string().max(5000).optional() }),
        )
        .refine((r) => Object.keys(r).length <= 30, 'Too many answers.'),
      contactOk: z.boolean(),
    }),
    step: z.number().int().min(0).max(30),
    submit: z.boolean().optional(),
  });
  app.get('/api/feedback', (c) => c.json(feedback.state(me().id)));
  app.put('/api/feedback', async (c) => {
    const input = await body(c, feedbackSchema);
    const state = feedback.save(me().id, input);
    if (input.submit) log.info({ component: 'feedback', userId: me().id }, 'Feedback sent');
    return c.json(state);
  });
  app.post('/api/feedback/dismiss', (c) => c.json(feedback.dismiss(me().id)));
  app.get('/api/admin/feedback', (c) => {
    adminOnly();
    return c.json(feedback.all());
  });

  // ---------- admin: people and sign-up policy ----------
  const adminView = () => ({
    users: accounts.users().map((u) => ({ ...u, agents: accounts.agentCount(u.id), workspaces: accounts.workspaceIds(u.id).length, activeDays: feedback.activity(u.id).days })),
    signupMode: accounts.signupMode(),
    agentLimit: accounts.agentLimit(),
  });
  app.get('/api/admin', (c) => {
    adminOnly();
    return c.json(adminView());
  });
  app.put('/api/admin/policy', async (c) => {
    adminOnly();
    const input = await body(c, z.object({ signupMode: z.enum(['open', 'approval', 'closed']).optional(), agentLimit: z.number().int().min(0).max(100).optional() }));
    accounts.setPolicy(input);
    return c.json(adminView());
  });
  app.patch('/api/admin/users/:id', async (c) => {
    adminOnly();
    const input = await body(c, z.object({ role: z.enum(['admin', 'user']).optional(), status: z.enum(['active', 'pending', 'disabled']).optional() }));
    try {
      accounts.update(c.req.param('id'), input);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    log.info({ component: 'accounts', userId: c.req.param('id'), ...input }, 'Account updated by admin');
    return c.json(adminView());
  });
  app.delete('/api/admin/users/:id', async (c) => {
    adminOnly();
    const id = c.req.param('id');
    if (id === me().id) throw new HttpError(400, 'You cannot remove your own account.');
    for (const workspaceId of accounts.workspaceIds(id)) {
      try {
        await platform.workspaces.remove(workspaceId, { purge: true, force: true });
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
      }
    }
    try {
      accounts.removeUser(id);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    log.warn({ component: 'accounts', userId: id }, 'Account removed by admin');
    return c.json(adminView());
  });

  return app;
}
