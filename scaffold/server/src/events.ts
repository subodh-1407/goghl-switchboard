import type { Server } from 'node:http';
import type { Collection } from 'mongodb';
import type { Redis } from 'ioredis';
import { WebSocket, WebSocketServer } from 'ws';
import { allowedOrigin, type Auth } from './auth.js';
import { redisPrefix } from './sender.js';
import { knownWorkspace, type ChangeSource, type Store } from './store.js';

const eventKeys = (workspace: string) => {
  const prefix = redisPrefix + 'events:' + workspace;
  return [prefix + ':seq', prefix + ':stream', prefix + ':published'] as const;
};

// Multiple relays may see the same pending change. This script either records
// it once with the next sequence number or leaves the existing entry intact.
const publish = `
  if redis.call('HEXISTS', KEYS[3], ARGV[1]) == 1 then return end
  local seq = redis.call('INCR', KEYS[1])
  redis.call('XADD', KEYS[2], tostring(seq) .. '-0', 'event', ARGV[2])
  redis.call('HSET', KEYS[3], ARGV[1], seq)
`;

async function relay(collection: Collection<ChangeSource>, redis: Redis, store: Store) {
  const pending = await collection.find({ 'changes.0': { $exists: true } }).limit(100).toArray();
  for (const document of pending) {
    const change = document.changes?.[0];
    if (!change) continue;
    if (document.occurredAt && (change.type === 'message.inbound' || change.status === 'queued')) {
      // Repair the inbox index if the API died after inserting the message.
      await store.ensureConversation(document.workspace, document.contact, document.occurredAt);
    }
    await redis.eval(publish, 3, ...eventKeys(document.workspace), change.id, JSON.stringify(change));
    await collection.updateOne({ _id: document._id, 'changes.0.id': change.id }, { $pop: { changes: -1 } });
  }
}

export function startRelay(store: Store, redis: Redis) {
  const poll = async () => {
    try {
      await Promise.all(store.changeSources.map(collection => relay(collection, redis, store)));
    } catch (error) {
      console.error('WebSocket event relay failed', error);
    } finally {
      setTimeout(poll, 150);
    }
  };
  void poll();
}

export function attachSockets(server: Server, auth: Auth, redis: Redis) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const refuse = (code: string) => socket.end('HTTP/1.1 ' + code + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    const upgrade = async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== '/ws') return void refuse('404 Not Found');
      if (!allowedOrigin(req.headers.origin)) return void refuse('403 Forbidden');
      const user = await auth.session(req.headers.cookie);
      if (!user) return void refuse('401 Unauthorized');
      const workspace = url.searchParams.get('workspace');
      if (!knownWorkspace(workspace) || !user.workspaces.some(member => member.id === workspace)) {
        return void refuse('403 Forbidden');
      }
      const [sequenceKey, streamKey] = eventKeys(workspace);
      const after = url.searchParams.get('after');
      const cursor = after === null ? Number(await redis.get(sequenceKey) ?? 0) : Number(after);
      if (!Number.isSafeInteger(cursor) || cursor < 0) return void refuse('400 Bad Request');
      if (socket.destroyed) return;

      sockets.handleUpgrade(req, socket, head, ws => {
        let seq = cursor;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let sessionCheck = Date.now() + 15_000;
        let responsive = true;
        ws.on('pong', () => { responsive = true; });
        ws.on('error', () => ws.terminate());
        ws.on('close', () => clearTimeout(timer));
        const fetchEvents = async () => {
          if (ws.readyState !== WebSocket.OPEN) return;
          try {
            if (Date.now() >= sessionCheck) {
              if (!responsive) {
                ws.terminate();
                return;
              }
              responsive = false;
              ws.ping();
              const current = await auth.session(req.headers.cookie);
              if (!current?.workspaces.some(member => member.id === workspace)) {
                ws.close(1008, 'Session expired');
                return;
              }
              sessionCheck = Date.now() + 15_000;
            }
            const entries = await redis.xrange(streamKey, '(' + seq + '-0', '+', 'COUNT', 100);
            for (const [id, [, json]] of entries) {
              if (ws.readyState !== WebSocket.OPEN) return;
              if (ws.bufferedAmount > 512 * 1024) {
                ws.close(1013, 'Reconnect to replay');
                return;
              }
              seq = Number(id.split('-')[0]);
              const { id: _internalId, ...event } = JSON.parse(json);
              ws.send(JSON.stringify({ ...event, seq }));
            }
            timer = setTimeout(fetchEvents, entries.length === 100 ? 0 : 200);
          } catch (error) {
            console.error('WebSocket stream read failed', error);
            ws.close(1011, 'Reconnect to replay');
          }
        };
        void fetchEvents();
      });
    };
    void upgrade().catch(() => refuse('503 Service Unavailable'));
  });
}
