import fs from 'node:fs';
import type { McpSecret } from './mcp-auth.ts';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  Storyboard,
  Agent,
  Attachment,
  McpServerConfig,
  Message,
  Notification,
  Run,
  RunEvent,
  RunEventType,
  RunStatus,
  RunTrigger,
  Schedule,
  Thread,
  Memory,
  MemoryKind,
  Team,
  TeamMessage,
  Task,
  TaskStatus,
  Workspace,
  WorkspaceSummary,
} from '../shared/types.ts';
import { DEFAULT_WORKSPACE } from '../shared/types.ts';
import type { ChannelKind, PendingSender } from '../shared/channels.ts';

type Row = Record<string, unknown>;

/** A channel as stored: settings with real secrets, plus connector bookmarks (cursor). */
export interface ChannelRecord {
  id: string;
  agentId: string;
  kind: ChannelKind;
  name: string;
  enabled: boolean;
  autoReply: boolean;
  allowAll: boolean;
  allowFrom: string[];
  pending: PendingSender[];
  config: Record<string, string>;
  cursor: Record<string, unknown>;
  hookKey: string;
  lastMessageAt: number | null;
  createdBy: string;
  createdAt: number;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#9a8cff',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  persona TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#7c9cff',
  desired TEXT NOT NULL DEFAULT 'stopped',
  mcp_json TEXT NOT NULL DEFAULT '[]',
  composio_enabled INTEGER NOT NULL DEFAULT 1,
  browser_enabled INTEGER NOT NULL DEFAULT 1,
  own_computer INTEGER NOT NULL DEFAULT 1,
  token TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'chat',
  peer TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS threads_agent ON threads(agent_id, updated_at);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  author TEXT NOT NULL,
  content TEXT NOT NULL,
  run_id TEXT,
  attachments TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, created_at);
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL,
  trigger_ref TEXT,
  parent_run_id TEXT,
  depth INTEGER NOT NULL DEFAULT 0,
  prompt TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  result TEXT,
  cost_usd REAL,
  duration_ms INTEGER,
  num_turns INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS runs_agent ON runs(agent_id, created_at);
CREATE INDEX IF NOT EXISTS runs_status ON runs(status);
CREATE TABLE IF NOT EXISTS run_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  data TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, seq);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cron TEXT NOT NULL,
  timezone TEXT,
  prompt TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT 'owner',
  last_run_at INTEGER,
  next_run_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id TEXT PRIMARY KEY,
  agent_id TEXT,
  level TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  run_id TEXT,
  read INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS notifications_created ON notifications(created_at);
CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  auto_reply INTEGER NOT NULL DEFAULT 1,
  allow_all INTEGER NOT NULL DEFAULT 0,
  allow_json TEXT NOT NULL DEFAULT '[]',
  pending_json TEXT NOT NULL DEFAULT '[]',
  config_json TEXT NOT NULL DEFAULT '{}',
  cursor_json TEXT NOT NULL DEFAULT '{}',
  hook_key TEXT NOT NULL,
  last_message_at INTEGER,
  created_by TEXT NOT NULL DEFAULT 'owner',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  agent_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'fact',
  content TEXT NOT NULL,
  pinned INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT 'owner',
  source TEXT,
  uses INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS memories_agent ON memories(agent_id, updated_at);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(id UNINDEXED, content, tokenize = 'porter unicode61');
