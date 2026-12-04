import { useEffect, useRef, useState, type FormEvent } from 'react';
import './styles.css';

type User = { sub: string; name: string; workspaces: { id: string; role: string }[] };
type Conversation = { contact: string; activity: string; assignee: string | null; closed: boolean };
type Message = {
  _id: string; direction: 'inbound' | 'outbound'; text: string; occurredAt: string;
  status?: 'queued' | 'sent' | 'delivered' | 'failed';
};
type Page = { conversations: Conversation[]; nextCursor: string | null };

const workspaceName = (id: string) => ({ ws_acme: 'Acme', ws_globex: 'Globex' }[id] ?? id);
const userName = (id: string) => ({
  u_asha: 'Asha Rao', u_ben: 'Ben Ortiz', u_chloe: 'Chloe Martin', u_dev: 'Dev Patel', u_eli: 'Eli Novak',
}[id] ?? id);
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function get<T>(url: string, signal: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(response.status === 401 ? 'Your session has expired. Sign in again.' : 'Could not load the inbox.');
  return response.json();
}

function useLiveUpdates(workspace: string) {
  const [revision, setRevision] = useState(0);
  const [connection, setConnection] = useState('Connecting');
  useEffect(() => {
    let active = true;
    let socket: WebSocket | undefined;
    let timer: number | undefined;
    let refresh: number | undefined;
    let cursor = 0;
    let retry = 500;
    function invalidate() {
      if (refresh !== undefined) return;
      refresh = window.setTimeout(() => {
        refresh = undefined;
        if (active) setRevision(value => value + 1);
      }, 75);
    }
    function connect() {
      const url = new URL('/ws', window.location.href);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      url.search = new URLSearchParams({ workspace, after: String(cursor) }).toString();
      socket = new WebSocket(url);
      socket.onopen = () => {
        if (!active) return;
        retry = 500;
        setConnection('Live');
        invalidate();
      };
      socket.onmessage = event => {
        if (!active) return;
        const update = JSON.parse(event.data);
        if (!Number.isSafeInteger(update.seq) || update.seq <= cursor) return;
        cursor = update.seq;
        invalidate();
      };
      socket.onclose = () => {
        if (!active) return;
        setConnection('Reconnecting');
        timer = window.setTimeout(connect, retry);
        retry = Math.min(retry * 2, 8000);
      };
    }
    connect();
    return () => {
      active = false;
      clearTimeout(timer);
      clearTimeout(refresh);
      socket?.close();
    };
  }, [workspace]);
  return { revision, connection };
}

