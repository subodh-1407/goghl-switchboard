const assert = require('node:assert/strict');
const { createHmac, randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');

const { MongoClient } = require('../scaffold/server/node_modules/mongodb');
const { Redis } = require('../scaffold/server/node_modules/ioredis');

const token = 'contract-test-token';
const secret = 'contract-test-webhook-secret';
const workspace = 'ws_acme';
const contact = '+14155550101';

async function eventually(check, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(100);
  }
  assert.fail('Timed out waiting for the expected state');
}

test('written contracts and shared Pigeon cooldown', { timeout: 40_000 }, async t => {
  const db = 'switchboard_contract_' + randomUUID().replaceAll('-', '');
  const mongo = new MongoClient('mongodb://127.0.0.1:27017/' + db);
  // The assessment's local Redis, in a dedicated logical DB for this test.
  const redis = new Redis('redis://127.0.0.1:6379/14');
  await redis.ping();
  if (await redis.dbsize() !== 0) {
    await redis.quit();
    assert.fail('Expected empty assessment Redis test database 14');
  }

  const requests = [];
  const accepted = new Map();
  const provider = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const key = req.headers['idempotency-key'];
    requests.push({ at: Date.now(), key, ref: body.client_ref });
    if (requests.length === 1) {
      res.writeHead(429, { 'Retry-After': '1' }).end();
      return;
    }
    if (!accepted.has(key)) accepted.set(key, 'carrier-' + accepted.size);
    const response = JSON.stringify({ id: accepted.get(key), status: 'accepted' });
    if (requests.length === 2) await delay(2800);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(response);
  });
  await new Promise(resolve => provider.listen(0, '127.0.0.1', resolve));

  const ports = [4411, 4412];
  const apps = ports.map(port => 'http://127.0.0.1:' + port);
  const children = ports.map(port => spawn(process.execPath, [
    '--import', './scaffold/server/node_modules/tsx/dist/loader.mjs', 'scaffold/server/src/index.ts',
  ], { stdio: 'inherit', env: {
    ...process.env, PORT: String(port), GRADER_TOKEN: token, PIGEON_WEBHOOK_SECRET: secret,
    MONGO_URL: 'mongodb://127.0.0.1:27017/' + db, REDIS_URL: 'redis://127.0.0.1:6379/14',
    PIGEON_URL: 'http://127.0.0.1:' + provider.address().port,
  } }));
  t.after(async () => {
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }));
    provider.closeAllConnections();
    provider.close();
    await mongo.db().dropDatabase();
    await mongo.close();
    const keys = await redis.keys('switchboard:*');
    if (keys.length) await redis.del(...keys);
    await redis.quit();
  });
  for (const app of apps) await eventually(() => fetch(app + '/healthz').then(r => r.ok).catch(() => false));

  async function webhook(app, body, { age = 0, signature, unsigned = false } = {}) {
    const ts = Math.floor(Date.now() / 1000) - age;
    const digest = createHmac('sha256', secret).update(ts + '.' + body).digest('hex');
    return fetch(app + '/webhooks/pigeon', { method: 'POST', body, headers: {
      'content-type': 'application/json',
      ...(unsigned ? {} : { 'x-pigeon-signature': signature ?? ('t=' + ts + ',v1=' + digest) }),
    } });
  }
  const inbound = JSON.stringify({
    id: 'event', type: 'message.inbound', workspace, occurred_at: new Date().toISOString(),
    data: { message_id: 'carrier-inbound', from: contact, text: 'Spaces in this JSON are signed.' },
  }, null, 2);
  assert.equal((await webhook(apps[0], '{broken', { unsigned: true })).status, 401);
  assert.equal((await webhook(apps[0], inbound, { signature: 't=abc,v1=invalid' })).status, 401);
  assert.equal((await webhook(apps[0], inbound, { age: 301 })).status, 401);
  assert.equal((await webhook(apps[0], '{broken')).status, 400);
  assert.equal((await webhook(apps[0], JSON.stringify({ workspace, type: 'future.event' }))).status, 204);
  assert.equal((await webhook(apps[0], inbound.replace(workspace, 'unknown_workspace'))).status, 204);

  const duplicated = await Promise.all(apps.map(app => webhook(app, inbound, { age: 299 })));
  assert.ok(duplicated.every(response => response.ok));

  const grader = { 'x-grader-token': token, 'content-type': 'application/json' };
  const reply = { workspace, contact, text: 'Hello', client_ref: 'same-ref' };
  const post = (app, path, body, headers = grader) => fetch(app + '/__grader/' + path, {
    method: 'POST', headers, body: JSON.stringify(body),
  });
  const snapshot = async () => (await fetch(apps[0] + '/__grader/snapshot', { headers: grader }).then(r => r.json())).workspaces[workspace];

  assert.equal((await post(apps[0], 'reply', reply, { 'x-grader-token': 'wrong' })).status, 401);
  assert.equal((await post(apps[0], 'reply', { ...reply, workspace: 'unknown' })).status, 400);
  const secondContact = '+14155550999';
  assert.equal((await post(apps[0], 'claim', { workspace, contact: secondContact, agent: 'opaque' })).status, 200);
  assert.equal((await post(apps[1], 'claim', { workspace, contact: secondContact, agent: 'opaque' })).status, 200);
  assert.equal((await post(apps[1], 'claim', { workspace, contact: secondContact, agent: 'other' })).status, 409);

  const replies = await Promise.all(apps.map(app => post(app, 'reply', reply)));
  assert.ok(replies.every(response => response.status === 202));
  assert.equal((await post(apps[1], 'reply', { ...reply, contact: secondContact, client_ref: 'second-ref' })).status, 202);
  await eventually(async () => {
    const { outbound } = await snapshot();
    return outbound['same-ref'] === 'sent' && outbound['second-ref'] === 'sent';
  });

  assert.equal(accepted.size, 2);
  assert.ok(requests[1].at - requests[0].at >= 1000, 'No copy may send inside Retry-After');
  for (const ref of ['same-ref', 'second-ref']) {
    const keys = requests.filter(request => request.ref === ref).map(request => request.key);
    assert.ok(keys.every(key => typeof key === 'string' && key === keys[0]));
  }
  assert.ok(requests.filter(request => request.ref === requests[1].ref).length >= 2, 'The delayed acceptance was retried');
  const status = (ref, id, value) => JSON.stringify({
    workspace, type: 'message.status', data: { message_id: id, client_ref: ref, status: value },
  });
  const firstKey = requests.find(request => request.ref === 'same-ref').key;
  assert.equal((await webhook(apps[0], status('unrecognized', 'unrecognized', 'delivered'))).status, 204);
  assert.equal((await webhook(apps[0], status('same-ref', 'wrong-provider-id', 'failed'))).status, 204);
  assert.equal((await webhook(apps[1], status('same-ref', accepted.get(firstKey), 'delivered'))).status, 204);
  assert.equal((await webhook(apps[0], status('same-ref', accepted.get(firstKey), 'sent'))).status, 204);

  const result = await snapshot();
  assert.deepEqual(result.contacts[contact].inbound, ['carrier-inbound']);
  assert.equal(result.contacts[secondContact].assignee, 'opaque');
  assert.deepEqual(result.outbound, { 'same-ref': 'delivered', 'second-ref': 'sent' });
});
