import { timingSafeEqual } from 'node:crypto';
import express, { type ErrorRequestHandler, type RequestHandler } from 'express';
import { createServer } from 'node:http';
import { config } from './config.js';
import { getDb } from './db.js';
import { getRedis } from './redis.js';
import { createStore, knownWorkspace, nonempty } from './store.js';
import { redisPrefix, startSender } from './sender.js';
import { rejectUnreadableWebhook, requireSignature, webhook } from './webhook.js';
import { createAuth } from './auth.js';
import { attachSockets, startRelay } from './events.js';
import { addApi } from './api.js';

const db = await getDb();
const redis = getRedis();
const store = createStore(db);
await Promise.all([store.init(), redis.ping()]);

const app = express();
app.disable('x-powered-by');
const server = createServer(app);

const route = (handler: RequestHandler): RequestHandler => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

app.get('/healthz', (_req, res) => res.json({ ok: true }));
app.post('/webhooks/pigeon', requireSignature,
  express.raw({ type: () => true, inflate: false, limit: '1mb' }), rejectUnreadableWebhook, webhook(store));

app.use('/__grader', (req, res, next) => {
  const supplied = Buffer.from(req.get('x-grader-token') ?? '');
  const expected = Buffer.from(config.graderToken);
  if (!expected.length || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    res.sendStatus(401);
    return;
  }
  next();
});

app.use(express.json());
app.post('/__grader/reset', route(async (_req, res) => {
  await store.reset();
  const keys = await redis.keys(redisPrefix + '*');
  const dataKeys = keys.filter(key => !key.startsWith(redisPrefix + 'auth:'));
  if (dataKeys.length) await redis.del(...dataKeys);
  res.sendStatus(200);
}));
app.get('/__grader/snapshot', route(async (_req, res) => {
  res.json(await store.snapshot());
}));
app.post('/__grader/reply', route(async (req, res) => {
  const { workspace, contact, text, client_ref } = req.body ?? {};
  if (!knownWorkspace(workspace) || !nonempty(contact) || !nonempty(text) || !nonempty(client_ref)) {
    res.sendStatus(400);
    return;
  }
  await store.reply(workspace, contact, text, client_ref);
  res.sendStatus(202);
}));
app.post('/__grader/claim', route(async (req, res) => {
  const { workspace, contact, agent } = req.body ?? {};
  if (!knownWorkspace(workspace) || !nonempty(contact) || !nonempty(agent)) {
    res.sendStatus(400);
    return;
  }
  res.sendStatus(await store.claim(workspace, contact, agent) ? 200 : 409);
}));

const auth = createAuth(redis);
addApi(app, auth, store, route);
attachSockets(server, auth, redis);

const handleError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
    res.sendStatus(error.status);
    return;
  }
  console.error(error);
  res.sendStatus(500);
};
app.use(handleError);
server.listen(config.port, () => {
  startSender(store, redis);
  startRelay(store, redis);
  console.log('Switchboard listening on port', config.port);
});