function Thread({ workspace, conversation, user, revision, changed }: {
  workspace: string; conversation: Conversation; user: User; revision: string; changed: () => void;
}) {
  const [messages, setMessages] = useState<Message[] | null>(null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const bottom = useRef<HTMLDivElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const replyId = useRef<{ text: string; id: string }>(null);
  const base = '/api/conversations/' + encodeURIComponent(conversation.contact);
  const query = '?workspace=' + encodeURIComponent(workspace);

  useEffect(() => {
    const controller = new AbortController();
    get<Message[]>(base + '/messages' + query, controller.signal).then(rows => {
      setMessages(rows);
      setLoadError('');
    }).catch(err => {
      if (!controller.signal.aborted) setLoadError(err.message);
    });
    return () => controller.abort();
  }, [base, query, revision]);

  useEffect(() => {
    if (follow.current) bottom.current?.scrollIntoView({ block: 'end' });
  }, [messages?.length]);

  async function action(path: string, body: object) {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(base + '/' + path + query, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      if (response.status === 409) throw new Error('Another agent has already claimed this conversation.');
      if (!response.ok) throw new Error(response.status === 401 ? 'Your session has expired. Sign in again.' : 'The action could not be saved. Try again.');
      changed();
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The action could not be saved.');
      changed();
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function reply(event: FormEvent) {
    event.preventDefault();
    const text = draft.trim();
    if (!text || busy) return;
    if (replyId.current?.text !== text) replyId.current = { text, id: crypto.randomUUID() };
    if (await action('reply', { text, client_ref: replyId.current.id })) {
      setDraft('');
      replyId.current = null;
      follow.current = true;
    }
  }

  return (
    <section className="thread" aria-label="Conversation">
      <header className="thread-header">
        <div>
          <h2>{conversation.contact}</h2>
          <p>{conversation.assignee === user.sub ? 'Assigned to you' : conversation.assignee ? userName(conversation.assignee) : 'Unassigned'} · {conversation.closed ? 'Closed' : 'Open'}</p>
        </div>
        <div className="actions">
          {!conversation.assignee && <button disabled={busy} onClick={() => void action('claim', {})}>Claim</button>}
          <button disabled={busy} onClick={() => void action('state', { closed: !conversation.closed })}>
            {conversation.closed ? 'Reopen' : 'Close'}
          </button>
        </div>
      </header>
      <div className="history" ref={scroll} onScroll={() => {
        const view = scroll.current;
        if (view) follow.current = view.scrollHeight - view.clientHeight - view.scrollTop < 100;
      }}>
        {loadError && <p className="error" role="alert">{loadError}</p>}
        {!messages && !loadError && <p className="empty">Loading messages…</p>}
        {messages?.length === 0 && <p className="empty">No messages yet.</p>}
        {messages?.map(message => (
          <article className={'message ' + message.direction} key={message._id}>
            <p>{message.text}</p>
            <div className="message-meta">
              <time dateTime={message.occurredAt}>{dateTime.format(new Date(message.occurredAt))}</time>
              {message.status && <span className={'status ' + message.status}>{message.status}</span>}
            </div>
          </article>
        ))}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={reply}>
        {error && <div role="alert" className="error">{error}</div>}
        {conversation.closed ? <p>Reopen the conversation to reply.</p> : <>
          <label htmlFor="reply">Reply to {conversation.contact}</label>
          <div className="compose-row">
            <textarea id="reply" value={draft} onChange={event => setDraft(event.target.value)}
              placeholder="Write a reply…" maxLength={8000} rows={2} disabled={busy} />
            <button className="primary" disabled={busy || !draft.trim()}>Send reply</button>
          </div>
        </>}
      </form>
    </section>
  );
}

function Inbox({ workspace, user }: { workspace: string; user: User }) {
  const [items, setItems] = useState<Conversation[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [pages, setPages] = useState(1);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [local, setLocal] = useState(0);
  const { revision, connection } = useLiveUpdates(workspace);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const base = '/api/conversations?workspace=' + encodeURIComponent(workspace);
      const rows = new Map<string, Conversation>();
      let cursor: string | null = null;
      for (let page = 0; page < pages; page++) {
        const result: Page = await get<Page>(base + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), controller.signal);
        for (const item of result.conversations) rows.set(item.contact, item);
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      if (controller.signal.aborted) return;
      setItems([...rows.values()]);
      setMore(Boolean(cursor));
      setError('');
    }
    void load().catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, [workspace, pages, revision, local]);

  const conversation = items?.find(item => item.contact === selected);
  return (
    <main className="inbox">
      <aside className="conversations" aria-label="Inbox">
        <header className="list-header">
          <h1>Inbox</h1>
          <span className={'connection ' + (connection === 'Live' ? 'connected' : '')} role="status">{connection}</span>
        </header>
        {error && <p className="error" role="alert">{error} <button onClick={() => setLocal(value => value + 1)}>Retry</button></p>}
        {!items && !error && <p className="empty">Loading conversations…</p>}
        {items?.length === 0 && <p className="empty">No conversations yet.</p>}
        <ul className="conversation-list">
          {items?.map(item => (
            <li key={item.contact}>
              <button className="conversation" aria-pressed={selected === item.contact} onClick={() => setSelected(item.contact)}>
                <strong>{item.contact}</strong>
                <span>{dateTime.format(new Date(item.activity))}</span>
                <small>{item.closed ? 'Closed' : item.assignee ? (item.assignee === user.sub ? 'Assigned to you' : userName(item.assignee)) : 'Unassigned'}</small>
              </button>
            </li>
          ))}
        </ul>
        {more && <button className="load-more" onClick={() => setPages(value => value + 1)}>Load more</button>}
      </aside>
      {conversation ? <Thread key={conversation.contact} conversation={conversation} user={user}
        workspace={workspace} revision={revision + ':' + local} changed={() => setLocal(value => value + 1)} />
        : <section className="thread-placeholder"><p>Select a conversation to read and reply.</p></section>}
    </main>
  );
}

export function App() {
  const [user, setUser] = useState<User | null>();
  const [workspace, setWorkspace] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/me', { signal: controller.signal }).then(async response => {
      if (response.status === 401) { setUser(null); return; }
      if (!response.ok) throw new Error('Could not check your session.');
      const current: User = await response.json();
      setUser(current);
      setWorkspace(current.workspaces[0]?.id ?? '');
    }).catch(err => {
      if (!controller.signal.aborted) setError(err.message);
    });
    return () => controller.abort();
  }, []);

  async function signOut() {
    try {
      const response = await fetch('/auth/logout', { method: 'POST' });
      if (!response.ok) throw new Error('Could not sign out.');
      setUser(null);
      setWorkspace('');
      setError('');
    } catch {
      setError('Could not sign out. Try again.');
    }
  }

  if (!user) return (
    <main className="welcome">
      <section>
        <h1>Switchboard</h1>
        <p>Sign in to your team inbox.</p>
        {error && <p className="error" role="alert">{error}</p>}
        {user === undefined && !error ? <p>Checking session…</p> : <a className="primary" href="/auth/login">Sign in</a>}
      </section>
    </main>
  );

  return (
    <div className="app">
      <header className="topbar">
        <strong>Switchboard</strong>
        <label>Workspace <select value={workspace} onChange={event => setWorkspace(event.target.value)} disabled={!workspace}>
          {!workspace && <option value="">No workspaces</option>}
          {user.workspaces.map(entry => <option value={entry.id} key={entry.id}>{workspaceName(entry.id)}</option>)}
        </select></label>
        <span className="account">{user.name}</span>
        <button onClick={() => void signOut()}>Sign out</button>
      </header>
      {error && <div role="alert" className="error">{error}</div>}
      {workspace ? <Inbox key={workspace} workspace={workspace} user={user} /> : <p className="empty">You do not have access to a workspace.</p>}
    </div>
  );
}
