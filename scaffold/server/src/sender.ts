import { createHash, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import { config } from './config.js';
import type { Store } from './store.js';

export const redisPrefix = 'switchboard:';
const leaseMs = 6000;
const timeoutMs = 2000;

const unlock = `
  if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
  redis.call('PSETEX', KEYS[1], ARGV[2], 'cooldown')
  return 1
`;

function retryAfter(header: string | null) {
  if (!header) return 2250;
  const seconds = Number(header);
  const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(delay) ? Math.max(270, delay + 70) : 2250;
}

async function sendNext(store: Store, redis: Redis, workspace: string, apiKey: string) {
  const lease = redisPrefix + 'send:' + workspace;
  const owner = randomUUID();
  if (!await redis.set(lease, owner, 'PX', leaseMs, 'NX')) return;

  let cooldown = 270;
  try {
    const message = await store.messages.findOneAndUpdate({
      workspace, status: 'queued', nextAttempt: { $lte: new Date() },
    }, { $inc: { attempts: 1 }, $set: { nextAttempt: new Date(Date.now() + leaseMs) } }, {
      sort: { nextAttempt: 1, _id: 1 }, returnDocument: 'after',
    });
    if (!message?.clientRef) {
      cooldown = 100;
      return;
    }
    const clientRef = message.clientRef;
    const idempotencyKey = createHash('sha256').update(message._id).digest('hex');
    let retryMs = Math.min(8000, 500 * 2 ** Math.min(message.attempts ?? 1, 4));

    try {
      // The lease covers this bounded request and the subsequent Retry-After update.
      if (await redis.get(lease) !== owner) return;
      const response = await fetch(new URL('/v1/messages', config.pigeon.url), {
        method: 'POST', signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
        headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', 'idempotency-key': idempotencyKey },
        body: JSON.stringify({ to: message.contact, text: message.text, client_ref: clientRef }),
      });
      if (response.ok) {
        const result = await response.json();
        if (typeof result.id === 'string' && result.id) {
          await store.status(workspace, clientRef, result.id, 'sent');
          return;
        }
      } else if (response.status === 429) {
        cooldown = retryAfter(response.headers.get('retry-after'));
        retryMs = cooldown;
      } else if (response.status === 400 || response.status === 422) {
        await store.status(workspace, clientRef, undefined, 'failed');
        return;
      } else if (response.status >= 500) {
        cooldown = 500;
      }
    } catch (error) {
      // A timeout is ambiguous. A signed callback may already have advanced status.
      console.warn('Pigeon request will retry', workspace, error instanceof Error ? error.name : 'error');
    }

    await store.messages.updateOne({ _id: message._id, status: 'queued', attempts: message.attempts }, {
      $set: { nextAttempt: new Date(Date.now() + retryMs) },
    });
  } finally {
    await redis.eval(unlock, 1, lease, owner, cooldown);
  }
}

export function startSender(store: Store, redis: Redis) {
  for (const [workspace, apiKey] of Object.entries(config.pigeon.apiKeys)) {
    const run = async () => {
      try {
        await sendNext(store, redis, workspace, apiKey);
      } catch (error) {
        console.error('Sender poll failed', workspace, error);
      } finally {
        setTimeout(run, 100);
      }
    };
    void run();
  }
}