CREATE TABLE IF NOT EXISTS teams (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  goal TEXT NOT NULL DEFAULT '',
  lead_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS team_members (
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  position INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (team_id, agent_id)
);
CREATE TABLE IF NOT EXISTS team_messages (
  id TEXT PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  author_kind TEXT NOT NULL,
  author_id TEXT,
  author_name TEXT NOT NULL,
  content TEXT NOT NULL,
  task_id TEXT,
  run_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS team_messages_team ON team_messages(team_id, created_at);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  team_id TEXT REFERENCES teams(id) ON DELETE SET NULL,
  from_id TEXT,
  from_name TEXT NOT NULL,
  assignee_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  brief TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  result TEXT,
  run_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_team ON tasks(team_id, created_at);
CREATE INDEX IF NOT EXISTS tasks_run ON tasks(run_id);
CREATE TABLE IF NOT EXISTS mcp_secrets (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, server_id)
);

CREATE TABLE IF NOT EXISTS storyboards (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS storyboards_agent ON storyboards(agent_id, updated_at);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const json = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
};
const num = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const str = (value: unknown) => (value === null || value === undefined ? null : String(value));

function toAgent(r: Row): Agent {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id ?? DEFAULT_WORKSPACE),
    slug: String(r.slug),
    name: String(r.name),
    role: String(r.role),
    persona: String(r.persona),
    model: String(r.model),
    color: String(r.color),
    desired: r.desired === 'running' ? 'running' : 'stopped',
    mcpServers: json<McpServerConfig[]>(r.mcp_json, []),
    composioEnabled: Number(r.composio_enabled) === 1,
    browserEnabled: Number(r.browser_enabled) === 1,
    ownComputer: r.own_computer === undefined || Number(r.own_computer) === 1,
    storyboardEnabled: Number(r.storyboard_enabled ?? 0) === 1,
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
function toThread(r: Row): Thread {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    title: String(r.title),
    kind: (r.kind as Thread['kind']) ?? 'chat',
    peer: str(r.peer),
    sessionId: str(r.session_id),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
export type RecentMessage = Message & { threadTitle: string; threadKind: Thread['kind'] };

function toMessage(r: Row): Message {
  return {
    id: String(r.id),
    threadId: String(r.thread_id),
    role: r.role as Message['role'],
    author: String(r.author),
    content: String(r.content),
    runId: str(r.run_id),
    attachments: json<Attachment[]>(r.attachments, []),
    createdAt: Number(r.created_at),
  };
}
function toRun(r: Row): Run {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    threadId: String(r.thread_id),
    trigger: r.trigger as RunTrigger,
    triggerRef: str(r.trigger_ref),
    parentRunId: str(r.parent_run_id),
    depth: Number(r.depth),
    prompt: String(r.prompt),
    status: r.status as RunStatus,
    error: str(r.error),
    result: str(r.result),
    costUsd: num(r.cost_usd),
    durationMs: num(r.duration_ms),
    numTurns: num(r.num_turns),
    inputTokens: num(r.input_tokens),
    outputTokens: num(r.output_tokens),
    createdAt: Number(r.created_at),
    startedAt: num(r.started_at),
    finishedAt: num(r.finished_at),
  };
}
function toEvent(r: Row): RunEvent {
  return {
    id: Number(r.id),
    runId: String(r.run_id),
    seq: Number(r.seq),
    type: r.type as RunEventType,
    summary: String(r.summary),
    data: json<unknown>(r.data, null),
    createdAt: Number(r.created_at),
  };
}
function toSchedule(r: Row): Schedule {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    name: String(r.name),
    cron: String(r.cron),
    timezone: str(r.timezone),
    prompt: String(r.prompt),
    enabled: Number(r.enabled) === 1,
    createdBy: String(r.created_by),
    lastRunAt: num(r.last_run_at),
    nextRunAt: num(r.next_run_at),
    createdAt: Number(r.created_at),
  };
}
function toChannelRecord(r: Row): ChannelRecord {
  return {
    id: String(r.id),
    agentId: String(r.agent_id),
    kind: r.kind as ChannelKind,
    name: String(r.name),
    enabled: Number(r.enabled) === 1,
    autoReply: Number(r.auto_reply) === 1,
    allowAll: Number(r.allow_all) === 1,
    allowFrom: json<string[]>(r.allow_json, []),
    pending: json<PendingSender[]>(r.pending_json, []),
    config: json<Record<string, string>>(r.config_json, {}),
    cursor: json<Record<string, unknown>>(r.cursor_json, {}),
    hookKey: String(r.hook_key),
    lastMessageAt: num(r.last_message_at),
    createdBy: String(r.created_by),
    createdAt: Number(r.created_at),
  };
}
function toNotification(r: Row): Notification {
  return {
    id: String(r.id),
    agentId: str(r.agent_id),
    level: r.level as Notification['level'],
    title: String(r.title),
    body: String(r.body),
    runId: str(r.run_id),
    read: Number(r.read) === 1,
    createdAt: Number(r.created_at),
  };
}

function toMemory(r: Row): Memory {
  return {
    id: String(r.id),
    workspaceId: String(r.workspace_id ?? DEFAULT_WORKSPACE),
    agentId: str(r.agent_id),
    kind: r.kind as MemoryKind,
    content: String(r.content),
    pinned: Number(r.pinned) === 1,
    createdBy: String(r.created_by),
    source: str(r.source),
    uses: Number(r.uses),
    lastUsedAt: num(r.last_used_at),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
function toWorkspace(r: Row): Workspace {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description),
    color: String(r.color),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}
function toTeamMessage(r: Row): TeamMessage {
  return {
    id: String(r.id),
    teamId: String(r.team_id),
    authorKind: r.author_kind as TeamMessage['authorKind'],
    authorId: str(r.author_id),
    authorName: String(r.author_name),
    content: String(r.content),
    taskId: str(r.task_id),
    runId: str(r.run_id),
    createdAt: Number(r.created_at),
  };
}
function toTask(r: Row): Task {
  return {
    id: String(r.id),
    teamId: str(r.team_id),
    fromId: str(r.from_id),
    fromName: String(r.from_name),
    assigneeId: String(r.assignee_id),
    title: String(r.title),
    brief: String(r.brief),
    status: r.status as TaskStatus,
    result: str(r.result),
    runId: str(r.run_id),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
  };
}

/** Words of a free-text query as an FTS5 OR-query of quoted terms (so user text cannot inject syntax). */
export function ftsQuery(text: string) {
  const words = [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [])].slice(0, 40);
  return words.map((w) => `"${w}"`).join(' OR ');
}

export function slugify(name: string) {
  return (
    name
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40) || 'agent'
  );
}

const MAX_EVENT_DATA = 64 * 1024;

