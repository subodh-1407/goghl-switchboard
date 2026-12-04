import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import { config } from './config.js';

export type Status = 'queued' | 'sent' | 'delivered' | 'failed';
export type Change = { id: string; type: string; contact: string } & Record<string, unknown>;

export interface Conversation {
  _id: string;
  workspace: string;
  contact: string;
  activity: Date;
  assignee: string | null;
  closed: boolean;
  changes?: Change[];
}

export interface Message {
  _id: string;
  workspace: string;
  contact: string;
  direction: 'inbound' | 'outbound';
  occurredAt: Date;
  text: string;
  messageId?: string;
  clientRef?: string;
  status?: Status;
  attempts?: number;
  nextAttempt?: Date;
  changes?: Change[];
}

export const knownWorkspace = (workspace: unknown): workspace is string =>
  typeof workspace === 'string' && Object.hasOwn(config.pigeon.apiKeys, workspace);
export const nonempty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const key = (...parts: string[]) => JSON.stringify(parts);
const change = (type: string, contact: string, data: Record<string, unknown> = {}): Change =>
  ({ id: randomUUID(), type, contact, ...data });

export function createStore(db: Db) {
  const conversations = db.collection<Conversation>('sb_conversations');
  const messages = db.collection<Message>('sb_messages');

  async function ensureConversation(workspace: string, contact: string, activity: Date) {
    await conversations.updateOne({ _id: key(workspace, contact) }, {
      $setOnInsert: { workspace, contact, assignee: null, closed: false },
      $max: { activity },
    }, { upsert: true });
  }

  return {
    conversations,
    messages,
    async init() {
      await Promise.all([
        conversations.createIndex({ workspace: 1, activity: -1, _id: 1 }),
        messages.createIndex({ workspace: 1, contact: 1, occurredAt: 1, _id: 1 }),
        messages.createIndex({ workspace: 1, status: 1, nextAttempt: 1 }),
        conversations.createIndex({ 'changes.0': 1 }, { sparse: true }),
        messages.createIndex({ 'changes.0': 1 }, { sparse: true }),
      ]);
    },
    async inbound(workspace: string, contact: string, text: string, messageId: string, occurredAt: Date) {
      const id = key(workspace, 'inbound', messageId);
      if (await messages.findOne({ _id: id }, { projection: { _id: 1 } })) return;
      await ensureConversation(workspace, contact, occurredAt);
      await messages.updateOne({ _id: id }, {
        $setOnInsert: { workspace, contact, text, messageId, occurredAt, direction: 'inbound',
          changes: [change('message.inbound', contact, { message_id: messageId })] },
      }, { upsert: true });
    },
    async reply(workspace: string, contact: string, text: string, clientRef: string) {
      const id = key(workspace, 'outbound', clientRef);
      if (await messages.findOne({ _id: id }, { projection: { _id: 1 } })) return;
      const occurredAt = new Date();
      await ensureConversation(workspace, contact, occurredAt);
      await messages.updateOne({ _id: id }, {
        $setOnInsert: { workspace, contact, text, clientRef, occurredAt, direction: 'outbound',
          status: 'queued', attempts: 0, nextAttempt: occurredAt,
          changes: [change('message.status', contact, { client_ref: clientRef, status: 'queued' })] },
      }, { upsert: true });
    },
    async status(workspace: string, clientRef: string, messageId: string | undefined, status: Status) {
      const id = key(workspace, 'outbound', clientRef);
      const existing = await messages.findOne({ _id: id });
      if (!existing) return;
      await messages.updateOne({
        _id: id, attempts: { $gt: 0 },
        status: { $in: status === 'sent' ? ['queued'] : ['queued', 'sent'] },
        ...(messageId ? { $or: [{ messageId }, { messageId: { $exists: false } }] } : {}),
      }, {
        $set: { status, ...(messageId ? { messageId } : {}) },
        $unset: { nextAttempt: '' },
        $push: { changes: change('message.status', existing.contact, { client_ref: clientRef, status }) },
      });
    },
    async claim(workspace: string, contact: string, agent: string) {
      const id = key(workspace, contact);
      await conversations.updateOne({ _id: id }, {
        $setOnInsert: { workspace, contact, activity: new Date(), assignee: null, closed: false },
      }, { upsert: true });
      const result = await conversations.updateOne({ _id: id, assignee: null }, {
        $set: { assignee: agent },
        $push: { changes: change('conversation.assigned', contact, { assignee: agent }) },
      });
      return result.modifiedCount > 0 || Boolean(await conversations.findOne({ _id: id, assignee: agent }));
    },
    async setClosed(workspace: string, contact: string, closed: boolean) {
      return conversations.updateOne({ _id: key(workspace, contact) }, {
        $set: { closed },
        $push: { changes: change('conversation.state', contact, { closed }) },
      });
    },
    async snapshot() {
      const workspaces = Object.fromEntries(Object.keys(config.pigeon.apiKeys).map(workspace => [workspace, {
        contacts: Object.create(null) as Record<string, { inbound: string[]; assignee: string | null }>,
        outbound: Object.create(null) as Record<string, Status>,
      }]));
      for await (const conversation of conversations.find()) {
        const workspace = workspaces[conversation.workspace];
        if (workspace) workspace.contacts[conversation.contact] = { inbound: [], assignee: conversation.assignee };
      }
      for await (const message of messages.find().sort({ occurredAt: 1, _id: 1 })) {
        const workspace = workspaces[message.workspace];
        if (!workspace) continue;
        if (message.clientRef && message.status) workspace.outbound[message.clientRef] = message.status;
        if (message.direction === 'inbound' && message.messageId) {
          const contact = workspace.contacts[message.contact] ??= { inbound: [], assignee: null };
          contact.inbound.push(message.messageId);
        }
      }
      return { workspaces };
    },
    async reset() {
      await Promise.all([conversations.deleteMany({}), messages.deleteMany({})]);
    },
  };
}

export type Store = ReturnType<typeof createStore>;
