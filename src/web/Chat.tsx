import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Activity, ChevronDown, FileText, Maximize2, Mic, MicOff, Paperclip, Plus, Send, Square, Trash2, Users, Volume2, VolumeX, X } from 'lucide-react';
import { api, fmtBytes, fmtTime } from './api.ts';
import { useBusEvents } from './live.ts';
import { RunTrace } from './RunTrace.tsx';
import type { Agent, Message, Run, Thread } from '../shared/types.ts';
import { agentFilePath, agentFileUrl, agentViewUrl, inlineType, isAudioPath, isImagePath, isMarkdownPath, isPagePath, isVideoPath, mentionedDocs, resolveAgentRef, bareNameCandidates } from '../shared/files.ts';
import { openMarkdown } from './md-open.ts';

/** A page the agent made (a report, dashboard, animation), live in a sandbox that cannot reach OpenDeck. */
export function AgentPage({ agentId, file, title }: { agentId: string; file: string; title?: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(360);
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow) return;
      const h = Number((e.data as { agentdeckHeight?: unknown })?.agentdeckHeight);
      if (Number.isFinite(h) && h > 0) setHeight(Math.min(Math.max(h, 80), 2400));
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  const url = agentViewUrl(agentId, file);
  const name = title || file.split('/').pop() || 'Page';
  return (
    <span className="msg-page" role="figure" aria-label={name}>
      <span className="msg-page-bar">
        <span className="grow">{name}</span>
        <a className="icon-link" href={url} target="_blank" rel="noreferrer" title="Open full screen" aria-label={`Open ${name} full screen`}>
          <Maximize2 size={14} />
        </a>
      </span>
      <iframe
        ref={frame}
        src={url}
        title={name}
        loading="lazy"
        sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals"
        style={{ height }}
      />
    </span>
  );
}

/** An image, video, audio clip or page from the agent's computer, shown the way it plays best. */
export function AgentMedia({ agentId, file, alt }: { agentId: string; file: string; alt?: string }) {
  const url = agentFileUrl(agentId, file);
  if (isVideoPath(file)) return <video className="msg-video" src={url} controls playsInline preload="metadata" title={alt || file} />;
  if (isAudioPath(file)) return <audio className="msg-audio" src={url} controls preload="metadata" title={alt || file} />;
  if (isPagePath(file)) return <AgentPage agentId={agentId} file={file} title={alt} />;
  return (
    <a className="msg-image" href={url} target="_blank" rel="noreferrer" title={file}>
      <img src={url} alt={alt ?? ''} loading="lazy" />
    </a>
  );
}

/** Opens a Markdown file in the preview pane instead of following the link (Ctrl/Cmd-click still opens it raw). */
function previewClick(agentId: string, file: string) {
  return (e: React.MouseEvent) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    openMarkdown(agentId, file);
  };
}

/**
 * Markdown that shows images, videos, pages and links to files on the agent's computer (e.g. ~/workspace/outbox/chart.png).
 * `base` is the folder of the Markdown file being shown, so its relative links resolve next to it.
 */
