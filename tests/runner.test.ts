import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { harness, until, type Harness } from './helpers/harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

function setup(token?: string | null) {
  h = harness({ token });
  const { store } = h.platform;
  const agent = store.createAgent({ name: 'Lead Finder', role: 'Find leads' });
  const thread = store.createThread(agent.id, 'New chat');
  const send = (text: string) =>
    h.platform.runs.enqueue({
      agentId: agent.id,
      threadId: thread.id,
      prompt: text,
      display: { role: 'user', author: 'You', content: text },
      trigger: 'user',
    });
  const final = (runId: string) =>
    until(() => {
      const run = store.getRun(runId)!;
      return ['queued', 'running'].includes(run.status) ? null : run;
    });
  return { agent, thread, send, final, store };
}

describe('RunManager', () => {
  it('runs a turn, stores the reply, the trace and the session', async () => {
    const { send, final, store, thread } = setup();
    const run = send('hello there');
    const done = await final(run.id);
    expect(done.status).toBe('succeeded');
    expect(done.result).toBe('echo: hello there');
    expect(done.inputTokens).toBe(10);
    expect(done.outputTokens).toBe(3);
    const types = store.events(run.id).map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['status', 'init', 'tool_use', 'tool_result', 'text', 'result']));
    const messages = store.messages(thread.id);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1].content).toBe('echo: hello there');
    expect(store.thread(thread.id)!.sessionId).toBeTruthy();
  });

  it('resumes the saved session on the next turn', async () => {
    const { send, final, store, thread } = setup();
    await final(send('one').id);
    const session = store.thread(thread.id)!.sessionId;
    await final(send('two').id);
    expect(store.thread(thread.id)!.sessionId).toBe(session);
    const init = store.events(store.runs({ threadId: thread.id })[0].id).find((e) => e.type === 'init')!;
    expect((init.data as { sessionId: string }).sessionId).toBe(session);
  });

  it('runs one turn at a time per chat, in order', async () => {
    const { send, final, store, thread } = setup();
    const a = send('first');
    const b = send('second');
    expect(store.getRun(b.id)!.status).toBe('queued');
    await final(a.id);
    await final(b.id);
    const replies = store.messages(thread.id).filter((m) => m.role === 'assistant').map((m) => m.content);
    expect(replies).toEqual(['echo: first', 'echo: second']);
  });

  it('fails visibly when the owner has no OpenAI sign-in', async () => {
    const { send, final, store, thread } = setup(null);
    const done = await final(send('hi').id);
    expect(done.status).toBe('failed');
    const last = store.messages(thread.id).at(-1)!;
    expect(last.role).toBe('error');
    expect(last.content).toContain('continue with OpenAI');
    expect(store.notifications()[0]).toMatchObject({ level: 'error' });
  });

  it("writes the owner's sign-in into the computer and keeps the one Codex refreshed", async () => {
    const { send, final, agent } = setup();
    const before = JSON.parse(h.platform.accounts.codexAuth(h.ownerId)!);
    expect((await final(send('REFRESH_AUTH please').id)).status).toBe('succeeded');
    const written = fs.statSync(h.computer.local(agent, '/home/agent/.codex/auth.json'));
    expect(written.isFile()).toBe(true);
    const after = JSON.parse(h.platform.accounts.codexAuth(h.ownerId)!);
    expect(after.tokens.access_token).toBe('refreshed-access');
    expect(Date.parse(after.last_refresh)).toBeGreaterThan(Date.parse(before.last_refresh));
    // Stored encrypted, never as plain JSON.
    const raw = h.platform.store.db.prepare('SELECT codex_auth FROM users WHERE id = ?').get(h.ownerId) as { codex_auth: string };
    expect(raw.codex_auth.startsWith('v1:')).toBe(true);
    expect(raw.codex_auth).not.toContain('refreshed-access');
  });

  it('reports a crash with its stderr', async () => {
    const { send, final, store, thread } = setup();
    const done = await final(send('FAIL_EXIT please').id);
    expect(done.status).toBe('failed');
    expect(store.messages(thread.id).at(-1)!.content).toContain('boom: something broke');
    expect(store.events(done.id).some((e) => e.type === 'stderr')).toBe(true);
  });

  it('explains login failures', async () => {
    const { send, final, store, thread } = setup();
    const done = await final(send('AUTH_ERROR').id);
    expect(done.status).toBe('failed');
    expect(store.messages(thread.id).at(-1)!.content).toContain('continue with OpenAI again');
  });

  it('reports when the computer cannot start', async () => {
    const { send, final, store, thread } = setup();
    h.computer.failStart = true;
    const done = await final(send('hi').id);
    expect(done.status).toBe('failed');
    expect(store.messages(thread.id).at(-1)!.content).toContain('docker daemon unavailable');
  });

  it('cancels a running turn', async () => {
    const { send, final, store } = setup();
    const run = send('SLEEP for a while');
    await until(() => store.events(run.id).some((e) => e.type === 'text'));
    await h.platform.runs.cancel(run.id);
    const done = await final(run.id);
    expect(done.status).toBe('cancelled');
  });

  it('does not spawn Codex if Stop arrives during the final profile write', async () => {
    const { send, final } = setup();
    const spawn = vi.spyOn(h.computer, 'spawnRun');
    const write = h.computer.writeFile.bind(h.computer);
    let resume!: () => void;
    const pause = new Promise<void>((resolve) => { resume = resolve; });
    let preparing = false;
    h.computer.writeFile = async (...args) => {
      if (args[1].endsWith('.config.toml')) {
        preparing = true;
        await pause;
      }
      return write(...args);
    };
    const run = send('review this');
    await until(() => preparing);
    await h.platform.runs.cancel(run.id);
    resume();
    expect((await final(run.id)).status).toBe('cancelled');
    expect(spawn).not.toHaveBeenCalled();
  });

  it('records cancellation while waiting for capacity as cancelled', async () => {
    const { send, final } = setup();
    h.platform.runs.capacity = {
      start: async (_, { cancelled }) => {
        await until(() => cancelled?.());
        throw new Error('Cancelled while waiting for a computer.');
      },
      touch: () => {},
    };
    const run = send('waiting');
    await h.platform.runs.cancel(run.id);
    expect((await final(run.id)).status).toBe('cancelled');
  });

  it('cancels a queued turn without running it', async () => {
    const { send, final } = setup();
    const a = send('SLEEP');
    const b = send('later');
    await h.platform.runs.cancel(b.id);
    expect((await final(b.id)).status).toBe('cancelled');
    await h.platform.runs.cancel(a.id);
    await final(a.id);
  });

  it('stops runs that exceed the time limit', async () => {
    const { send, final, store } = setup();
    store.setSetting('max_run_minutes', '0.01');
    const done = await final(send('SLEEP').id);
    expect(done.status).toBe('failed');
    expect(done.error).toBe('Timed out');
  });

  it('starts a fresh session when the saved one is missing', async () => {
    const { send, final, store, thread } = setup();
    store.updateThread(thread.id, { sessionId: 'missing-123' });
    const done = await final(send('hi again').id);
    expect(done.status).toBe('succeeded');
    expect(store.thread(thread.id)!.sessionId).not.toBe('missing-123');
  });

  it('marks in-flight runs as interrupted after a restart and resumes queued ones', async () => {
    const { store, agent, thread, final } = setup();
    const stuck = store.createRun({ agentId: agent.id, threadId: thread.id, trigger: 'user', prompt: 'x' });
    store.updateRun(stuck.id, { status: 'running', startedAt: Date.now() });
    const waiting = store.createRun({ agentId: agent.id, threadId: thread.id, trigger: 'user', prompt: 'queued one' });
    h.platform.runs.recover();
    expect(store.getRun(stuck.id)!.status).toBe('interrupted');
    expect((await final(waiting.id)).status).toBe('succeeded');
  });

  it('gives Codex a per-run profile with instructions and MCP servers, and the persona as AGENTS.md', async () => {
    const { send, final, agent, store } = setup();
    const run = send('SHOW_PROFILE');
    const done = await final(run.id);
    expect(done.status).toBe('succeeded');
    const profile = store.messages(store.getRun(run.id)!.threadId).at(-1)!.content;
    expect(profile).toMatch(/^echo: developer_instructions = ".*You are Lead Finder/m);
    expect(profile).toContain('[mcp_servers.deck]');
    expect(profile).toMatch(/http_headers = \{ Authorization = "Bearer [^"]+", X-Deck-Run = "/);
    expect(profile).toContain('[mcp_servers.browser]');
    expect(profile).toContain('command = "playwright-mcp"');
    const persona = fs.readFileSync(h.computer.local(agent, '/home/agent/.codex/AGENTS.md'), 'utf8');
    expect(persona).toContain('Lead Finder');
    // The per-run profile is removed after the run.
    await until(() => !fs.existsSync(h.computer.local(agent, `/home/agent/.codex/run-${run.id}.config.toml`)));
  });

  it('refuses agent message chains that are too deep', () => {
    const { agent, thread } = setup();
    expect(() =>
      h.platform.runs.enqueue({
        agentId: agent.id,
        threadId: thread.id,
        prompt: 'x',
        display: { role: 'agent', author: 'x', content: 'x' },
        trigger: 'agent',
        depth: 9,
      }),
    ).toThrow(/too deep/);
  });
});
