import type express from 'express';
import type { RequestHandler, Response } from 'express';
import { allowedOrigin, type Auth, type Session } from './auth.js';
import { knownWorkspace, nonempty, type Store } from './store.js';

type Route = (handler: RequestHandler) => RequestHandler;
type MemberHandler = (workspace: string, user: Session, ...args: Parameters<RequestHandler>) => Promise<void>;

function readCursor(value: unknown): { activity: Date; id: string } | null {
  if (typeof value !== 'string' || value.length > 2048) return null;
  try {
    const [when, id] = JSON.parse(Buffer.from(value, 'base64url').toString());
    const activity = new Date(when);
    if (typeof id === 'string' && Number.isFinite(activity.getTime())) return { activity, id };
  } catch {
    // Invalid cursor.
  }
  return null;
}

export function addApi(app: express.Express, auth: Auth, store: Store, route: Route) {
  async function authenticated(cookie: string | undefined, res: Response) {
    const user = await auth.session(cookie);
    if (!user) res.sendStatus(401);
    return user;
  }

  function member(handler: MemberHandler) {
    return route(async (req, res, next) => {
      const user = await authenticated(req.headers.cookie, res);
      if (!user) return;
      const workspace = req.query.workspace;
      if (!knownWorkspace(workspace) || !user.workspaces.some(entry => entry.id === workspace)) {
        res.sendStatus(403);
        return;
      }
      await handler(workspace, user, req, res, next);
    });
  }

  app.use(['/api', '/auth'], (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    if (req.method === 'POST' && !allowedOrigin(req.get('origin'))) {
      res.sendStatus(403);
      return;
    }
    next();
  });
  app.get('/auth/login', route(auth.login));
  app.get('/auth/callback', route(auth.callback));
  app.post('/auth/logout', route(auth.logout));
  app.get('/api/me', route(async (req, res) => {
    const user = await authenticated(req.headers.cookie, res);
    if (user) res.json(user);
  }));

  app.get('/api/conversations', member(async (workspace, _user, req, res) => {
    const cursor = readCursor(req.query.cursor);
    if (req.query.cursor !== undefined && !cursor) {
      res.sendStatus(400);
      return;
    }
    const limit = 20;
    const rows = await store.conversations.find({
      workspace, ...(cursor ? { $or: [
        { activity: { $lt: cursor.activity } },
        { activity: cursor.activity, _id: { $gt: cursor.id } },
      ] } : {}),
    }, { projection: { changes: 0 } }).sort({ activity: -1, _id: 1 }).limit(limit + 1).toArray();
    const last = rows[limit - 1];
    const nextCursor = rows.length > limit
      ? Buffer.from(JSON.stringify([last.activity, last._id])).toString('base64url')
      : null;
    res.json({ conversations: rows.slice(0, limit), nextCursor });
  }));

  app.get('/api/conversations/:contact/messages', member(async (workspace, _user, req, res) => {
    const contact = req.params.contact;
    res.json(await store.messages.find({ workspace, contact }, { projection: { changes: 0, attempts: 0, nextAttempt: 0 } })
      .sort({ occurredAt: 1, _id: 1 }).toArray());
  }));

  app.post('/api/conversations/:contact/claim', member(async (workspace, user, req, res) => {
    res.sendStatus(await store.claim(workspace, req.params.contact, user.sub) ? 200 : 409);
  }));

  app.post('/api/conversations/:contact/state', member(async (workspace, _user, req, res) => {
    const { closed } = req.body ?? {};
    if (typeof closed !== 'boolean') {
      res.sendStatus(400);
      return;
    }
    const result = await store.setClosed(workspace, req.params.contact, closed);
    res.sendStatus(result.matchedCount ? 200 : 404);
  }));

  app.post('/api/conversations/:contact/reply', member(async (workspace, _user, req, res) => {
    const { text, client_ref } = req.body ?? {};
    if (!nonempty(text) || !nonempty(client_ref)) {
      res.sendStatus(400);
      return;
    }
    await store.reply(workspace, req.params.contact, text, client_ref);
    res.sendStatus(202);
  }));
}
