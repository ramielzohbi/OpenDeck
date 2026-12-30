import type { SharedSkills } from './shared-skills.ts';
import readline from 'node:readline';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Logger } from 'pino';
import type { Bus } from './bus.ts';
import type { Store } from './db.ts';
import type { Computer } from './computer.ts';
import { HOME, WORKSPACE } from './computer.ts';

/** Codex's home on the agent's computer: sign-in, sessions, skills and per-run profiles. */
export const CODEX_HOME = `${HOME}/.codex`;
import type { Settings } from './settings.ts';
import type { ResultInfo } from './stream.ts';
import { CodexStreamParser, explainCodexFailure } from './codex-stream.ts';
import { codexProfile } from './codex-config.ts';
import { systemPrompt } from './prompt.ts';
import { recallFor } from './memory.ts';
import type { Agent, Attachment, Message, Run, RunTrigger, Thread } from '../shared/types.ts';

/** How far back, and how many messages from the agent's other chats each run sees. */
const RECENT_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const RECENT_LIMIT = 30;

/** How many hops a chain of agent-to-agent messages and team handoffs may take. */
export const MAX_DEPTH = 8;

export interface EnqueueInput {
  agentId: string;
  threadId: string;
  /** What Claude receives. */
  prompt: string;
  /** What the chat shows for this turn. */
  display: { role: Message['role']; author: string; content: string; attachments?: Attachment[] };
  trigger: RunTrigger;
  triggerRef?: string | null;
  parentRunId?: string | null;
  depth?: number;
}

export interface McpConfigBuilder {
  (agent: Agent, runId: string, note: (message: string) => void): Promise<Record<string, unknown>>;
}

interface Active {
  runId: string;
  agentId: string;
  child: ChildProcessWithoutNullStreams | null;
  cancelled: boolean;
  timedOut: boolean;
  extraArgs?: string[];
}

/**
 * Runs Claude Code turns inside agents' computers. One turn at a time per thread; other
 * messages for that thread wait in order. Every step is stored as a run event, and every
 * failure ends as a visible error message and a notification, never silence.
 */
export class RunManager {
  private queues = new Map<string, string[]>();
  private active = new Map<string, Active>();
  private waiters = new Map<string, Array<(run: Run) => void>>();

  constructor(
    private deps: {
      store: Store;
      bus: Bus;
      computer: Computer;
      settings: Settings;
      log: Logger;
      mcpConfig: McpConfigBuilder;
      /** The shared skills of the agent's owner. */
      sharedSkills?: (agent: Agent) => SharedSkills | null;
      /** The owner's Codex sign-in (auth.json), and where a refreshed one is saved after a run. */
      codexAuth: {
        get(agent: Agent): string | null;
        save(agent: Agent, authJson: string): void;
      };
      codexBin?: string;
    },
  ) {}

  enqueue(input: EnqueueInput): Run {
    const { store, bus } = this.deps;
    const depth = input.depth ?? 0;
    if (depth > MAX_DEPTH) throw new Error(`Agent message chain is too deep (more than ${MAX_DEPTH} hops).`);
    const run = store.createRun({
      agentId: input.agentId,
      threadId: input.threadId,
      trigger: input.trigger,
      triggerRef: input.triggerRef,
      parentRunId: input.parentRunId,
      depth,
      prompt: input.prompt,
    });
    const message = store.addMessage({
      threadId: input.threadId,
      role: input.display.role,
      author: input.display.author,
      content: input.display.content,
      runId: run.id,
      attachments: input.display.attachments ?? [],
    });
    bus.emit({ type: 'message', message, agentId: input.agentId });
    bus.emit({ type: 'run', run });
    this.deps.log.info(
      { component: 'runner', agentId: input.agentId, runId: run.id, trigger: input.trigger },
      `Run queued (${input.trigger})`,
    );
    const queue = this.queues.get(input.threadId) ?? [];
    queue.push(run.id);
    this.queues.set(input.threadId, queue);
    this.emitStatus(input.agentId);
    void this.pump(input.threadId);
    return run;
  }

