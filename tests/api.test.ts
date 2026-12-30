import { afterEach, describe, expect, it, vi } from 'vitest';
import { testApi as createApi } from './helpers/harness.ts';
import { harness, until, type Harness } from './helpers/harness.ts';

let h: Harness;
afterEach(() => h?.cleanup());

function setup() {
  h = harness();
  const app = createApi(h.platform);
  const call = (path: string, init: RequestInit = {}) =>
    app.request(path, { ...init, headers: { 'x-agentdeck': '1', ...(init.body && typeof init.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) } });
  return { app, call };
}

describe('API', () => {
  it('requires the X-AgentDeck header on changes', async () => {
    const { app } = setup();
    const res = await app.request('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'x' }), headers: { 'Content-Type': 'application/json' } });
    expect(res.status).toBe(403);
  });

  it('creates, updates and lists agents', async () => {
    const { call } = setup();
    const created = await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'Trader Bot', role: 'Trades' }) });
    expect(created.status).toBe(201);
    const agent = await created.json();
    expect(agent.slug).toBe('trader-bot');
    const second = await (await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'Trader Bot' }) })).json();
    expect(second.slug).toBe('trader-bot-2');
    const patched = await (
      await call(`/api/agents/${agent.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ persona: 'Be careful', mcpServers: [{ name: 'github', type: 'http', url: 'https://example.com/mcp', enabled: true }] }),
      })
    ).json();
    expect(patched.persona).toBe('Be careful');
    expect(patched.mcpServers[0].name).toBe('github');
    const bad = await call(`/api/agents/${agent.id}`, { method: 'PATCH', body: JSON.stringify({ mcpServers: [{ name: 'bad name!', type: 'http' }] }) });
    expect(bad.status).toBe(400);
    expect((await (await call('/api/agents')).json()).length).toBe(2);
  });

  it('never returns secrets from settings', async () => {
    const { call } = setup();
    h.platform.settings.update({ composioKey: 'ck_secret_123456' }); // set directly: saving through the API checks it with Composio
    const text = await (await call('/api/settings')).text();
    expect(text).not.toContain('secret');
    expect(JSON.parse(text)).toMatchObject({ composioKeySet: true, composioKeyHint: '…3456' });
    // Nobody's ChatGPT tokens ever come back from the API.
    const me = await (await call('/api/auth/me')).text();
    expect(me).not.toMatch(/access-owner|refresh-owner|id_token/);
  });

  it('sends a chat message with attachments and gets a reply', async () => {
    const { call } = setup();
    const agent = await (await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'Helper' }) })).json();
    const thread = await (await call(`/api/agents/${agent.id}/threads`, { method: 'POST', body: JSON.stringify({}) })).json();
    const form = new FormData();
    form.append('text', 'Summarize this');
    form.append('files', new File(['col1,col2\n1,2'], 'data.csv', { type: 'text/csv' }));
    const res = await call(`/api/threads/${thread.id}/messages`, { method: 'POST', body: form });
    expect(res.status).toBe(202);
    const run = await res.json();
    await until(() => h.platform.store.getRun(run.id)!.status === 'succeeded');
    const { messages, thread: updated } = await (await call(`/api/threads/${thread.id}/messages`)).json();
    expect(updated.title).toBe('Summarize this');
    expect(messages[0].attachments[0]).toMatchObject({ name: 'data.csv', size: 13 });
    expect(run.prompt).toContain(messages[0].attachments[0].path);
    const file = await call(`/api/agents/${agent.id}/files/download?path=${encodeURIComponent(messages[0].attachments[0].path)}`);
    expect(await file.text()).toBe('col1,col2\n1,2');
    const detail = await (await call(`/api/runs/${run.id}`)).json();
    expect(detail.events.length).toBeGreaterThan(3);
  });

  it('keeps each upload downloadable across duplicate names, sanitization and same-second requests', async () => {
    const { call } = setup();
    const { store, runs } = h.platform;
    const agent = store.createAgent({ name: 'Files' });
    const thread = store.createThread(agent.id, 'Reports');
    const upload = async (names: string[], prefix: string) => {
      const form = new FormData();
      names.forEach((name, i) => form.append('files', new File([prefix + i], name)));
      const response = await call(`/api/threads/${thread.id}/messages`, { method: 'POST', body: form });
      expect(response.status).toBe(202);
      return (await response.json()).id;
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    let ids: string[];
    try {
      ids = [
        await upload(['report.pdf', 'report.pdf', 'report (2).pdf', 'a+b.pdf', 'a=b.pdf'], 'first'),
        await upload(['report.pdf'], 'second'),
      ];
    } finally {
      vi.useRealTimers();
    }
    for (const id of ids) await runs.waitFor(id, 5000);
    const attachments = store.messages(thread.id).filter(m => m.role === 'user').flatMap(m => m.attachments);
    const contents = await Promise.all(attachments.map(async (a) => {
      const response = await call(`/api/agents/${agent.id}/files/download?path=${encodeURIComponent(a.path)}`);
      expect(response.status).toBe(200);
      return response.text();
    }));
    expect(contents).toEqual(['first0', 'first1', 'first2', 'first3', 'first4', 'second0']);
    expect(new Set(attachments.map(a => a.path)).size).toBe(6);
  });

  it('keeps file access inside the agent home', async () => {
    const { call } = setup();
    const agent = await (await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'Files' }) })).json();
    const res = await call(`/api/agents/${agent.id}/files?path=${encodeURIComponent('/etc')}`);
    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain('inside /home/agent');
    const traversal = await call(`/api/agents/${agent.id}/files/download?path=${encodeURIComponent('../../etc/passwd')}`);
    expect((await traversal.json()).error).toContain('inside /home/agent');
  });

  it('validates and runs schedules', async () => {
    const { call } = setup();
    const agent = await (await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'Routine' }) })).json();
    const bad = await call('/api/schedules', { method: 'POST', body: JSON.stringify({ agentId: agent.id, name: 'x', cron: 'nope', prompt: 'x' }) });
    expect(bad.status).toBe(400);
    const schedule = await (
      await call('/api/schedules', { method: 'POST', body: JSON.stringify({ agentId: agent.id, name: 'Daily', cron: '0 9 * * *', prompt: 'Plan my day' }) })
    ).json();
    expect(schedule.nextRunAt).toBeGreaterThan(Date.now());
    await call(`/api/schedules/${schedule.id}/run`, { method: 'POST' });
    const runs = await until(() => {
      const list = h.platform.store.runs({ agentId: agent.id });
      return list[0]?.status === 'succeeded' ? list : null;
    });
    expect(runs[0].trigger).toBe('schedule');
  });

  it('manages skills in the agent computer', async () => {
    const { call } = setup();
    const agent = await (await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'Skilled' }) })).json();
    const content = '---\nname: cold-email\ndescription: Write cold emails\n---\nBe brief.';
    expect((await call(`/api/agents/${agent.id}/skills/cold-email`, { method: 'PUT', body: JSON.stringify({ content }) })).status).toBe(200);
    const skills = await (await call(`/api/agents/${agent.id}/skills`)).json();
    expect(skills).toEqual([{ name: 'cold-email', description: 'Write cold emails', content, files: ['SKILL.md'], scripts: [] }]);
    expect((await call(`/api/agents/${agent.id}/skills/Bad Name`, { method: 'PUT', body: JSON.stringify({ content }) })).status).toBe(400);
  });

  it('reports overview stats', async () => {
    const { call } = setup();
    await call('/api/agents', { method: 'POST', body: JSON.stringify({ name: 'One' }) });
    const overview = await (await call('/api/overview')).json();
    expect(overview.agents).toHaveLength(1);
    expect(overview.stats).toMatchObject({ runs24h: 0 });
  });
});