export class Store {
  readonly db: DatabaseSync;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    this.migrate();
  }

  /** Columns added after the first release, and the default workspace that existing data moves into. */
  private migrate() {
    const has = (table: string, column: string) => this.all(`PRAGMA table_info(${table})`).some((c) => c.name === column);
    for (const table of ['agents', 'teams', 'memories'])
      if (!has(table, 'workspace_id')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN workspace_id TEXT NOT NULL DEFAULT '${DEFAULT_WORKSPACE}'`);
    if (!has('agents', 'own_computer')) this.db.exec('ALTER TABLE agents ADD COLUMN own_computer INTEGER NOT NULL DEFAULT 1');
    if (!has('agents', 'storyboard_enabled')) this.db.exec('ALTER TABLE agents ADD COLUMN storyboard_enabled INTEGER NOT NULL DEFAULT 0');
    this.db.exec(`CREATE INDEX IF NOT EXISTS agents_workspace ON agents(workspace_id);
      CREATE INDEX IF NOT EXISTS teams_workspace ON teams(workspace_id);
      CREATE INDEX IF NOT EXISTS memories_workspace ON memories(workspace_id, agent_id);`);
    if (!this.get('SELECT 1 FROM workspaces LIMIT 1')) {
      const now = Date.now();
      this.run('INSERT INTO workspaces (id, name, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', DEFAULT_WORKSPACE, 'Main', '', '#9a8cff', now, now);
    }
  }

  close() {
    this.db.close();
  }

  private all(sql: string, ...params: unknown[]): Row[] {
    return this.db.prepare(sql).all(...(params as never[])) as Row[];
  }
  private get(sql: string, ...params: unknown[]): Row | undefined {
    return this.db.prepare(sql).get(...(params as never[])) as Row | undefined;
  }
  private run(sql: string, ...params: unknown[]) {
    return this.db.prepare(sql).run(...(params as never[]));
  }

  // ---- settings ----
  setting(key: string): string | null {
    const row = this.get('SELECT value FROM settings WHERE key = ?', key);
    return row ? String(row.value) : null;
  }
  setSetting(key: string, value: string | null) {
    if (value === null) this.run('DELETE FROM settings WHERE key = ?', key);
    else
      this.run(
        'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        key,
        value,
      );
  }

  // ---- workspaces ----
  workspaces(): Workspace[] {
    return this.all('SELECT * FROM workspaces ORDER BY created_at').map(toWorkspace);
  }
  workspace(id: string): Workspace | null {
    const row = this.get('SELECT * FROM workspaces WHERE id = ?', id);
    return row ? toWorkspace(row) : null;
  }
  workspaceSummaries(): WorkspaceSummary[] {
    const count = (sql: string, id: string) => Number(this.get(sql, id)?.n ?? 0);
    return this.workspaces().map((w) => ({
      ...w,
      agents: count('SELECT COUNT(*) AS n FROM agents WHERE workspace_id = ?', w.id),
      teams: count('SELECT COUNT(*) AS n FROM teams WHERE workspace_id = ?', w.id),
      memories: count('SELECT COUNT(*) AS n FROM memories WHERE workspace_id = ?', w.id),
    }));
  }
  createWorkspace(input: { name: string; description?: string; color?: string }): Workspace {
    const id = randomUUID();
    const now = Date.now();
    this.run(
      'INSERT INTO workspaces (id, name, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.name.trim().slice(0, 60),
      (input.description ?? '').slice(0, 1000),
      input.color ?? '#9a8cff',
      now,
      now,
    );
    return this.workspace(id)!;
  }
  updateWorkspace(id: string, patch: { name?: string; description?: string; color?: string }): Workspace {
    const current = this.workspace(id);
    if (!current) throw new Error('Workspace not found.');
    this.run(
      'UPDATE workspaces SET name = ?, description = ?, color = ?, updated_at = ? WHERE id = ?',
      (patch.name ?? current.name).trim().slice(0, 60),
      (patch.description ?? current.description).slice(0, 1000),
      patch.color ?? current.color,
      Date.now(),
      id,
    );
    return this.workspace(id)!;
  }
  /** Removes a workspace whose agents are already gone, with its teams and shared memories. */
  deleteWorkspace(id: string) {
    if (this.get('SELECT 1 FROM agents WHERE workspace_id = ? LIMIT 1', id)) throw new Error('Remove the workspace agents first.');
    this.run('DELETE FROM teams WHERE workspace_id = ?', id);
    this.run('DELETE FROM memories WHERE workspace_id = ?', id);
    this.pruneMemoryIndex();
    this.run('DELETE FROM workspaces WHERE id = ?', id);
  }

  // ---- agents ----
  agents(workspaceId?: string | null): Agent[] {
    return (workspaceId
      ? this.all('SELECT * FROM agents WHERE workspace_id = ? ORDER BY created_at', workspaceId)
      : this.all('SELECT * FROM agents ORDER BY created_at')
    ).map(toAgent);
  }
  agent(idOrSlug: string): Agent | null {
    const row = this.get('SELECT * FROM agents WHERE id = ? OR slug = ?', idOrSlug, idOrSlug);
    return row ? toAgent(row) : null;
  }
  agentToken(id: string): string | null {
    const row = this.get('SELECT token FROM agents WHERE id = ?', id);
    return row ? String(row.token) : null;
  }
  agentByToken(token: string): Agent | null {
    if (!token) return null;
    const row = this.get('SELECT * FROM agents WHERE token = ?', token);
    return row ? toAgent(row) : null;
  }
  createAgent(input: {
    workspaceId?: string;
    /** Slug to start from instead of one made from the name. */
    slug?: string;
    name: string;
    role?: string;
    persona?: string;
    model?: string;
    color?: string;
    mcpServers?: McpServerConfig[];
    composioEnabled?: boolean;
    browserEnabled?: boolean;
    ownComputer?: boolean;
    storyboardEnabled?: boolean;
  }): Agent {
    const id = randomUUID();
    const base = slugify(input.slug ?? input.name);
    let slug = base;
    for (let i = 2; this.get('SELECT 1 FROM agents WHERE slug = ?', slug); i++) slug = `${base}-${i}`;
    const now = Date.now();
    this.run(
      `INSERT INTO agents (id, workspace_id, slug, name, role, persona, model, color, desired, mcp_json, composio_enabled, browser_enabled, own_computer, storyboard_enabled, token, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'stopped', ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.workspaceId ?? DEFAULT_WORKSPACE,
      slug,
      input.name.trim(),
      input.role ?? '',
      input.persona ?? '',
      input.model ?? '',
      input.color ?? '#7c9cff',
      JSON.stringify(input.mcpServers ?? []),
      input.composioEnabled === false ? 0 : 1,
      input.browserEnabled === false ? 0 : 1,
      input.ownComputer === false ? 0 : 1,
      input.storyboardEnabled ? 1 : 0,
      randomBytes(32).toString('hex'),
      now,
      now,
    );
    return this.agent(id)!;
  }
  updateAgent(
    id: string,
    patch: Partial<Pick<Agent, 'name' | 'role' | 'persona' | 'model' | 'color' | 'desired' | 'mcpServers' | 'composioEnabled' | 'browserEnabled' | 'storyboardEnabled'>>,
  ): Agent {
    const current = this.agent(id);
    if (!current) throw new Error('Agent not found.');
    const next = { ...current, ...patch };
    this.run(
      `UPDATE agents SET name = ?, role = ?, persona = ?, model = ?, color = ?, desired = ?, mcp_json = ?, composio_enabled = ?, browser_enabled = ?, storyboard_enabled = ?, updated_at = ? WHERE id = ?`,
      next.name,
      next.role,
      next.persona,
      next.model,
      next.color,
      next.desired,
      JSON.stringify(next.mcpServers),
      next.composioEnabled ? 1 : 0,
      next.browserEnabled ? 1 : 0,
      next.storyboardEnabled ? 1 : 0,
      Date.now(),
      id,
    );
    return this.agent(id)!;
  }
  // ---- storyboards ----
  storyboards(agentId: string): Storyboard[] {
    return this.all('SELECT data FROM storyboards WHERE agent_id = ? ORDER BY updated_at DESC', agentId).map((r) => json<Storyboard>(r.data, null as never));
  }
  storyboard(id: string): Storyboard | null {
    const row = this.get('SELECT data FROM storyboards WHERE id = ?', id);
    return row ? json<Storyboard>(row.data, null as never) : null;
  }
  saveStoryboard(board: Storyboard) {
    this.run(
      'INSERT INTO storyboards (id, agent_id, data, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      board.id,
      board.agentId,
      JSON.stringify(board),
      board.createdAt,
      board.updatedAt,
    );
  }
  storyboardByRun(runId: string): Storyboard | null {
    const row = this.get("SELECT data FROM storyboards WHERE json_extract(data, '$.runId') = ?", runId);
    return row ? json<Storyboard>(row.data, null as never) : null;
  }
  deleteStoryboard(id: string) {
    this.run('DELETE FROM storyboards WHERE id = ?', id);
  }
  // ---- connector secrets (API keys and OAuth sign-ins; never sent to the browser) ----
  mcpSecret(agentId: string, serverId: string): McpSecret | null {
    const row = this.get('SELECT data FROM mcp_secrets WHERE agent_id = ? AND server_id = ?', agentId, serverId);
    return row ? json<McpSecret>(row.data, {}) : null;
  }
  saveMcpSecret(agentId: string, serverId: string, data: McpSecret) {
    this.run(
      'INSERT INTO mcp_secrets (agent_id, server_id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(agent_id, server_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
      agentId,
      serverId,
      JSON.stringify(data),
      Date.now(),
    );
  }
  mcpSecretIds(agentId: string): string[] {
    return this.all('SELECT server_id FROM mcp_secrets WHERE agent_id = ?', agentId).map((r) => String(r.server_id));
  }
  deleteMcpSecret(agentId: string, serverId: string) {
    this.run('DELETE FROM mcp_secrets WHERE agent_id = ? AND server_id = ?', agentId, serverId);
  }

  deleteAgent(id: string) {
    // A team whose lead is deleted passes the lead to its next member instead of vanishing.
    for (const team of this.teamsOf(id).filter((t) => t.leadId === id)) {
      const next = team.memberIds.find((m) => m !== id);
      if (next) this.run('UPDATE teams SET lead_id = ? WHERE id = ?', next, team.id);
    }
    this.run('DELETE FROM agents WHERE id = ?', id);
    this.pruneMemoryIndex();
  }

  // ---- threads ----
  threads(agentId: string): Thread[] {
    return this.all('SELECT * FROM threads WHERE agent_id = ? ORDER BY updated_at DESC', agentId).map(toThread);
  }
  thread(id: string): Thread | null {
    const row = this.get('SELECT * FROM threads WHERE id = ?', id);
    return row ? toThread(row) : null;
  }
  findThread(agentId: string, kind: Thread['kind'], peer: string): Thread | null {
    const row = this.get(
      'SELECT * FROM threads WHERE agent_id = ? AND kind = ? AND peer = ? ORDER BY created_at LIMIT 1',
      agentId,
      kind,
      peer,
    );
    return row ? toThread(row) : null;
  }
  createThread(agentId: string, title: string, kind: Thread['kind'] = 'chat', peer: string | null = null): Thread {
    const id = randomUUID();
    const now = Date.now();
    this.run(
      'INSERT INTO threads (id, agent_id, title, kind, peer, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      agentId,
      title.slice(0, 120) || 'New chat',
      kind,
      peer,
      now,
      now,
    );
    return this.thread(id)!;
  }
  updateThread(id: string, patch: { title?: string; sessionId?: string | null }) {
    const current = this.thread(id);
    if (!current) throw new Error('Thread not found.');
    this.run(
      'UPDATE threads SET title = ?, session_id = ?, updated_at = ? WHERE id = ?',
      (patch.title ?? current.title).slice(0, 120),
      patch.sessionId === undefined ? current.sessionId : patch.sessionId,
      Date.now(),
      id,
    );
    return this.thread(id)!;
  }
  deleteThread(id: string) {
    this.run('DELETE FROM threads WHERE id = ?', id);
  }

  // ---- messages ----
  messages(threadId: string, limit = 500): Message[] {
    return this.all(
      'SELECT * FROM (SELECT *, rowid AS rn FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at, rn',
      threadId,
      limit,
    ).map(toMessage);
  }
  /** The agent's latest messages in its other chats, oldest first, so every chat shares recent context. */
  recentElsewhere(agentId: string, excludeThreadId: string, options: { since: number; limit: number }): RecentMessage[] {
    return this.all(
      `SELECT m.*, t.title AS thread_title, t.kind AS thread_kind FROM messages m JOIN threads t ON t.id = m.thread_id
       WHERE t.agent_id = ? AND t.id <> ? AND m.created_at >= ? AND m.role IN ('user', 'assistant', 'agent') AND trim(m.content) <> 'NO_REPLY'
       ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?`,
      agentId,
      excludeThreadId,
      options.since,
      options.limit,
    )
      .map((r) => ({ ...toMessage(r), threadTitle: String(r.thread_title), threadKind: r.thread_kind as Thread['kind'] }))
      .reverse();
  }
  addMessage(input: Omit<Message, 'id' | 'createdAt'>): Message {
    const id = randomUUID();
    const now = Date.now();
    this.run(
      'INSERT INTO messages (id, thread_id, role, author, content, run_id, attachments, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.threadId,
      input.role,
      input.author,
      input.content,
      input.runId,
      JSON.stringify(input.attachments),
      now,
    );
    this.run('UPDATE threads SET updated_at = ? WHERE id = ?', now, input.threadId);
    return toMessage(this.get('SELECT * FROM messages WHERE id = ?', id)!);
  }

  // ---- runs ----
  createRun(input: {
    agentId: string;
    threadId: string;
    trigger: RunTrigger;
    triggerRef?: string | null;
    parentRunId?: string | null;
    depth?: number;
    prompt: string;
  }): Run {
    const id = randomUUID();
    this.run(
      `INSERT INTO runs (id, agent_id, thread_id, trigger, trigger_ref, parent_run_id, depth, prompt, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      id,
      input.agentId,
      input.threadId,
      input.trigger,
      input.triggerRef ?? null,
      input.parentRunId ?? null,
      input.depth ?? 0,
      input.prompt,
      Date.now(),
    );
    return this.getRun(id)!;
  }
  getRun(id: string): Run | null {
    const row = this.get('SELECT * FROM runs WHERE id = ?', id);
    return row ? toRun(row) : null;
  }
  updateRun(id: string, patch: Partial<Omit<Run, 'id' | 'agentId' | 'threadId' | 'createdAt'>>): Run {
    const columns: Record<string, string> = {
      status: 'status',
      error: 'error',
      result: 'result',
      costUsd: 'cost_usd',
      durationMs: 'duration_ms',
      numTurns: 'num_turns',
      inputTokens: 'input_tokens',
      outputTokens: 'output_tokens',
      startedAt: 'started_at',
      finishedAt: 'finished_at',
    };
    const sets: string[] = [];
    const values: unknown[] = [];
    for (const [key, value] of Object.entries(patch)) {
      const column = columns[key];
      if (!column) continue;
      sets.push(`${column} = ?`);
      values.push(value ?? null);
    }
    if (sets.length) this.run(`UPDATE runs SET ${sets.join(', ')} WHERE id = ?`, ...values, id);
    return this.getRun(id)!;
  }
  /** Startup must visit every pending run in enqueue order, even when timestamps tie.
   * Page by rowid because marking a run interrupted removes it from the next query. */
  *runsForRecovery(status: 'running' | 'queued'): Generator<Run> {
    let cursor = 0;
    for (;;) {
      const batch = this.all('SELECT rowid, * FROM runs WHERE status = ? AND rowid > ? ORDER BY rowid LIMIT 500', status, cursor);
      if (!batch.length) return;
      for (const row of batch) yield toRun(row);
      cursor = Number(batch[batch.length - 1].rowid);
    }
  }
  runs(filter: { agentId?: string; status?: string; threadId?: string; workspaceId?: string | null; limit?: number } = {}): Run[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.workspaceId) {
      where.push('agent_id IN (SELECT id FROM agents WHERE workspace_id = ?)');
      params.push(filter.workspaceId);
    }
    if (filter.agentId) {
      where.push('agent_id = ?');
      params.push(filter.agentId);
    }
    if (filter.threadId) {
      where.push('thread_id = ?');
      params.push(filter.threadId);
    }
    if (filter.status) {
      const statuses = filter.status.split(',');
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }
    const sql = `SELECT * FROM runs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    return this.all(sql, ...params, Math.min(filter.limit ?? 100, 1000)).map(toRun);
  }
  addEvent(runId: string, seq: number, type: RunEventType, summary: string, data: unknown): RunEvent {
    let text = data === undefined ? null : JSON.stringify(data);
    if (text && text.length > MAX_EVENT_DATA)
      text = JSON.stringify({ truncated: true, preview: text.slice(0, MAX_EVENT_DATA) });
    const result = this.run(
      'INSERT INTO run_events (run_id, seq, type, summary, data, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      runId,
      seq,
      type,
      summary.slice(0, 2000),
      text,
      Date.now(),
    );
    return toEvent(this.get('SELECT * FROM run_events WHERE id = ?', Number(result.lastInsertRowid))!);
  }
  events(runId: string): RunEvent[] {
    return this.all('SELECT * FROM run_events WHERE run_id = ? ORDER BY seq', runId).map(toEvent);
  }
  stats(workspaceId?: string | null) {
    const since = Date.now() - 24 * 3600 * 1000;
    const scope = workspaceId ? 'AND agent_id IN (SELECT id FROM agents WHERE workspace_id = ?)' : '';
    const row = this.get(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeeded,
              SUM(CASE WHEN status IN ('failed','interrupted') THEN 1 ELSE 0 END) AS failed,
              SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS running,
              SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued,
              COALESCE(SUM(cost_usd), 0) AS cost
       FROM runs WHERE created_at >= ? ${scope}`,
      since,
      ...(workspaceId ? [workspaceId] : []),
    )!;
    return {
      runs24h: Number(row.total ?? 0),
      succeeded24h: Number(row.succeeded ?? 0),
      failed24h: Number(row.failed ?? 0),
      running: Number(row.running ?? 0),
      queued: Number(row.queued ?? 0),
      costUsd24h: Number(row.cost ?? 0),
    };
  }

  // ---- schedules ----
  schedules(agentId?: string): Schedule[] {
    return (agentId
      ? this.all('SELECT * FROM schedules WHERE agent_id = ? ORDER BY created_at', agentId)
      : this.all('SELECT * FROM schedules ORDER BY created_at')
    ).map(toSchedule);
  }
  schedule(id: string): Schedule | null {
    const row = this.get('SELECT * FROM schedules WHERE id = ?', id);
    return row ? toSchedule(row) : null;
  }
  createSchedule(input: { agentId: string; name: string; cron: string; timezone?: string | null; prompt: string; createdBy?: string }): Schedule {
    const id = randomUUID();
    this.run(
      'INSERT INTO schedules (id, agent_id, name, cron, timezone, prompt, enabled, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)',
      id,
      input.agentId,
      input.name.slice(0, 120),
      input.cron,
      input.timezone ?? null,
      input.prompt,
      input.createdBy ?? 'owner',
      Date.now(),
    );
    return this.schedule(id)!;
  }
  updateSchedule(id: string, patch: Partial<Pick<Schedule, 'name' | 'cron' | 'timezone' | 'prompt' | 'enabled' | 'lastRunAt' | 'nextRunAt'>>) {
    const current = this.schedule(id);
    if (!current) throw new Error('Schedule not found.');
    const next = { ...current, ...patch };
    this.run(
      'UPDATE schedules SET name = ?, cron = ?, timezone = ?, prompt = ?, enabled = ?, last_run_at = ?, next_run_at = ? WHERE id = ?',
      next.name,
      next.cron,
      next.timezone,
      next.prompt,
      next.enabled ? 1 : 0,
      next.lastRunAt,
      next.nextRunAt,
      id,
    );
    return this.schedule(id)!;
  }
  deleteSchedule(id: string) {
    this.run('DELETE FROM schedules WHERE id = ?', id);
  }

  // ---- channels ----
  channels(agentId?: string): ChannelRecord[] {
    return (agentId
      ? this.all('SELECT * FROM channels WHERE agent_id = ? ORDER BY created_at', agentId)
      : this.all('SELECT * FROM channels ORDER BY created_at')
    ).map(toChannelRecord);
  }
  channel(id: string): ChannelRecord | null {
    const row = this.get('SELECT * FROM channels WHERE id = ?', id);
    return row ? toChannelRecord(row) : null;
  }
  createChannel(input: {
    agentId: string;
    kind: ChannelKind;
    name: string;
    config: Record<string, string>;
    allowFrom?: string[];
    allowAll?: boolean;
    autoReply?: boolean;
    createdBy?: string;
  }): ChannelRecord {
    const id = randomUUID();
    this.run(
      `INSERT INTO channels (id, agent_id, kind, name, enabled, auto_reply, allow_all, allow_json, config_json, hook_key, created_by, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.agentId,
      input.kind,
      input.name.slice(0, 80),
      input.autoReply === false ? 0 : 1,
      input.allowAll ? 1 : 0,
      JSON.stringify(input.allowFrom ?? []),
      JSON.stringify(input.config),
      randomBytes(24).toString('base64url'),
      input.createdBy ?? 'owner',
      Date.now(),
    );
    return this.channel(id)!;
  }
  updateChannel(
    id: string,
    patch: Partial<Pick<ChannelRecord, 'name' | 'enabled' | 'autoReply' | 'allowAll' | 'allowFrom' | 'pending' | 'config' | 'cursor' | 'lastMessageAt'>>,
  ): ChannelRecord {
    const current = this.channel(id);
    if (!current) throw new Error('Channel not found.');
    const next = { ...current, ...patch };
    this.run(
      `UPDATE channels SET name = ?, enabled = ?, auto_reply = ?, allow_all = ?, allow_json = ?, pending_json = ?, config_json = ?, cursor_json = ?, last_message_at = ? WHERE id = ?`,
      next.name,
      next.enabled ? 1 : 0,
      next.autoReply ? 1 : 0,
      next.allowAll ? 1 : 0,
      JSON.stringify(next.allowFrom),
      JSON.stringify(next.pending),
      JSON.stringify(next.config),
      JSON.stringify(next.cursor),
      next.lastMessageAt,
      id,
    );
    return this.channel(id)!;
  }
  deleteChannel(id: string) {
    this.run('DELETE FROM channels WHERE id = ?', id);
  }

  // ---- notifications ----
  addNotification(input: Omit<Notification, 'id' | 'read' | 'createdAt'>): Notification {
    const id = randomUUID();
    this.run(
      'INSERT INTO notifications (id, agent_id, level, title, body, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      input.agentId,
      input.level,
      input.title.slice(0, 200),
      input.body.slice(0, 8000),
      input.runId,
      Date.now(),
    );
    return toNotification(this.get('SELECT * FROM notifications WHERE id = ?', id)!);
  }
  notifications(limit = 100, workspaceId?: string | null): Notification[] {
    return (workspaceId
      ? this.all(
          'SELECT * FROM notifications WHERE agent_id IS NULL OR agent_id IN (SELECT id FROM agents WHERE workspace_id = ?) ORDER BY created_at DESC LIMIT ?',
          workspaceId,
          limit,
        )
      : this.all('SELECT * FROM notifications ORDER BY created_at DESC LIMIT ?', limit)
    ).map(toNotification);
  }
  markNotificationsRead(ids?: string[]) {
    if (!ids) this.run('UPDATE notifications SET read = 1');
    else for (const id of ids) this.run('UPDATE notifications SET read = 1 WHERE id = ?', id);
  }

  // ---- memories ----
  /**
   * Memories by scope. 'visible' is what an agent knows: its own plus the shared memories of its
   * workspace. workspaceId narrows 'shared' and 'all' to one workspace.
   */
  memories(filter: { agentId?: string | null; workspaceId?: string | null; scope?: 'agent' | 'shared' | 'visible' | 'all'; q?: string; limit?: number } = {}): Memory[] {
    const where: string[] = [];
    const params: unknown[] = [];
    const scope = filter.scope ?? 'all';
    if (scope === 'agent') {
      where.push('m.agent_id = ?');
      params.push(filter.agentId);
    } else if (scope === 'shared') where.push('m.agent_id IS NULL');
    else if (scope === 'visible') {
      where.push('((m.agent_id IS NULL AND m.workspace_id = (SELECT workspace_id FROM agents WHERE id = ?)) OR m.agent_id = ?)');
      params.push(filter.agentId, filter.agentId);
    }
    if (filter.workspaceId && scope !== 'visible') {
      where.push('m.workspace_id = ?');
      params.push(filter.workspaceId);
    }
    const match = filter.q ? ftsQuery(filter.q) : '';
    if (filter.q && !match) return [];
    const sql = match
      ? `SELECT m.* FROM memories_fts f JOIN memories m ON m.id = f.id WHERE memories_fts MATCH ? ${where.length ? `AND ${where.join(' AND ')}` : ''} ORDER BY m.pinned DESC, bm25(memories_fts) LIMIT ?`
      : `SELECT m.* FROM memories m ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY m.pinned DESC, m.updated_at DESC LIMIT ?`;
    return this.all(sql, ...(match ? [match] : []), ...params, Math.min(filter.limit ?? 500, 2000)).map(toMemory);
  }
  memory(id: string): Memory | null {
    const row = this.get('SELECT * FROM memories WHERE id = ?', id);
    return row ? toMemory(row) : null;
  }
  /** Adds a memory, or refreshes an identical one in the same scope instead of duplicating it. */
  addMemory(input: { agentId: string | null; workspaceId?: string | null; kind: MemoryKind; content: string; pinned?: boolean; createdBy: string; source?: string | null }): Memory {
    const content = input.content.trim().slice(0, 2000);
    const workspaceId = this.memoryWorkspace(input.agentId, input.workspaceId);
    const same = this.get(
      'SELECT id FROM memories WHERE agent_id IS ? AND workspace_id = ? AND lower(trim(content)) = lower(?)',
      input.agentId,
      workspaceId,
      content,
    );
    if (same) return this.updateMemory(String(same.id), { kind: input.kind, ...(input.pinned ? { pinned: true } : {}) });
    const id = randomUUID();
    const now = Date.now();
    this.run(
      'INSERT INTO memories (id, workspace_id, agent_id, kind, content, pinned, created_by, source, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      workspaceId,
      input.agentId,
      input.kind,
      content,
      input.pinned ? 1 : 0,
      input.createdBy,
      input.source ?? null,
      now,
      now,
    );
    this.run('INSERT INTO memories_fts (id, content) VALUES (?, ?)', id, content);
    return this.memory(id)!;
  }
  /** A private memory lives in its agent's workspace; a shared one in the given workspace. */
  private memoryWorkspace(agentId: string | null, workspaceId?: string | null) {
    if (agentId) return String(this.get('SELECT workspace_id FROM agents WHERE id = ?', agentId)?.workspace_id ?? DEFAULT_WORKSPACE);
    return workspaceId || DEFAULT_WORKSPACE;
  }
  updateMemory(id: string, patch: Partial<Pick<Memory, 'kind' | 'content' | 'pinned' | 'agentId'>>): Memory {
    const current = this.memory(id);
    if (!current) throw new Error('Memory not found.');
    const next = { ...current, ...patch, content: (patch.content ?? current.content).trim().slice(0, 2000) };
    this.run(
      'UPDATE memories SET kind = ?, content = ?, pinned = ?, agent_id = ?, workspace_id = ?, updated_at = ? WHERE id = ?',
      next.kind,
      next.content,
      next.pinned ? 1 : 0,
      next.agentId,
      next.agentId ? this.memoryWorkspace(next.agentId) : current.workspaceId,
      Date.now(),
      id,
    );
    if (patch.content !== undefined) {
      this.run('DELETE FROM memories_fts WHERE id = ?', id);
      this.run('INSERT INTO memories_fts (id, content) VALUES (?, ?)', id, next.content);
    }
    return this.memory(id)!;
  }
  deleteMemory(id: string) {
    this.run('DELETE FROM memories WHERE id = ?', id);
    this.run('DELETE FROM memories_fts WHERE id = ?', id);
  }
  /** Agent deletes cascade to memories but not to the search index. */
  pruneMemoryIndex() {
    this.run('DELETE FROM memories_fts WHERE id NOT IN (SELECT id FROM memories)');
  }
  touchMemories(ids: string[]) {
    const now = Date.now();
    for (const id of ids) this.run('UPDATE memories SET uses = uses + 1, last_used_at = ? WHERE id = ?', now, id);
  }

  // ---- teams ----
  teams(workspaceId?: string | null): Team[] {
    return (workspaceId
      ? this.all('SELECT * FROM teams WHERE workspace_id = ? ORDER BY created_at', workspaceId)
      : this.all('SELECT * FROM teams ORDER BY created_at')
    ).map((r) => this.toTeam(r));
  }
  team(id: string, workspaceId?: string | null): Team | null {
    const row = workspaceId
      ? this.get('SELECT * FROM teams WHERE workspace_id = ? AND (id = ? OR lower(name) = lower(?))', workspaceId, id, id)
      : this.get('SELECT * FROM teams WHERE id = ? OR lower(name) = lower(?)', id, id);
    return row ? this.toTeam(row) : null;
  }
  teamsOf(agentId: string): Team[] {
    return this.all(
      'SELECT t.* FROM teams t WHERE t.lead_id = ? OR t.id IN (SELECT team_id FROM team_members WHERE agent_id = ?) ORDER BY t.created_at',
      agentId,
      agentId,
    ).map((r) => this.toTeam(r));
  }
  private toTeam(r: Row): Team {
    const members = this.all('SELECT agent_id FROM team_members WHERE team_id = ? ORDER BY position', r.id).map((m) => String(m.agent_id));
    const leadId = String(r.lead_id);
    return {
      id: String(r.id),
      workspaceId: String(r.workspace_id ?? DEFAULT_WORKSPACE),
      name: String(r.name),
      goal: String(r.goal),
      leadId,
      memberIds: [leadId, ...members.filter((m) => m !== leadId)],
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    };
  }
  createTeam(input: { name: string; goal?: string; leadId: string; memberIds: string[] }): Team {
    const id = randomUUID();
    const now = Date.now();
    const workspaceId = String(this.get('SELECT workspace_id FROM agents WHERE id = ?', input.leadId)?.workspace_id ?? DEFAULT_WORKSPACE);
    this.run(
      'INSERT INTO teams (id, workspace_id, name, goal, lead_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      id,
      workspaceId,
      input.name.trim().slice(0, 80),
      input.goal ?? '',
      input.leadId,
      now,
      now,
    );
    this.setTeamMembers(id, input.memberIds);
    return this.team(id)!;
  }
  updateTeam(id: string, patch: { name?: string; goal?: string; leadId?: string; memberIds?: string[] }): Team {
    const current = this.team(id);
    if (!current) throw new Error('Team not found.');
    this.run(
      'UPDATE teams SET name = ?, goal = ?, lead_id = ?, updated_at = ? WHERE id = ?',
      (patch.name ?? current.name).trim().slice(0, 80),
      patch.goal ?? current.goal,
      patch.leadId ?? current.leadId,
      Date.now(),
      current.id,
    );
    if (patch.memberIds) this.setTeamMembers(current.id, patch.memberIds);
    return this.team(current.id)!;
  }
  private setTeamMembers(teamId: string, memberIds: string[]) {
    this.run('DELETE FROM team_members WHERE team_id = ?', teamId);
    [...new Set(memberIds)].forEach((agentId, i) => this.run('INSERT INTO team_members (team_id, agent_id, position) VALUES (?, ?, ?)', teamId, agentId, i));
  }
  deleteTeam(id: string) {
    this.run('DELETE FROM teams WHERE id = ?', id);
  }
  teamMessages(teamId: string, limit = 300): TeamMessage[] {
    return this.all(
      'SELECT * FROM (SELECT *, rowid AS rn FROM team_messages WHERE team_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?) ORDER BY created_at, rn',
      teamId,
      limit,
    ).map(toTeamMessage);
  }
  addTeamMessage(input: Omit<TeamMessage, 'id' | 'createdAt'>): TeamMessage {
    const id = randomUUID();
    this.run(
      'INSERT INTO team_messages (id, team_id, author_kind, author_id, author_name, content, task_id, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.teamId,
      input.authorKind,
      input.authorId,
      input.authorName,
      input.content.slice(0, 50_000),
      input.taskId,
      input.runId,
      Date.now(),
    );
    this.run('UPDATE teams SET updated_at = ? WHERE id = ?', Date.now(), input.teamId);
    return toTeamMessage(this.get('SELECT * FROM team_messages WHERE id = ?', id)!);
  }

  // ---- tasks ----
  tasks(filter: { teamId?: string; assigneeId?: string; status?: string; workspaceId?: string | null; limit?: number } = {}): Task[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.workspaceId) {
      where.push('assignee_id IN (SELECT id FROM agents WHERE workspace_id = ?)');
      params.push(filter.workspaceId);
    }
    if (filter.teamId) {
      where.push('team_id = ?');
      params.push(filter.teamId);
    }
    if (filter.assigneeId) {
      where.push('assignee_id = ?');
      params.push(filter.assigneeId);
    }
    if (filter.status) {
      const list = filter.status.split(',');
      where.push(`status IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    }
    return this.all(`SELECT * FROM tasks ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`, ...params, filter.limit ?? 200).map(toTask);
  }
  task(id: string): Task | null {
    const row = this.get('SELECT * FROM tasks WHERE id = ?', id);
    return row ? toTask(row) : null;
  }
  taskByRun(runId: string): Task | null {
    const row = this.get('SELECT * FROM tasks WHERE run_id = ?', runId);
    return row ? toTask(row) : null;
  }
  createTask(input: { teamId: string | null; fromId: string | null; fromName: string; assigneeId: string; title: string; brief: string }): Task {
    const id = randomUUID();
    const now = Date.now();
    this.run(
      'INSERT INTO tasks (id, team_id, from_id, from_name, assignee_id, title, brief, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      input.teamId,
      input.fromId,
      input.fromName,
      input.assigneeId,
      input.title.slice(0, 200),
      input.brief.slice(0, 50_000),
      'open',
      now,
      now,
    );
    return this.task(id)!;
  }
  updateTask(id: string, patch: Partial<Pick<Task, 'status' | 'result' | 'runId'>>): Task {
    const current = this.task(id);
    if (!current) throw new Error('Task not found.');
    const next = { ...current, ...patch };
    this.run('UPDATE tasks SET status = ?, result = ?, run_id = ?, updated_at = ? WHERE id = ?', next.status, next.result, next.runId, Date.now(), id);
    return this.task(id)!;
  }
}