export function AgentMarkdown({ agentId, base, children }: { agentId: string; base?: string; children: string }) {
  // The whole message, read when a bare file name is clicked (kept out of the memo so live updates don't remount media).
  const content = useRef(children);
  content.current = children;
  // Stable across renders: new component functions would remount every video and page on each live update.
  const components = useMemo<Components>(() => ({
    img: ({ src, alt }) => {
      const file = typeof src === 'string' ? resolveAgentRef(src, base) : null;
      if (file) return <AgentMedia agentId={agentId} file={file} alt={alt ?? undefined} />;
      if (typeof src !== 'string' || !src) return null;
      if (/\.(mp4|webm|mov)(\?|#|$)/i.test(src)) return <video className="msg-video" src={src} controls playsInline preload="metadata" />;
      return (
        <a className="msg-image" href={src} target="_blank" rel="noreferrer" title={src}>
          <img src={src} alt={alt ?? ''} loading="lazy" />
        </a>
      );
    },
    a: ({ href, children: label }) => {
      if (href?.startsWith('#')) return <a href={href}>{label}</a>;
      const file = href ? resolveAgentRef(href, base) : null;
      const url = file ? (isPagePath(file) ? agentViewUrl(agentId, file) : agentFileUrl(agentId, file, !!inlineType(file))) : href;
      return (
        <a href={url} target="_blank" rel="noreferrer" onClick={file && isMarkdownPath(file) ? previewClick(agentId, file) : undefined} title={file && isMarkdownPath(file) ? `Preview ${file}` : undefined}>
          {label}
        </a>
      );
    },
    code: ({ className, children: code, node }) => {
      // An inline `~/workspace/outbox/report.md` becomes a button that opens the file.
      const text = typeof code === 'string' ? code.trim() : null;
      const inline = !className && node?.position?.start.line === node?.position?.end.line;
      const file = inline && text && isMarkdownPath(text) && !/\s/.test(text) ? resolveAgentRef(text, base) : null;
      if (!file || !text) return <code className={className}>{code}</code>;
      // A bare name (no folder) in a chat message: look next to the other files the message mentions.
      const bare = !base && !text.includes('/');
      const open = () => {
        const tries = bare ? bareNameCandidates(text, content.current) : [];
        openMarkdown(agentId, tries[0] ?? file, tries.slice(1));
      };
      return (
        <button type="button" className="md-ref" onClick={open} title={bare ? `Preview ${text}` : `Preview ${file}`}>
          <FileText size={12} aria-hidden />
          <code>{code}</code>
        </button>
      );
    },
  }), [agentId, base]);
  return (
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={(url) => (resolveAgentRef(url, base) ? url : defaultUrlTransform(url))}>
      {children}
    </ReactMarkdown>
  );
}

/** Buttons that open the Markdown files a message mentions. */
export function DocChips({ agentId, content }: { agentId: string; content: string }) {
  const docs = mentionedDocs(content);
  if (!docs.length) return null;
  return (
    <div className="doc-chips">
      {docs.map((f) => (
        <button key={f} type="button" className="chip doc-chip" onClick={() => openMarkdown(agentId, f)} title={`Preview ${f}`}>
          <FileText size={12} aria-hidden /> {f.split('/').pop()} <span className="muted">Preview</span>
        </button>
      ))}
    </div>
  );
}

/** Previews for images and videos the agent mentions by path without embedding them, e.g. "Saved to `~/workspace/outbox/a.png`". */
export function mentionedMedia(content: string): string[] {
  const embedded = new Set<string>();
  for (const m of content.matchAll(/!\[[^\]]*\]\(\s*<?([^)\s>]+)/g)) {
    const f = agentFilePath(m[1]);
    if (f) embedded.add(f);
  }
  const found: string[] = [];
  for (const m of content.matchAll(/(?:^|[\s`'"(])((?:~|\/home\/agent|workspace|outbox|inbox)\/[^\s`'")\]]+\.(?:png|jpe?g|gif|webp|avif|bmp|svg|mp4|webm|mov))/gi)) {
    const f = agentFilePath(m[1]);
    if (f && !embedded.has(f) && !found.includes(f)) found.push(f);
  }
  return found;
}

type SpeechRecognitionLike = {
  continuous: boolean;
  interimResults: boolean;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
};

function useDictation(onText: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const ref = useRef<SpeechRecognitionLike | null>(null);
  const Ctor = (window as unknown as { SpeechRecognition?: new () => SpeechRecognitionLike; webkitSpeechRecognition?: new () => SpeechRecognitionLike })
    .SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: new () => SpeechRecognitionLike }).webkitSpeechRecognition;
  const toggle = () => {
    if (!Ctor) return;
    if (listening) {
      ref.current?.stop();
      return;
    }
    const rec = new Ctor();
    rec.continuous = true;
    rec.interimResults = false;
    rec.onresult = (e) => {
      const last = e.results[e.results.length - 1];
      if (last.isFinal) onText(last[0].transcript);
    };
    rec.onend = () => setListening(false);
    ref.current = rec;
    rec.start();
    setListening(true);
  };
  return { supported: !!Ctor, listening, toggle };
}

function MessageView({ message, agent, onTrace, onDownload }: { message: Message; agent: Agent; onTrace: (runId: string) => void; onDownload: (path: string) => void }) {
  const mine = message.role === 'user';
  return (
    <div className={`msg msg-${message.role}`}>
      <div className="msg-meta">
        <span>{mine ? 'You' : message.role === 'assistant' || message.role === 'error' ? agent.name : message.author}</span>
        {message.role === 'agent' && <span className="pill">agent message</span>}
        {message.role === 'system' && <span className="pill">{message.author}</span>}
        <span className="muted">{fmtTime(message.createdAt)}</span>
        {message.runId && (
          <button className="link small" onClick={() => onTrace(message.runId!)}>
            trace
          </button>
        )}
      </div>
      <div className="msg-body">
        {message.role === 'assistant' || message.role === 'error' ? (
          <>
            <AgentMarkdown agentId={agent.id}>{message.content}</AgentMarkdown>
            {mentionedMedia(message.content).map((f) => (
              <AgentMedia key={f} agentId={agent.id} file={f} alt={f.split('/').pop()} />
            ))}
            <DocChips agentId={agent.id} content={message.content} />
          </>
        ) : (
          <p className="pre">{message.content}</p>
        )}
        {message.attachments.length > 0 && (
          <div className="attachments">
            {message.attachments.filter((a) => isImagePath(a.name) || isVideoPath(a.name) || isAudioPath(a.name)).map((a) => (
              <AgentMedia key={`media-${a.path}`} agentId={agent.id} file={a.path} alt={a.name} />
            ))}
            {message.attachments.map((a) => (
              <button key={a.path} className="chip" onClick={() => onDownload(a.path)} title={a.path}>
                <Paperclip size={12} /> {a.name} <span className="muted">{fmtBytes(a.size)}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

export function Chat({ agent, threadId, onThread }: { agent: Agent; threadId?: string; onThread: (id: string) => void }) {
  const [threads, setThreads] = useState<Thread[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  // Phones show the chat list as a sheet over the conversation.
  const [showThreads, setShowThreads] = useState(false);
  useEffect(() => setShowThreads(false), [threadId]);
  const [runs, setRuns] = useState<Run[]>([]);
  const [draft, setDraft] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [sending, setSending] = useState(false);
  const submitting = useRef(false);
  const selectedThread = useRef(threadId);
  const [error, setError] = useState<string>();
  const [traceRun, setTraceRun] = useState<string>();
  const [speak, setSpeak] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const dictation = useDictation((t) => setDraft((d) => (d ? `${d} ${t}` : t)));

  const loadThreads = useCallback(async (signal?: AbortSignal) => {
    const list = await api<Thread[]>(`/agents/${agent.id}/threads`, 'GET', undefined, signal);
    if (!signal?.aborted) setThreads(list);
    return list;
  }, [agent.id]);

  useEffect(() => {
    const controller = new AbortController();
    void loadThreads(controller.signal).then((list) => {
      if (!controller.signal.aborted && !threadId && !submitting.current && list[0]) onThread(list[0].id);
    }).catch((e) => {
      if (!controller.signal.aborted) setError(e.message);
    });
    return () => controller.abort();
  }, [loadThreads, threadId, onThread]);

  // Clear the previous conversation and its controls before painting the new selection.
  useLayoutEffect(() => {
    selectedThread.current = threadId;
    setMessages([]);
    setRuns([]);
    setTraceRun(undefined);
    setError(undefined);
    if (!threadId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ messages: Message[]; runs: Run[] }>(`/threads/${threadId}/messages`, 'GET', undefined, signal)
      .then((d) => {
        if (signal.aborted) return;
        setMessages(d.messages);
        setRuns(d.runs);
      })
      .catch((e) => {
        if (!signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [threadId]);

  useBusEvents(
    (e) => {
      if (e.type === 'message' && e.message.threadId === threadId) {
        setMessages((list) => (list.some((m) => m.id === e.message.id) ? list : [...list, e.message]));
        if (speak && e.message.role === 'assistant' && 'speechSynthesis' in window)
          window.speechSynthesis.speak(new SpeechSynthesisUtterance(e.message.content.replace(/[#*_`>|-]/g, ' ').slice(0, 1500)));
      }
      if (e.type === 'run' && e.run.threadId === threadId)
        setRuns((list) => (list.some((r) => r.id === e.run.id) ? list.map((r) => (r.id === e.run.id ? e.run : r)) : [e.run, ...list]));
      if (e.type === 'thread' && e.thread.agentId === agent.id) void loadThreads();
    },
    [threadId, agent.id, speak, loadThreads],
  );

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight });
  }, [messages.length]);

  const activeRun = runs.find((r) => r.status === 'running') ?? runs.find((r) => r.status === 'queued');

  const newThread = async () => {
    const t = await api<Thread>(`/agents/${agent.id}/threads`, 'POST', {});
    await loadThreads();
    onThread(t.id);
  };

  const send = async () => {
    if (submitting.current || (!draft.trim() && !files.length)) return;
    submitting.current = true;
    let id = threadId;
    setSending(true);
    setError(undefined);
    try {
      if (!id) {
        const t = await api<Thread>(`/agents/${agent.id}/threads`, 'POST', {});
        id = t.id;
        if (!selectedThread.current) onThread(id);
      }
      const form = new FormData();
      form.append('text', draft);
      for (const f of files) form.append('files', f);
      const sent = await api<Run | { teamId: string }>(`/threads/${id}/messages`, 'POST', form);
      setDraft((current) => current === draft ? '' : current);
      setFiles((current) => current.filter(file => !files.includes(file)));
      if ('id' in sent && selectedThread.current === id) setTraceRun(sent.id);
      void loadThreads();
    } catch (e) {
      if (selectedThread.current === id || selectedThread.current === threadId)
        setError(e instanceof Error ? e.message : String(e));
    } finally {
      submitting.current = false;
      setSending(false);
    }
  };

  const thread = threads.find((t) => t.id === threadId);
  const teamChat = thread?.kind === 'team' && thread.peer ? { id: thread.peer, name: thread.title.replace(/^Team: /, '') } : null;

  const download = (path: string) => window.open(`/api/agents/${agent.id}/files/download?path=${encodeURIComponent(path)}`, '_blank');

  return (
    <div className={`chat-layout ${showThreads ? 'threads-open' : ''}`}>
      {showThreads && <div className="sheet-backdrop" onClick={() => setShowThreads(false)} />}
      <div className="threads">
        <button className="primary small full" onClick={() => void newThread()}>
          <Plus size={14} /> New chat
        </button>
        <ul>
          {threads.map((t) => (
            <li key={t.id} className={t.id === threadId ? 'active' : ''}>
              <button onClick={() => onThread(t.id)}>
                <span className="clip">{t.title}</span>
                <small className="muted">
                  {t.kind === 'agent' ? 'from agent' : t.kind === 'schedule' ? 'scheduled' : t.kind === 'channel' ? 'channel' : t.kind === 'team' ? 'team chat' : 'chat'} · {fmtTime(t.updatedAt)}
                </small>
              </button>
              <button
                className="icon ghost"
                aria-label={`Delete chat ${t.title}`}
                onClick={async () => {
                  if (!confirm(`Delete the chat "${t.title}"? Its history is removed from OpenDeck.`)) return;
                  await api(`/threads/${t.id}`, 'DELETE');
                  const list = await loadThreads();
                  if (t.id === threadId) onThread(list[0]?.id ?? '');
                }}
              >
                <Trash2 size={12} />
              </button>
            </li>
          ))}
        </ul>
      </div>
      <div className="conversation">
        <div className="chat-switch">
          <button className="small" aria-expanded={showThreads} onClick={() => setShowThreads(!showThreads)}>
            <span className="clip">{thread?.title ?? 'Chats'}</span>
            <ChevronDown size={14} />
          </button>
          <span className="muted small">{threads.length} chat{threads.length === 1 ? '' : 's'}</span>
          <span className="grow" />
          <button className="small" onClick={() => void newThread()}>
            <Plus size={14} /> New
          </button>
        </div>
        {teamChat && (
          <div className="team-note small">
            <Users size={14} />
            <span className="grow long-copy">
              {agent.name}'s part of the {teamChat.name} team chat. What you write here goes to the team chat, addressed to {agent.name}.
            </span>
            <span className="grow short-copy">Goes to the {teamChat.name} chat.</span>
            <a href={`#/teams/${teamChat.id}`}>Open team chat</a>
          </div>
        )}
        <div className="messages" ref={scroller}>
          {!messages.length && (
            <div className="empty">
              <p>
                Ask {agent.name} to do something. It works on its own computer, and you can watch it in the Desktop tab.
              </p>
            </div>
          )}
          {messages.map((m) => (
            <MessageView key={m.id} message={m} agent={agent} onTrace={setTraceRun} onDownload={download} />
          ))}
          {activeRun && (
            <div className="working">
              <span className="spinner" /> {activeRun.status === 'queued' ? 'Waiting for the previous turn…' : `${agent.name} is working…`}
              <button className="link small" onClick={() => setTraceRun(activeRun.id)}>
                <Activity size={12} /> live trace
              </button>
            </div>
          )}
        </div>
        {error && <p className="error">{error}</p>}
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            setFiles((f) => [...f, ...Array.from(e.dataTransfer.files)]);
          }}
        >
          {files.length > 0 && (
            <div className="attachments">
              {files.map((f, i) => (
                <span key={`${f.name}-${i}`} className="chip">
                  <Paperclip size={12} /> {f.name} <span className="muted">{fmtBytes(f.size)}</span>
                  <button type="button" className="icon ghost" aria-label={`Remove ${f.name}`} onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                    <X size={12} />
                  </button>
                </span>
              ))}
            </div>
          )}
          <textarea
            aria-label={`Message ${agent.name}`}
            placeholder={teamChat ? `Message ${agent.name} in the ${teamChat.name} team chat…` : `Message ${agent.name}… (drop files here)`}
            value={draft}
            rows={3}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
          />
          <div className="composer-bar">
            <input ref={fileInput} type="file" multiple hidden onChange={(e) => setFiles((f) => [...f, ...Array.from(e.target.files ?? [])])} />
            <button type="button" className="icon" aria-label="Attach files" title="Attach files" onClick={() => fileInput.current?.click()}>
              <Paperclip size={16} />
            </button>
            {dictation.supported && (
              <button
                type="button"
                className={`icon ${dictation.listening ? 'recording' : ''}`}
                aria-label={dictation.listening ? 'Stop dictation' : 'Dictate'}
                title="Dictate with your voice"
                onClick={dictation.toggle}
              >
                {dictation.listening ? <MicOff size={16} /> : <Mic size={16} />}
              </button>
            )}
            <button type="button" className={`icon ${speak ? 'on' : ''}`} aria-label="Read replies aloud" title="Read replies aloud" onClick={() => setSpeak(!speak)}>
              {speak ? <Volume2 size={16} /> : <VolumeX size={16} />}
            </button>
            <span className="grow" />
            {activeRun?.status === 'running' && (
              <button type="button" className="danger" onClick={() => void api(`/runs/${activeRun.id}/cancel`, 'POST')}>
                <Square size={14} /> Stop
              </button>
            )}
            <button type="submit" className="primary" disabled={sending || (!draft.trim() && !files.length)}>
              <Send size={14} /> {sending ? 'Sending…' : 'Send'}
            </button>
          </div>
        </form>
      </div>
      {traceRun && (
        <aside className="trace-panel">
          <div className="trace-panel-head">
            <strong>Run trace</strong>
            <button className="icon" aria-label="Close trace" onClick={() => setTraceRun(undefined)}>
              <X size={16} />
            </button>
          </div>
          <RunTrace runId={traceRun} />
        </aside>
      )}
    </div>
  );
}
