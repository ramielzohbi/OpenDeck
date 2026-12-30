// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Chat } from '../src/web/Chat.tsx';
import type { Agent } from '../src/shared/types.ts';

const agent = { id: 'reviewer', name: 'Reviewer' } as Agent;
const onThread = vi.fn();
let root: Root;
const render = (threadId?: string) => act(async () => {
  root.render(createElement(Chat, { agent, threadId, onThread }));
});

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, reply: (data: unknown, status = 200) => resolve(Response.json(data, { status })) };
}

const threads = [{ id: 'a', title: 'Private' }, { id: 'b', title: 'Team: Design', kind: 'team', peer: 'design' }];
const history = (content: string, running = false) => ({
  messages: [{ id: content, role: 'user', content, attachments: [] }],
  runs: running ? [{ id: content, status: 'running' }] : [],
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLElement.prototype.scrollTo = vi.fn();
  root = createRoot(document.body.appendChild(document.createElement('div')));
  onThread.mockReset();
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

async function typeAndSendTwice() {
  const box = document.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, 'Review this');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const enter = () => box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  await act(async () => { enter(); enter(); });
}

describe('Chat', () => {
  it('submits once while a request is pending and unlocks after an error', async () => {
    const pending = deferredResponse();
    const post = vi.fn(() => Promise.resolve(Response.json({ teamId: 'design' }))).mockReturnValueOnce(pending.promise);
    vi.stubGlobal('fetch', (url: string, init: RequestInit) =>
      init.method === 'POST' ? post() : Promise.resolve(Response.json(url.endsWith('/threads') ? threads : history('A'))));
    await render('a');
    await typeAndSendTwice();
    expect(post).toHaveBeenCalledTimes(1);
    await act(async () => pending.reply({ error: 'Try again' }, 503));
    expect(document.querySelector('.error')?.textContent).toBe('Try again');
    expect(document.querySelector('textarea')!.value).toBe('Review this');
    await act(async () => { document.querySelector<HTMLButtonElement>('[type=submit]')!.click(); });
    expect(post).toHaveBeenCalledTimes(2);
    expect(document.querySelector('textarea')!.value).toBe('');
  });

  it('locks before creating the first thread and handles creation errors', async () => {
    const pending = deferredResponse();
    const create = vi.fn(() => pending.promise);
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) =>
      init.method === 'POST' ? create() : Promise.resolve(Response.json([])));
    await render();
    await typeAndSendTwice();
    expect(create).toHaveBeenCalledTimes(1);
    await act(async () => pending.reply({ error: 'Could not create chat' }, 503));
    expect(document.querySelector('.error')?.textContent).toBe('Could not create chat');
    expect(document.querySelector<HTMLButtonElement>('[type=submit]')!.disabled).toBe(false);
  });

  it('ignores a late private history response after switching to a team chat', async () => {
    const a = deferredResponse();
    const b = deferredResponse();
    vi.stubGlobal('fetch', (url: string) => url.endsWith('/threads') ? Promise.resolve(Response.json(threads))
      : url.endsWith('/a/messages') ? a.promise : b.promise);
    await render('a');
    await render('b');
    await act(async () => b.reply(history('Team message')));
    await act(async () => a.reply(history('Private message', true)));
    expect(document.querySelector('.threads .active .clip')?.textContent).toBe('Team: Design');
    expect(document.querySelector('.msg-body')?.textContent).toBe('Team message');
    expect(document.querySelector('.composer .danger')).toBeNull();
  });

  it('clears the old Stop control immediately while the next chat is loading', async () => {
    const b = deferredResponse();
    vi.stubGlobal('fetch', (url: string) => url.endsWith('/b/messages') ? b.promise
      : Promise.resolve(Response.json(url.endsWith('/threads') ? threads : history('Private message', true))));
    await render('a');
    expect(document.querySelector('.composer .danger')).toBeTruthy();
    await render('b');
    expect(document.querySelector('.composer .danger')).toBeNull();
    expect(document.querySelector('.msg-body')).toBeNull();
    await act(async () => b.reply(history('Team message')));
  });
});
