# Switchboard

A shared inbox for Acme and Globex. Sign in with the supplied identity provider, select a workspace, then open a conversation to claim it, reply, or close it. Pigeon supplies the simulated customers and delivery updates.

## Run from a clean clone

Install Node.js 22 or newer, Git, and Docker with Compose. From the repository root:

```text
npm run up
npm run doctor
npm run scaffold:install
```

Run `npm run scaffold:server` in one terminal and `npm run scaffold:web` in another. Open <http://localhost:5173> and choose a test user at sign-in. Asha and Ben can see Acme, Chloe and Dev can see Globex, and Eli can switch between both. Use `npm run inbound` to generate a message immediately. `npm run quiet` and `npm run drizzle` control automatic traffic.

The defaults in [.env.example](.env.example) work with the supplied services. Copy it to `.env` at the repository root for overrides. The server and Vite proxy use `PORT`. If you change ports, update the browser origin, the registered OIDC callback, and Pigeon's webhook target as applicable. For local testing, use `localhost` consistently so the browser sends the session cookie across the callback and UI ports.

## Verify

Stop the development server on port 4000 before running the grader. It starts its own instances and **deletes the application data**. Use the local assessment stores started by Compose.

| Check | Command in a Linux shell |
| --- | --- |
| Level 1 | `npm run check` |
| Level 5 | `npm run check -- --levels 5` |
| Levels 2 and 3 | `npm run check -- --levels 2,3` |
| Full public checker | `npm run check:full` |
| Written rules and forced send failures | `node --test tests/contracts.test.cjs` |

On Windows with Docker Desktop, run `powershell -ExecutionPolicy Bypass -File scripts/check-windows.ps1`. Add `-Full` for the full report or `-Levels "2,3"` for selected levels. The wrapper runs the official checker in Linux so its process-group kill and restart logic works. It uses the same assessment containers and copies the full report back to the repository. The focused contract test runs natively and uses a unique Mongo database and local Redis database 14.

The full public checker writes `CHECK_REPORT.json`. Server output is in `.check-logs/`. After a run, `npm run drizzle` turns the simulated traffic back on.

## Follow a message through the code

| Where | What to inspect |
| --- | --- |
| [webhook.ts](scaffold/server/src/webhook.ts) | Raw-body HMAC and timestamp verification, then parsing and dispatch |
| [store.ts](scaffold/server/src/store.ts) | Mongo message identity, claims, status transitions, and pending changes |
| [sender.ts](scaffold/server/src/sender.ts) | Recovery of queued replies, workspace lease, stable Pigeon key, and backoff |
| [auth.ts](scaffold/server/src/auth.ts), [api.ts](scaffold/server/src/api.ts) | OIDC, Redis sessions, workspace membership, and inbox pagination |
| [events.ts](scaffold/server/src/events.ts) | Mongo-to-Redis relay and WebSocket cursor replay |

For a reply stuck at queued, inspect the matching `sb_messages` record in MongoDB for `attempts` and `nextAttempt`, then use `npm run report` to see what Pigeon received. A timeout can happen after Pigeon accepts the message. A signed status or a successful retry with the original idempotency key can settle it. For a missing live update, check whether the message has a pending `changes` entry and whether its workspace Redis stream has advanced.
