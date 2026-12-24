# ZYRO scalable + adaptive bot framework

This branch adds a multi-bot worker runtime to the Mineflayer backend. It is a foundation for a larger fleet, not a claim that 1,000 connections have already been benchmarked.

## Runtime architecture

- **Bounded worker:** one Node process can host a configurable number of bots. Default cap is 12; hard cap is 32 per process. Each bot has its own pathfinder, movement controller, reconnect timer and chat cooldown.
- **Staggered startup:** bots connect at intervals to avoid a connection burst.
- **Shared worker services:** all bots in one worker share one OpenRouter gateway and one role-aware adaptive learner.
- **Local control:** perception, pathfinding, follow, roaming, threat retreat and stuck recovery run locally. No LLM request is made by the movement/control loop.
- **Reconnect management:** disconnected bots reconnect with exponential backoff and jitter.
- **Status endpoint:** `/` reports each bot's connection/health/mode plus worker-level AI quota and learning state count.

## Configure one worker

Copy `.env.example`. Single-bot mode uses `MC_HOST`, `MC_USERNAME`, etc. Multi-bot mode uses a JSON array in `BOT_CONFIGS_JSON`:

```env
MAX_BOTS_PER_WORKER=12
BOT_CONNECT_STAGGER_MS=1500
WORKER_ID=worker-01
BOT_CONFIGS_JSON=[{"id":"vanguard-01","host":"server.example","port":25565,"username":"account-email","version":"1.21.1","auth":"microsoft","role":"vanguard","owner":"YourPlayerName"},{"id":"seraph-01","host":"server.example","port":25565,"username":"another-account-email","version":"1.21.1","auth":"microsoft","role":"seraph","owner":"YourPlayerName"}]
```

Each entry supports `id`, `host`, `port`, `username`, `version`, `auth`, `password`, `role`, `owner`, `profilesFolder` and `chatEnabled`. By default only the first bot in a worker answers ordinary chat with the LLM; other bots still receive commands. Set `chatEnabled: true` on another entry only if you deliberately want multiple chat responders. This prevents every bot from generating an answer to every player message. Do not put Microsoft passwords in this JSON. Use the supported Microsoft device/login flow. When running multiple Microsoft accounts in one worker, assign a distinct `profilesFolder` to each account so cached authentication profiles do not collide. For multiple authenticated accounts, ensure each account is legitimately authorised to join the server.

The worker rejects a configuration that exceeds `MAX_BOTS_PER_WORKER`. The default cap is conservative; raise it only after measuring CPU, RAM, network and server MSPT. A 1,000-bot deployment at 12 bots per worker would require about 84 workers, before accounting for redundancy and coordination. This is a deployment estimate, not a capacity guarantee.

## OpenRouter usage

Set:

```env
OPENROUTER_API_KEY=...
OPENROUTER_MODEL=openrouter/free
AI_DAILY_LIMIT=35
AI_PER_MINUTE_LIMIT=12
AI_CHAT_COOLDOWN_MS=12000
```

The gateway defaults to 35 daily calls and 12 calls per minute, with one concurrent request. Free-model availability and provider capacity vary; `openrouter/free` routes among available free models, not a promise of a particular model or uptime. If the gateway is unavailable or quota is exhausted, chat falls back to a short local response. Routine bot behaviour continues without the API key.

Limits are **per worker process**, not global across several deployed workers. If multiple workers share one OpenRouter key, the sum of their budgets can exceed the account allowance. Before scaling out, put the gateway behind one service or implement a shared Redis/database quota. Keep the API key on the backend only.

## Adaptive learning

`AdaptiveBrain` is a lightweight contextual action-value learner, not a model fine-tuner. Bots in the same worker share its in-memory policy, with role included in each state. It records outcomes for the state/action pair that was active:
- negative reward for taking damage or getting stuck;
- positive reward for reaching a pathfinding goal;
- learned choice between retreat and evade under nearby threats.

The learner persists to one worker-specific file. Set a unique `WORKER_ID` per worker and keep its data directory on persistent storage if learning must survive restarts. Learning is not yet shared across separate worker processes; a shared database is a later fleet task.

## Movement realism

`HumanizedMovement` adds bounded variation in head-look corrections and sprint decisions. The local decision loop uses timing jitter and avoids repeatedly resetting unchanged path goals. This is not a full human-client simulator and must not be used as anti-cheat evasion. Only use bots where server automation is allowed.

## Authentication

Set `MC_AUTH=microsoft` for an authenticated Microsoft account. Set `MC_AUTH=offline` only when connecting to an offline-mode server you own or are authorised to use. Offline mode does not authenticate a real Microsoft account and must not be used to impersonate players or bypass server controls. `MC_PASSWORD` is only for a server's own /login or /register plugin prompt; it is not a Microsoft password.

## Tests

From `backend/`:

```bash
npm test
```

The GitHub Actions workflow runs JavaScript syntax checks and unit tests when the workflow is available on the target branch.

## Remaining work before a production 1,000-bot fleet

1. Add squad coordinators and compact shared world-state messages between workers.
2. Add a global OpenRouter quota service and cross-worker shared learning store.
3. Add fleet-level supervisor/health monitoring, worker draining and deployment orchestration.
4. Add load tests at 1, 5, 10, 25, 50, 100 and upward on an authorised test server.
5. Track server MSPT/TPS, CPU, RAM, network, chunk tracking and pathfinding time; tune worker size from measurements.

A 1,000-bot target depends on server capacity, client connection costs, world/chunk tracking and pathfinding load. It cannot be guaranteed by code architecture alone.
