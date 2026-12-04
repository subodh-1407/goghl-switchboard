import { createHmac, timingSafeEqual } from 'node:crypto';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import { config } from './config.js';
import { knownWorkspace, nonempty, type Store } from './store.js';

const signaturePattern = /^t=(\d+),v1=([0-9a-f]{64})$/i;

export const requireSignature: RequestHandler = (req, res, next) => {
  if (!signaturePattern.test(req.get('x-pigeon-signature') ?? '')) {
    res.sendStatus(401);
    return;
  }
  next();
};

// If the raw parser cannot provide bytes, the signature cannot be verified.
export const rejectUnreadableWebhook: ErrorRequestHandler = (_error, _req, res, _next) => {
  res.sendStatus(401);
};

function authentic(signature: string, body: Buffer) {
  const match = signaturePattern.exec(signature);
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp) || Math.floor(Date.now() / 1000) - timestamp > 300) return false;
  const expected = createHmac('sha256', config.pigeon.webhookSecret).update(match[1] + '.').update(body).digest();
  return timingSafeEqual(expected, Buffer.from(match[2], 'hex'));
}

export const webhook = (store: Store): RequestHandler => async (req, res, next) => {
  const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!authentic(req.get('x-pigeon-signature') ?? '', body)) {
    res.sendStatus(401);
    return;
  }

  let event;
  try {
    event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
  } catch {
    res.sendStatus(400);
    return;
  }
  if (!event || typeof event !== 'object' || Array.isArray(event)) {
    res.sendStatus(400);
    return;
  }
  const { workspace, type, data } = event;
  if (!knownWorkspace(workspace) || (type !== 'message.inbound' && type !== 'message.status')) {
    res.sendStatus(204);
    return;
  }

  try {
    if (type === 'message.inbound') {
      const occurredAt = new Date(typeof event.occurred_at === 'string' ? event.occurred_at : NaN);
      if (!nonempty(data?.from) || !nonempty(data?.message_id) || typeof data?.text !== 'string' ||
          !Number.isFinite(occurredAt.getTime())) {
        res.sendStatus(400);
        return;
      }
      await store.inbound(workspace, data.from, data.text, data.message_id, occurredAt);
    } else {
      const status = data?.status;
      if (nonempty(data?.client_ref) && nonempty(data?.message_id) &&
          (status === 'sent' || status === 'delivered' || status === 'failed')) {
        await store.status(workspace, data.client_ref, data.message_id, status);
      }
    }
    res.sendStatus(204);
  } catch (error) {
    next(error);
  }
};
