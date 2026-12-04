import { createHash, randomBytes } from 'node:crypto';
import type { RequestHandler } from 'express';
import type { Redis } from 'ioredis';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from './config.js';
import { redisPrefix } from './sender.js';
import { knownWorkspace } from './store.js';

export type Session = {
  sub: string;
  name: string;
  workspaces: { id: string; role: 'admin' | 'agent' }[];
};

const prefix = redisPrefix + 'auth:';
const sessionCookie = 'sb_session';
const flowCookie = 'sb_oidc';
const randomToken = () => randomBytes(32).toString('base64url');
const browserCookie = {
  httpOnly: true, sameSite: 'lax' as const, path: '/',
  secure: new URL(config.oidc.redirectUri).protocol === 'https:',
};

function readCookie(header: string | undefined, name: string) {
  const pair = header?.split(';').map(item => item.trim()).find(item => item.startsWith(name + '='));
  const value = pair?.slice(name.length + 1);
  return value && /^[\w-]{43}$/.test(value) ? value : undefined;
}

export function createAuth(redis: Redis) {
  let metadata: Promise<{
    authorization: URL; token: URL; keys: ReturnType<typeof createRemoteJWKSet>;
  }> | undefined;

  function discover() {
    metadata ??= (async () => {
      const response = await fetch(config.oidc.issuer.replace(/\/$/, '') + '/.well-known/openid-configuration', {
        signal: AbortSignal.timeout(5000), redirect: 'error',
      });
      if (!response.ok) throw new Error('OIDC discovery failed');
      const data = await response.json();
      if (data.issuer !== config.oidc.issuer) throw new Error('OIDC issuer mismatch');
      return {
        authorization: new URL(data.authorization_endpoint),
        token: new URL(data.token_endpoint),
        keys: createRemoteJWKSet(new URL(data.jwks_uri), { cooldownDuration: 1000 }),
      };
    })().catch(error => { metadata = undefined; throw error; });
    return metadata;
  }

  async function session(header: string | undefined): Promise<Session | null> {
    const id = readCookie(header, sessionCookie);
    const data = id && await redis.get(prefix + 'session:' + id);
    return data ? JSON.parse(data) : null;
  }

  const login: RequestHandler = async (_req, res) => {
    const { authorization } = await discover();
    const state = randomToken();
    const verifier = randomToken();
    const nonce = randomToken();
    await redis.set(prefix + 'flow:' + state, JSON.stringify({ verifier, nonce }), 'EX', 300);
    const target = new URL(authorization);
    target.search = new URLSearchParams({
      client_id: config.oidc.clientId, redirect_uri: config.oidc.redirectUri, response_type: 'code',
      scope: 'openid profile email', state, nonce, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    }).toString();
    res.cookie(flowCookie, state, { ...browserCookie, maxAge: 300_000 });
    res.redirect(target.href);
  };

  const callback: RequestHandler = async (req, res) => {
    const { state, code } = req.query;
    if (typeof state !== 'string' || typeof code !== 'string' || state !== readCookie(req.headers.cookie, flowCookie)) {
      res.sendStatus(400);
      return;
    }
    const flow = await redis.getdel(prefix + 'flow:' + state);
    res.clearCookie(flowCookie, browserCookie);
    if (!flow) {
      res.sendStatus(400);
      return;
    }
    const { verifier, nonce } = JSON.parse(flow);
    const { token, keys } = await discover();
    const response = await fetch(token, {
      method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
      body: new URLSearchParams({
        grant_type: 'authorization_code', code, code_verifier: verifier,
        redirect_uri: config.oidc.redirectUri, client_id: config.oidc.clientId,
        client_secret: config.oidc.clientSecret,
      }),
    });
    if (!response.ok) {
      res.sendStatus(401);
      return;
    }
    const tokens = await response.json();
    try {
      const { payload } = await jwtVerify(tokens.id_token, keys, {
        issuer: config.oidc.issuer, audience: config.oidc.clientId, algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
      });
      if (payload.nonce !== nonce || !payload.sub || !Array.isArray(payload.workspaces)) {
        res.sendStatus(401);
        return;
      }
      const workspaces = payload.workspaces.filter(item => item && knownWorkspace(item.id) &&
        (item.role === 'admin' || item.role === 'agent')).map(({ id, role }) => ({ id, role }));
      const user: Session = { sub: payload.sub, name: typeof payload.name === 'string' ? payload.name : payload.sub, workspaces };
      const id = randomToken();
      const previous = readCookie(req.headers.cookie, sessionCookie);
      if (previous) await redis.del(prefix + 'session:' + previous);
      await redis.set(prefix + 'session:' + id, JSON.stringify(user), 'EX', 3600);
      res.cookie(sessionCookie, id, { ...browserCookie, maxAge: 3600_000 });
      res.redirect(config.webOrigin);
    } catch (error) {
      if (error instanceof Error) console.warn('OIDC callback failed', error.name);
      res.sendStatus(401);
    }
  };

  const logout: RequestHandler = async (req, res) => {
    const id = readCookie(req.headers.cookie, sessionCookie);
    if (id) await redis.del(prefix + 'session:' + id);
    res.clearCookie(sessionCookie, browserCookie);
    res.sendStatus(204);
  };

  return { session, login, callback, logout };
}

export type Auth = ReturnType<typeof createAuth>;

export function allowedOrigin(origin: string | undefined) {
  return !origin || origin === new URL(config.webOrigin).origin || origin === new URL(config.oidc.redirectUri).origin;
}