  /** Resolves when the run reaches a final state. */
  waitFor(runId: string, timeoutMs: number): Promise<Run> {
    const current = this.deps.store.getRun(runId);
    if (current && !['queued', 'running'].includes(current.status)) return Promise.resolve(current);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(this.deps.store.getRun(runId)!), timeoutMs);
      const list = this.waiters.get(runId) ?? [];
      list.push((run) => {
        clearTimeout(timer);
        resolve(run);
      });
      this.waiters.set(runId, list);
    });
  }

  busy(agentId: string) {
    return [...this.active.values()].some((a) => a.agentId === agentId);
  }

  queued(agentId: string) {
    let count = 0;
    for (const [threadId, ids] of this.queues) {
      const thread = this.deps.store.thread(threadId);
      if (thread?.agentId === agentId) count += ids.length;
    }
    return count;
  }

  activeRunIds() {
    return [...this.active.values()].map((a) => a.runId);
  }

  async cancel(runId: string): Promise<Run> {
    const { store } = this.deps;
    const run = store.getRun(runId);
    if (!run) throw new Error('Run not found.');
    if (run.status === 'queued') {
      const queue = this.queues.get(run.threadId) ?? [];
      this.queues.set(
        run.threadId,
        queue.filter((id) => id !== runId),
      );
      return this.finish(run, { status: 'cancelled', error: 'Cancelled before it started.' }, 'Cancelled before it started.');
    }
    const active = [...this.active.values()].find((a) => a.runId === runId);
    if (!active) return run;
    active.cancelled = true;
    const agent = store.agent(run.agentId);
    this.event(run, 'status', 'Cancel requested by owner');
    if (agent) await this.deps.computer.cancelRun(agent, runId).catch(() => undefined);
    setTimeout(() => active.child?.kill('SIGKILL'), 15_000).unref();
    return store.getRun(runId)!;
  }

  /** After a server restart: runs that were mid-flight are reported as interrupted; queued runs resume. */
  recover(): { interrupted: Run[]; queued: Run[] } {
    const { store, log } = this.deps;
    const interrupted: Run[] = [];
    for (const run of store.runs({ status: 'running', limit: 1000 })) {
      interrupted.push(run);
      this.finish(
        run,
        { status: 'interrupted', error: 'AgentDeck restarted while this run was in progress.' },
        'AgentDeck restarted while this run was in progress. Send the message again to retry.',
      );
      log.warn({ component: 'runner', runId: run.id, agentId: run.agentId }, 'Run interrupted by restart');
    }
    const queued = store.runs({ status: 'queued', limit: 1000 }).reverse();
    for (const run of queued) {
      const queue = this.queues.get(run.threadId) ?? [];
      queue.push(run.id);
      this.queues.set(run.threadId, queue);
    }
    for (const threadId of new Set(queued.map((r) => r.threadId))) void this.pump(threadId);
    return { interrupted, queued };
  }

  private emitStatus(agentId: string) {
    this.onStatusChange?.(agentId);
  }
  onStatusChange?: (agentId: string) => void;
  /** Starts computers within the server's limits (set by the platform). */
  capacity?: {
    start(agent: Agent, options: { wait: boolean; note?: (message: string) => void; cancelled?: () => boolean }): Promise<void>;
    touch(agent: Agent): void;
  };

  private async pump(threadId: string): Promise<void> {
    if (this.active.has(threadId)) return;
    const queue = this.queues.get(threadId);
    const nextId = queue?.shift();
    if (!nextId) return;
    const run = this.deps.store.getRun(nextId);
    if (!run || run.status !== 'queued') return this.pump(threadId);
    const active: Active = { runId: run.id, agentId: run.agentId, child: null, cancelled: false, timedOut: false };
    this.active.set(threadId, active);
    this.emitStatus(run.agentId);
    try {
      await this.execute(run, active);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log.error({ component: 'runner', runId: run.id, agentId: run.agentId, err: error }, `Run crashed: ${message}`);
      const current = this.deps.store.getRun(run.id);
      if (current && ['queued', 'running'].includes(current.status))
        this.finish(current, { status: 'failed', error: message }, message);
    } finally {
      this.active.delete(threadId);
      this.emitStatus(run.agentId);
      void this.pump(threadId);
    }
  }

  /** MCP servers built for each active run, written into its Codex profile. */
  private mcpServers = new Map<string, Record<string, unknown>>();

  /** Codex refreshes its tokens in auth.json during a run; keep the newest copy for the owner's next run. */
  private async keepRefreshedAuth(agent: Agent, before: string) {
    try {
      const after = (await this.deps.computer.readFile(agent, `${CODEX_HOME}/auth.json`)).toString('utf8');
      if (after.trim() && after !== before) {
        JSON.parse(after);
        this.deps.codexAuth.save(agent, after);
      }
    } catch (error) {
      this.deps.log.warn({ component: 'runner', agentId: agent.id, err: error }, 'Could not read back the refreshed OpenAI sign-in');
    }
  }

  private seq = new Map<string, number>();
  private event(run: Run, type: Parameters<Store['addEvent']>[2], summary: string, data?: unknown) {
    const next = (this.seq.get(run.id) ?? 0) + 1;
    this.seq.set(run.id, next);
    const event = this.deps.store.addEvent(run.id, next, type, summary, data);
    this.deps.bus.emit({ type: 'run_event', event, agentId: run.agentId, threadId: run.threadId });
    return event;
  }

  private finish(
    run: Run,
    patch: Partial<Run> & { status: Run['status'] },
    reply: string,
  ): Run {
    const { store, bus, log } = this.deps;
    const finishedAt = Date.now();
    const updated = store.updateRun(run.id, {
      ...patch,
      finishedAt,
      durationMs: patch.durationMs ?? (run.startedAt ? finishedAt - run.startedAt : null),
    });
    const agent = store.agent(run.agentId);
    const ok = patch.status === 'succeeded';
    const message = store.addMessage({
      threadId: run.threadId,
      role: ok ? 'assistant' : 'error',
      author: agent?.name ?? 'agent',
      content: reply || (ok ? '(The agent finished without a written reply.)' : 'The run failed without an error message.'),
      runId: run.id,
      attachments: [],
    });
    bus.emit({ type: 'message', message, agentId: run.agentId });
    bus.emit({ type: 'run', run: updated });
    if (!ok && patch.status !== 'cancelled') {
      const notification = store.addNotification({
        agentId: run.agentId,
        level: 'error',
        title: `${agent?.name ?? 'Agent'}: run ${patch.status}`,
        body: patch.error ?? reply,
        runId: run.id,
      });
      bus.emit({ type: 'notification', notification });
    }
    log[ok ? 'info' : patch.status === 'cancelled' ? 'warn' : 'error'](
      { component: 'runner', agentId: run.agentId, runId: run.id, status: patch.status, error: patch.error ?? undefined },
      `Run ${patch.status}`,
    );
    this.seq.delete(run.id);
    for (const waiter of this.waiters.get(run.id) ?? []) waiter(updated);
    this.waiters.delete(run.id);
    return updated;
  }

  private async execute(queued: Run, active: Active) {
    const { store, bus, computer, settings, log } = this.deps;
    const agent = store.agent(queued.agentId);
    const thread = store.thread(queued.threadId);
    if (!agent || !thread) return this.finish(queued, { status: 'failed', error: 'Agent or chat was deleted.' }, 'Agent or chat was deleted.');
    let run = store.updateRun(queued.id, { status: 'running', startedAt: Date.now() });
    bus.emit({ type: 'run', run });
    log.info({ component: 'runner', agentId: agent.id, runId: run.id }, 'Run started');

    let token = this.deps.codexAuth.get(agent);
    if (!token) {
      const text = 'This account has no OpenAI sign-in. Sign out of OpenDeck and continue with OpenAI again.';
      this.event(run, 'error', text);
      return this.finish(run, { status: 'failed', error: 'Missing OpenAI sign-in' }, text);
    }

    this.event(run, 'status', "Starting the agent's computer");
    try {
      if (this.capacity)
        await this.capacity.start(agent, { wait: true, note: (message) => this.event(run, 'status', message), cancelled: () => active.cancelled });
      else await computer.ensureRunning(agent);
    } catch (error) {
      if (active.cancelled) return this.finish(run, { status: 'cancelled', error: 'Cancelled.' }, 'Cancelled.');
      const text = `Could not start ${agent.name}'s computer: ${error instanceof Error ? error.message : String(error)}`;
      this.event(run, 'error', text);
      return this.finish(run, { status: 'failed', error: text }, text);
    }
    if (active.cancelled) return this.finish(run, { status: 'cancelled', error: 'Cancelled.' }, 'Cancelled.');

    const notes: string[] = [];
    const mcp = await this.deps.mcpConfig(agent, run.id, (note) => {
      notes.push(note);
      this.event(run, 'status', note);
    });
    // Each run gets its own Codex profile (instructions, MCP servers, model), layered on the user config.
    const profile = `run-${run.id.replace(/[^a-zA-Z0-9-]/g, '')}`;
    const mcpFile = `${CODEX_HOME}/${profile}.config.toml`;
    this.mcpServers.set(run.id, mcp);
    // Codex reads the owner's sign-in from ~/.codex/auth.json and refreshes it there. A copy that
    // Codex refreshed on this computer since OpenDeck last saw it wins over the stored one.
    const current = await computer.readFile(agent, `${CODEX_HOME}/auth.json`).then((b) => b.toString('utf8')).catch(() => '');
    if (current && current !== token && newerAuth(current, token)) {
      this.deps.codexAuth.save(agent, current);
      token = current;
    } else await computer.writeFile(agent, `${CODEX_HOME}/auth.json`, token);
    await computer.exec(agent, ['chmod', '600', `${CODEX_HOME}/auth.json`]).catch(() => undefined);
    // On a shared computer the instructions travel in the developer instructions, so agents never overwrite each other's.
    if (agent.ownComputer) await computer.writeFile(agent, `${CODEX_HOME}/AGENTS.md`, personaFile(agent));
    else await computer.exec(agent, ['mkdir', '-p', `${WORKSPACE}/${agent.slug}/outbox`]);
    const extraArgs: string[] = [];
    const shared = this.deps.sharedSkills?.(agent);
    if (shared) {
      try {
        await shared.syncTo(agent, computer);
      } catch (error) {
        // Shared skills are a convenience; the run goes ahead without them.
        const reason = error instanceof Error ? error.message : String(error);
        this.event(run, 'status', `Shared skills could not be copied to this computer: ${reason}`);
        log.warn({ component: 'runner', agentId: agent.id, runId: run.id, err: error }, 'Shared skills sync failed');
      }
    }
    active.extraArgs = extraArgs;

    const outcome = await this.attempt(agent, thread, run, active, mcpFile, token, false);
    run = store.getRun(run.id)!;
    this.capacity?.touch(agent);
    this.mcpServers.delete(run.id);
    void computer.exec(agent, ['rm', '-f', mcpFile]).catch(() => undefined);
    await this.keepRefreshedAuth(agent, token);
    return outcome;
  }

  private async attempt(
    agent: Agent,
    thread: Thread,
    run: Run,
    active: Active,
    mcpFile: string,
    token: string,
    retried: boolean,
  ): Promise<Run> {
    const { store, computer, settings, log } = this.deps;
    const resume = thread.sessionId && !retried ? thread.sessionId : null;
    const model = agent.model || settings.defaultModel();
    const peers = store.agents(agent.workspaceId);
    const memories = recallFor(store, agent, run.prompt);
    if (!retried && memories.length) {
      store.touchMemories(memories.map((m) => m.id));
      this.event(run, 'status', `Recalled ${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}`, { memories: memories.map((m) => ({ id: m.id, kind: m.kind, content: m.content })) });
    }
    const recent = store.recentElsewhere(agent.id, thread.id, { since: Date.now() - RECENT_WINDOW_MS, limit: RECENT_LIMIT });
    if (!retried && recent.length) {
      const chats = new Set(recent.map((m) => m.threadId)).size;
      this.event(run, 'status', `Caught up on ${recent.length} recent message${recent.length === 1 ? '' : 's'} from ${chats} other chat${chats === 1 ? '' : 's'}`);
    }
    const instructions = systemPrompt(agent, peers, new Date(), {
      memories,
      teams: store.teamsOf(agent.id),
      recent,
      threadKind: thread.kind,
    });
    await computer.writeFile(agent, mcpFile, codexProfile({ instructions, model, servers: this.mcpServers.get(run.id) ?? {} }));
    const profile = mcpFile.split('/').pop()!.replace(/\.config\.toml$/, '');
    const cwd = agent.ownComputer ? WORKSPACE : `${WORKSPACE}/${agent.slug}`;
    const argv = [
      this.deps.codexBin ?? 'codex',
      'exec',
      '--json',
      '--skip-git-repo-check',
      // The agent's computer is the sandbox: a container of its own with sudo.
      '--dangerously-bypass-approvals-and-sandbox',
      '-C',
      cwd,
      '-p',
      profile,
      ...(active.extraArgs ?? []),
      ...(resume ? ['resume', resume] : []),
      '-',
    ];
    this.event(run, 'status', resume ? 'Continuing the conversation' : 'Starting a new conversation session');

    // Stop can arrive during profile preparation, before there is a process to kill.
    if (active.cancelled) return this.finish(run, { status: 'cancelled', error: 'Cancelled.' }, 'Cancelled.');
    const child = computer.spawnRun(agent, run.id, argv, {
      CODEX_HOME,
      // Codex only checks for updates in interactive sessions; keep it quiet anyway.
      CODEX_DISABLE_UPDATE_CHECK: '1',
    });
    active.child = child;
    child.stdin.on('error', () => undefined);
    child.stdin.end(run.prompt);

    let text = '';
    let lastText = '';
    let result: ResultInfo | null = null;
    let stderrTail = '';
    let stderrLines = 0;
    let sessionSaved = false;

    const timeoutMs = settings.maxRunMinutes() * 60_000;
    const timer = setTimeout(() => {
      active.timedOut = true;
      this.event(run, 'error', `Run exceeded ${settings.maxRunMinutes()} minutes; stopping it.`);
      void computer.cancelRun(agent, run.id).catch(() => undefined);
      setTimeout(() => child.kill('SIGKILL'), 15_000).unref();
    }, timeoutMs);

    const parser = new CodexStreamParser();
    const lines = readline.createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const parsed = parser.parse(line);
      if (!parsed) return;
      if (parsed.sessionId && !sessionSaved) {
        sessionSaved = true;
        store.updateThread(thread.id, { sessionId: parsed.sessionId });
      }
      if (parsed.failedMcp?.length)
        log.warn(
          { component: 'runner', agentId: agent.id, runId: run.id, servers: parsed.failedMcp },
          `MCP servers unavailable: ${parsed.failedMcp.join(', ')}`,
        );
      if (parsed.text) {
        text += (text ? '\n\n' : '') + parsed.text;
        lastText = parsed.text;
      }
      if (parsed.result) result = parsed.result;
      for (const event of parsed.events) this.event(run, event.type, event.summary, event.data);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const value = chunk.toString('utf8');
      stderrTail = (stderrTail + value).slice(-8000);
      for (const line of value.split('\n')) {
        if (!line.trim() || stderrLines >= 200) continue;
        stderrLines++;
        this.event(run, 'stderr', line.slice(0, 1000));
      }
    });

    const code: number | null = await new Promise((resolve) => {
      child.on('error', (error) => {
        stderrTail += `\n${error.message}`;
        resolve(null);
      });
      child.on('close', (exitCode) => resolve(exitCode));
    });
    await new Promise((r) => setImmediate(r));
    clearTimeout(timer);
    active.child = null;

    const finalResult = result as ResultInfo | null;
    const usage = finalResult
      ? {
          costUsd: finalResult.costUsd,
          numTurns: finalResult.numTurns,
          inputTokens: finalResult.inputTokens,
          outputTokens: finalResult.outputTokens,
          result: finalResult.text || lastText || null,
        }
      : {};

    if (active.cancelled) return this.finish(run, { status: 'cancelled', error: 'Cancelled by owner.', ...usage }, 'Stopped. The run was cancelled.');
    if (active.timedOut) {
      const message = `Stopped after ${settings.maxRunMinutes()} minutes (the run time limit). Partial output:\n\n${text || '(none)'}`;
      return this.finish(run, { status: 'failed', error: 'Timed out', ...usage }, message);
    }

    const failureText = `${finalResult?.text ?? ''}\n${stderrTail}`;
    if (!retried && resume && /no rollout found|no conversation found|thread\/resume failed/i.test(failureText)) {
      log.warn({ component: 'runner', agentId: agent.id, runId: run.id }, 'Saved session missing; starting a fresh session');
      this.event(run, 'status', 'The saved session was missing on this computer; retrying in a fresh session.');
      store.updateThread(thread.id, { sessionId: null });
      return this.attempt(agent, store.thread(thread.id)!, run, active, mcpFile, token, true);
    }

    // Codex's final answer is its last message; earlier messages are progress notes shown in the trace.
    if (finalResult && !finalResult.isError && code === 0)
      return this.finish(run, { status: 'succeeded', ...usage }, lastText || text);

    const raw = finalResult?.text || parser.lastError || stderrTail.trim() || `Codex exited with code ${code ?? 'unknown'}.`;
    const hint = explainCodexFailure(`${failureText}\n${parser.lastError}`);
    const message = hint ? `${hint}\n\nDetails: ${raw.slice(-1500)}` : `The run failed: ${raw.slice(-2000)}`;
    this.event(run, 'error', hint || raw.slice(-500));
    return this.finish(run, { status: 'failed', error: (hint || raw).slice(0, 2000), ...usage }, message);
  }
}

export function personaFile(agent: Agent) {
  return [
    `# ${agent.name}`,
    '',
    '<!-- Managed by OpenDeck: edit this in the agent settings. Use other files for your own notes. -->',
    '',
    agent.role ? `Role: ${agent.role}\n` : '',
    agent.persona || 'No extra instructions yet.',
    '',
  ].join('\n');
}

/** True when auth.json `a` was refreshed later than `b` and belongs to the same ChatGPT account. */
export function newerAuth(a: string, b: string): boolean {
  try {
    const x = JSON.parse(a) as { last_refresh?: string; tokens?: { account_id?: string } };
    const y = JSON.parse(b) as { last_refresh?: string; tokens?: { account_id?: string } };
    if (!x.tokens?.account_id || x.tokens.account_id !== y.tokens?.account_id) return false;
    return Date.parse(x.last_refresh ?? '') > Date.parse(y.last_refresh ?? '');
  } catch {
    return false;
  }
}
