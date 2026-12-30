import { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, Download, ExternalLink, Eye, File as FileIcon, Folder, Play, Plus, RefreshCw, Share2, Trash2, Upload } from 'lucide-react';
import { SKILL_TEMPLATE, SkillMeta } from './SkillsPage.tsx';
import { SkillImportDialog } from './SkillImport.tsx';
import { api, fmtBytes, fmtTime } from './api.ts';
import { go } from './App.tsx';
import type { Agent, FileEntry, Schedule, Skill } from '../shared/types.ts';
import { McpConnectors } from './McpConnectors.tsx';
import { openMarkdown } from './md-open.ts';
import { isMarkdownPath } from '../shared/files.ts';

function useAsync<T>(load: () => Promise<T>, deps: unknown[]) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const reload = useCallback(() => {
    setLoading(true);
    setError(undefined);
    load()
      .then(setData)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
      .finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(reload, [reload]);
  return { data, error, loading, reload, setData };
}

// ---------------- Files ----------------
export function Files({ agent }: { agent: Agent }) {
  const [dir, setDir] = useState('/home/agent/workspace');
  const { data, error, loading, reload } = useAsync(() => api<{ path: string; entries: FileEntry[] }>(`/agents/${agent.id}/files?path=${encodeURIComponent(dir)}`), [agent.id, dir]);
  const upload = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<string>();
  const parent = dir === '/home/agent' ? null : dir.split('/').slice(0, -1).join('/') || '/home/agent';

  const send = async (files: FileList | null) => {
    if (!files?.length) return;
    const form = new FormData();
    form.append('path', dir);
    for (const f of Array.from(files)) form.append('files', f);
    setStatus('Uploading…');
    try {
      await api(`/agents/${agent.id}/files/upload`, 'POST', form);
      setStatus(undefined);
      reload();
    } catch (e) {
      setStatus(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="page-section">
      <div className="toolbar">
        <button className="small" disabled={!parent} onClick={() => parent && setDir(parent)}>
          <ArrowUp size={12} /> Up
        </button>
        <code className="path">{dir}</code>
        <span className="grow" />
        {['/home/agent/workspace', '/home/agent/workspace/inbox', '/home/agent/workspace/outbox', '/home/agent'].map((p) => (
          <button key={p} className="small" onClick={() => setDir(p)}>
            {p.split('/').pop()}
          </button>
        ))}
        <button className="small" onClick={reload}>
          <RefreshCw size={12} />
        </button>
        <input ref={upload} type="file" multiple hidden onChange={(e) => void send(e.target.files)} />
        <button className="small primary" onClick={() => upload.current?.click()}>
          <Upload size={12} /> Upload here
        </button>
      </div>
      {status && <p className="muted">{status}</p>}
      {error && (
        <p className="error">
          {error} {error.includes('running') || error.includes('No such container') ? '— start the computer first.' : ''}
        </p>
      )}
      {loading && !data && <p className="muted">Loading…</p>}
      {data && (
        <table className="table files">
          <thead>
            <tr>
              <th>Name</th>
              <th>Size</th>
              <th>Modified</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.entries.map((e) => (
              <tr key={e.path}>
                <td>
                  {e.type === 'dir' ? (
                    <button className="link" onClick={() => setDir(e.path)}>
                      <Folder size={14} /> {e.name}
                    </button>
                  ) : isMarkdownPath(e.name) ? (
                    <button className="link" onClick={() => openMarkdown(agent.id, e.path)} title={`Preview ${e.name}`}>
                      <FileIcon size={14} /> {e.name}
                    </button>
                  ) : (
                    <span>
                      <FileIcon size={14} /> {e.name}
                    </span>
                  )}
                </td>
                <td>{e.type === 'dir' ? '' : fmtBytes(e.size)}</td>
                <td>{fmtTime(e.modifiedAt)}</td>
                <td className="actions">
                  {e.type === 'file' && isMarkdownPath(e.name) && (
                    <button className="small" onClick={() => openMarkdown(agent.id, e.path)} aria-label={`Preview ${e.name}`} title="Preview">
                      <Eye size={12} />
                    </button>
                  )}
                  {e.type === 'file' && (
                    <a className="button small" href={`/api/agents/${agent.id}/files/download?path=${encodeURIComponent(e.path)}`}>
                      <Download size={12} />
                    </a>
                  )}
                  <button
                    className="small ghost"
                    aria-label={`Delete ${e.name}`}
                    onClick={async () => {
                      if (!confirm(`Delete ${e.path} from ${agent.name}'s computer? This cannot be undone.`)) return;
                      await api(`/agents/${agent.id}/files?path=${encodeURIComponent(e.path)}`, 'DELETE');
                      reload();
                    }}
                  >
                    <Trash2 size={12} />
                  </button>
                </td>
              </tr>
            ))}
            {!data.entries.length && (
              <tr>
                <td colSpan={4} className="muted">
                  Empty folder.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

// ---------------- Terminal ----------------
interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
}
export function Terminal({ agent }: { agent: Agent }) {
  const [command, setCommand] = useState('');
  const [history, setHistory] = useState<Array<{ command: string; result?: ExecResult; error?: string }>>([]);
  const [busy, setBusy] = useState(false);
  const [asRoot, setAsRoot] = useState(false);
  const out = useRef<HTMLDivElement>(null);
  useEffect(() => {
    out.current?.scrollTo({ top: out.current.scrollHeight });
  }, [history]);
  const run = async () => {
    if (!command.trim()) return;
    const cmd = command;
    setCommand('');
    setBusy(true);
    setHistory((h) => [...h, { command: cmd }]);
    try {
      const result = await api<ExecResult>(`/agents/${agent.id}/exec`, 'POST', { command: cmd, asRoot });
      setHistory((h) => h.map((x, i) => (i === h.length - 1 ? { ...x, result } : x)));
    } catch (e) {
      setHistory((h) => h.map((x, i) => (i === h.length - 1 ? { ...x, error: e instanceof Error ? e.message : String(e) } : x)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="page-section terminal">
      <p className="muted small">Runs commands on {agent.name}'s computer (bash, 5 minute limit). Use it to inspect or install tools.</p>
      <div className="term-out" ref={out}>
        {history.map((h, i) => (
          <div key={i}>
            <div className="term-cmd">$ {h.command}</div>
            {h.result && (
              <>
                {h.result.stdout && <pre>{h.result.stdout}</pre>}
                {h.result.stderr && <pre className="term-err">{h.result.stderr}</pre>}
                <div className="muted small">
                  exit {h.result.code} · {h.result.durationMs} ms
                </div>
              </>
            )}
            {h.error && <pre className="term-err">{h.error}</pre>}
            {!h.result && !h.error && <div className="muted small">running…</div>}
          </div>
        ))}
      </div>
      <form
        className="term-in"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        <span>$</span>
        <input aria-label="Command" value={command} onChange={(e) => setCommand(e.target.value)} placeholder="e.g. sudo apt-get install -y htop" disabled={busy} />
        <label className="inline small">
          <input type="checkbox" checked={asRoot} onChange={(e) => setAsRoot(e.target.checked)} /> root
        </label>
        <button className="primary small" disabled={busy || !command.trim()}>
          Run
        </button>
      </form>
    </div>
  );
}

// ---------------- Connectors & MCP ----------------
interface Account {
  id: string;
  toolkit: string;
  alias: string | null;
  status: string;
  createdAt: string | null;
}
const TOOLKITS = ['gmail', 'googlecalendar', 'googledrive', 'instagram', 'youtube', 'higgsfield_mcp', 'higgsfield', 'slack', 'whatsapp', 'linkedin', 'twitter', 'notion', 'hubspot', 'stripe'];

export function Connectors({ agent }: { agent: Agent }) {
  const accounts = useAsync(() => api<{ enabled: boolean; mode?: 'connect' | 'project' | null; accounts: Account[] }>(`/agents/${agent.id}/connections`), [agent.id]);
  const [toolkit, setToolkit] = useState('gmail');
  const [alias, setAlias] = useState('');
  const [message, setMessage] = useState<string>();

  const connect = async () => {
    setMessage(undefined);
    const tab = window.open('about:blank', '_blank');
    try {
      const { redirectUrl } = await api<{ redirectUrl: string }>(`/agents/${agent.id}/connections`, 'POST', { toolkit, alias: alias || undefined });
      if (tab) tab.location.href = redirectUrl;
      else window.location.assign(redirectUrl);
      setMessage('Finish signing in on the new tab, then press Refresh.');
    } catch (e) {
      tab?.close();
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="page-section">
      <section className="panel">
        <h3>Connected accounts (Composio)</h3>
        <p className="muted small">
          {accounts.data?.mode === 'connect'
            ? 'Your Composio Connect key is in use, so these accounts are shared by all your agents. Connect several of the same kind (e.g. two Gmail accounts) by giving each a name; agents pick one by its name. Agents can also send you a sign-in link themselves.'
            : 'Each agent has its own accounts. Connect several of the same kind (e.g. two Gmail accounts) by giving each a name.'}
        </p>
        {accounts.data && !accounts.data.enabled && (
          <p className="callout small">
            Add your Composio API key under <a href="#/settings">Account</a> to connect apps like Gmail, Calendar and Slack.
          </p>
        )}
        {!accounts.data && !accounts.error && <p className="muted small">Loading accounts from Composio…</p>}
        {accounts.error && <p className="error">{accounts.error}</p>}
        {accounts.data?.enabled && (
          <>
            <div className="toolbar">
              <select aria-label="App" value={toolkit} onChange={(e) => setToolkit(e.target.value)}>
                {TOOLKITS.map((t) => (
                  <option key={t}>{t}</option>
                ))}
              </select>
              <input aria-label="Account name" placeholder="name, e.g. work-gmail" value={alias} onChange={(e) => setAlias(e.target.value)} />
              <button className="primary small" onClick={() => void connect()}>
                <ExternalLink size={12} /> Connect
              </button>
              <button className="small" onClick={accounts.reload}>
                <RefreshCw size={12} /> Refresh
              </button>
            </div>
            {message && <p className="muted">{message}</p>}
            <table className="table">
              <thead>
                <tr>
                  <th>App</th>
                  <th>Name</th>
                  <th>Status</th>
                  <th>Added</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {accounts.data.accounts.map((a) => (
                  <tr key={a.id}>
                    <td>{a.toolkit}</td>
                    <td>{a.alias ?? '—'}</td>
                    <td>{a.status}</td>
                    <td>{a.createdAt ? new Date(a.createdAt).toLocaleDateString() : '—'}</td>
                    <td>
                      <button
                        className="small ghost"
                        onClick={async () => {
                          if (!confirm(`Disconnect ${a.toolkit} (${a.alias ?? a.id}) from ${agent.name}?`)) return;
                          await api(`/agents/${agent.id}/connections/${encodeURIComponent(a.id)}`, 'DELETE');
                          accounts.reload();
                        }}
                      >
                        Disconnect
                      </button>
                    </td>
                  </tr>
                ))}
                {!accounts.data.accounts.length && (
                  <tr>
                    <td colSpan={5} className="muted">
                      No accounts yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </>
        )}
      </section>

      <section className="panel">
        <h3>Built-in tools</h3>
        <label className="inline">
          <input type="checkbox" checked={agent.browserEnabled} onChange={(e) => void api(`/agents/${agent.id}`, 'PATCH', { browserEnabled: e.target.checked })} /> Browser
          control (Playwright, visible on the desktop)
        </label>
        <label className="inline">
          <input type="checkbox" checked={agent.composioEnabled} onChange={(e) => void api(`/agents/${agent.id}`, 'PATCH', { composioEnabled: e.target.checked })} />{' '}
          Composio accounts
        </label>
        <label className="inline">
          <input type="checkbox" checked={agent.storyboardEnabled} onChange={(e) => void api(`/agents/${agent.id}`, 'PATCH', { storyboardEnabled: e.target.checked })} />{' '}
          Storyboard (video projects on a timeline, with tools to edit and render them)
        </label>
        <p className="muted small">Always on: OpenDeck tools (message agents, notify you, schedules), plus Codex's shell, files, web search and image generation. The agent can also add its own MCP servers on its computer with <code>claude mcp add</code>.</p>
      </section>

      <McpConnectors agent={agent} />
    </div>
  );
}

// ---------------- Skills ----------------
export function Skills({ agent }: { agent: Agent }) {
  const { data, error, loading, reload } = useAsync(() => api<Skill[]>(`/agents/${agent.id}/skills`), [agent.id]);
  const shared = useAsync(() => api<Skill[]>('/skills'), []);
  const [editing, setEditing] = useState<{ name: string; content: string; isNew: boolean }>();
  const [message, setMessage] = useState<string>();
  const [importing, setImporting] = useState(false);
  const save = async () => {
    if (!editing) return;
    try {
      await api(`/agents/${agent.id}/skills/${editing.name}`, 'PUT', { content: editing.content });
      setEditing(undefined);
      setMessage('Skill saved.');
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="page-section">
      <p className="muted small">
        Skills are folders of instructions, reference files and scripts that Codex loads when they are relevant (stored in ~/.agents/skills on the agent's computer). Agents can also write their own.
      </p>
      <div className="toolbar">
        <button className="primary small" onClick={() => setImporting(true)}>
          <Upload size={12} /> Add skills from files
        </button>
        <button
          className="small"
          onClick={() => {
            const name = prompt('Skill name (lowercase, dashes):')?.trim();
            if (name) setEditing({ name, content: SKILL_TEMPLATE(name), isNew: true });
          }}
        >
          <Plus size={12} /> New skill
        </button>
        <button className="small" onClick={reload}>
          <RefreshCw size={12} /> Refresh
        </button>
        {message && <span className="muted small">{message}</span>}
      </div>
      {importing && (
        <SkillImportDialog
          agentId={agent.id}
          onClose={() => setImporting(false)}
          onDone={(text) => {
            setMessage(text);
            reload();
            shared.reload();
          }}
        />
      )}
      {error && <p className="error">{error}</p>}
      {loading && !data && <p className="muted">Loading (starts the computer if needed)…</p>}
      {editing && (
        <div className="panel">
          <h3>{editing.name}</h3>
          <textarea className="code" rows={18} value={editing.content} onChange={(e) => setEditing({ ...editing, content: e.target.value })} />
          <div className="toolbar">
            <button className="primary small" onClick={() => void save()}>
              Save
            </button>
            <button className="small" onClick={() => setEditing(undefined)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      <ul className="list">
        {data?.map((s) => (
          <li key={s.name} className="panel row">
            <div className="grow">
              <strong>{s.name}</strong>
              <p className="muted small">{s.description || 'No description'}</p>
              <SkillMeta skill={s} />
            </div>
            <button className="small" onClick={() => setEditing({ name: s.name, content: s.content, isNew: false })}>
              Edit SKILL.md
            </button>
            <a className="button small" href={`/api/agents/${agent.id}/skills/${s.name}/download`} title="Download as a .zip">
              <Download size={12} />
            </a>
            <button
              className="small"
              title="Copy this skill to the shared skills, so every agent can use it"
              onClick={async () => {
                const exists = shared.data?.some((x) => x.name === s.name);
                if (exists && !confirm(`A shared skill called ${s.name} exists. Replace it with this agent's version?`)) return;
                try {
                  await api(`/agents/${agent.id}/skills/${s.name}/share`, 'POST');
                  setMessage(`${s.name} is now shared with all agents.`);
                  shared.reload();
                } catch (e) {
                  setMessage(e instanceof Error ? e.message : String(e));
                }
              }}
            >
              <Share2 size={12} /> Share with all agents
            </button>
            <button
              className="small ghost"
              onClick={async () => {
                if (!confirm(`Delete the skill ${s.name}?`)) return;
                await api(`/agents/${agent.id}/skills/${s.name}`, 'DELETE');
                reload();
              }}
            >
              <Trash2 size={12} />
            </button>
          </li>
        ))}
        {data && !data.length && <li className="muted">No skills of its own yet.</li>}
      </ul>
      <h3 className="subhead">Shared skills (all agents)</h3>
      <p className="muted small">
        Also available to this agent as <code>shared:&lt;name&gt;</code>. Edit them on the <a href="#/skills">Shared skills</a> page.
      </p>
      <ul className="list">
        {shared.data?.map((s) => (
          <li key={s.name} className="panel row">
            <div className="grow">
              <strong>shared:{s.name}</strong>
              <p className="muted small">{s.description || 'No description'}</p>
              <SkillMeta skill={s} />
            </div>
          </li>
        ))}
        {shared.data && !shared.data.length && <li className="muted">None yet.</li>}
      </ul>
    </div>
  );
}

// ---------------- Schedules ----------------
export function Schedules({ agent }: { agent: Agent }) {
  const { data, error, reload } = useAsync(() => api<Schedule[]>(`/schedules?agentId=${agent.id}`), [agent.id]);
  const [runError, setRunError] = useState<string>();
  const runNow = async (schedule: Schedule) => {
    setRunError(undefined);
    try {
      const result = await api<{ fired: boolean; threadId: string }>(`/schedules/${schedule.id}/run`, 'POST');
      if (!result.fired) throw new Error('Could not queue the scheduled task.');
      go(`/agent/${agent.id}/chat/${result.threadId}`);
    } catch (e) {
      setRunError(e instanceof Error ? e.message : String(e));
    }
  };
  const [form, setForm] = useState({ name: '', cron: '0 9 * * *', prompt: '', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone });
  const [message, setMessage] = useState<string>();
  const create = async () => {
    setMessage(undefined);
    try {
      await api('/schedules', 'POST', { ...form, agentId: agent.id });
      setForm({ ...form, name: '', prompt: '' });
      reload();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="page-section">
      <section className="panel">
        <h3>New recurring task</h3>
        <div className="grid2">
          <label>
            Name
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Morning briefing" />
          </label>
          <label>
            When (cron)
            <input value={form.cron} onChange={(e) => setForm({ ...form, cron: e.target.value })} placeholder="0 9 * * *" />
            <small className="muted">minute hour day month weekday · "0 9 * * 1-5" = 09:00 on weekdays</small>
          </label>
          <label>
            Timezone
            <input value={form.timezone} onChange={(e) => setForm({ ...form, timezone: e.target.value })} />
          </label>
        </div>
        <label>
          What to do
          <textarea rows={3} value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} placeholder="Check my inbox and send me a summary…" />
        </label>
        <div className="toolbar">
          <button className="primary small" disabled={!form.name.trim() || !form.prompt.trim()} onClick={() => void create()}>
            Add schedule
          </button>
          {message && <span className="error small">{message}</span>}
        </div>
      </section>
      {error && <p className="error">{error}</p>}
      {runError && <p className="error" role="alert">{runError}</p>}
      <table className="table schedules-table">
        <thead>
          <tr>
            <th>Name</th>
            <th>When</th>
            <th>Next</th>
            <th>Last</th>
            <th>By</th>
            <th>On</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {data?.map((s) => (
            <tr key={s.id}>
              <td title={s.prompt}>{s.name}</td>
              <td>
                <code>{s.cron}</code> <span className="muted small">{s.timezone}</span>
              </td>
              <td>{fmtTime(s.nextRunAt)}</td>
              <td>{fmtTime(s.lastRunAt)}</td>
              <td>{s.createdBy}</td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`Enable ${s.name}`}
                  checked={s.enabled}
                  onChange={async (e) => {
                    await api(`/schedules/${s.id}`, 'PATCH', { enabled: e.target.checked });
                    reload();
                  }}
                />
              </td>
              <td className="actions">
                <button className="small" disabled={!s.enabled} title={s.enabled ? 'Run now' : 'Enable this schedule to run it'} onClick={() => void runNow(s)}>
                  <Play size={12} />
                </button>
                <button
                  className="small ghost"
                  aria-label={`Delete ${s.name}`}
                  onClick={async () => {
                    if (!confirm(`Delete the schedule ${s.name}?`)) return;
                    await api(`/schedules/${s.id}`, 'DELETE');
                    reload();
                  }}
                >
                  <Trash2 size={12} />
                </button>
              </td>
            </tr>
          ))}
          {data && !data.length && (
            <tr>
              <td colSpan={7} className="muted">
                No schedules. Agents can also create their own with schedule_task.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

// ---------------- Setup ----------------
export function Setup({ agent }: { agent: Agent }) {
  const [form, setForm] = useState({ name: agent.name, role: agent.role, persona: agent.persona, model: agent.model, color: agent.color });
  const [message, setMessage] = useState<string>();
  const [logs, setLogs] = useState<string>();
  const save = async () => {
    try {
      await api(`/agents/${agent.id}`, 'PATCH', form);
      setMessage('Saved. Applies from the next message.');
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <div className="page-section">
      <section className="panel">
        <h3>Identity and instructions</h3>
        <div className="grid2">
          <label>
            Name
            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label>
            Model
            <input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} placeholder="Codex default (or a model on your ChatGPT plan)" />
          </label>
          <label>
            Color
            <input type="color" value={form.color} onChange={(e) => setForm({ ...form, color: e.target.value })} />
          </label>
        </div>
        <label>
          Role
          <input value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })} />
        </label>
        <label>
          Instructions (written to ~/.codex/AGENTS.md, the agent's standing instructions)
          <textarea rows={12} value={form.persona} onChange={(e) => setForm({ ...form, persona: e.target.value })} />
        </label>
        <div className="toolbar">
          <button className="primary small" onClick={() => void save()}>
            Save
          </button>
          {message && <span className="muted small">{message}</span>}
        </div>
      </section>
      <section className="panel">
        <h3>Computer</h3>
        <p className="muted small">
          Recreate rebuilds the computer from the latest image. Files, logins and memory in the home folder are kept.
        </p>
        <div className="toolbar">
          <button className="small" onClick={() => void api(`/agents/${agent.id}/recreate`, 'POST').then(() => setMessage('Computer recreated.'), (e) => setMessage(e.message))}>
            Recreate computer
          </button>
          <button className="small" onClick={() => void api<string>(`/agents/${agent.id}/container-logs?tail=400`).then(setLogs, (e) => setLogs(e.message))}>
            Show container logs
          </button>
        </div>
        {logs !== undefined && <pre className="logbox">{logs || '(empty)'}</pre>}
      </section>
      <section className="panel danger-zone">
        <h3>Delete agent</h3>
        <p className="muted small">Removes the agent, its chats and its computer. Choose whether to also erase its files.</p>
        <div className="toolbar">
          <button
            className="danger small"
            onClick={async () => {
              if (!confirm(`Delete ${agent.name}? Its computer is removed but its files are kept on a Docker volume.`)) return;
              await api(`/agents/${agent.id}`, 'DELETE');
              go('/');
            }}
          >
            Delete, keep files
          </button>
          <button
            className="danger small"
            onClick={async () => {
              if (!confirm(`Delete ${agent.name} AND permanently erase all its files, logins and memory? This cannot be undone.`)) return;
              await api(`/agents/${agent.id}?purge=1`, 'DELETE');
              go('/');
            }}
          >
            Delete and erase files
          </button>
        </div>
      </section>
    </div>
  );
}
