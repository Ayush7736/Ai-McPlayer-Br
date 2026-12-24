# ZYRO scalable + adaptive bot framework

This branch wires a first adaptive runtime into the existing Mineflayer companion backend. It is a foundation for a larger fleet architecture, not a claim that 1,000 connections are already supported.

## Runtime architecture

- **Local control:** perception, pathfinding, follow, roaming, threat retreat and stuck recovery run locally. No LLM request is made by the movement/control loop.
- **Learning:** each worker records outcomes and adjusts action values locally. Learning state is saved periodically and on shutdown.
- **AI gateway:** one shared OpenRouter gateway per Node worker handles chat reasoning with caching, in-flight deduplication, a bounded queue, request timeout, cooldown, and minute/day request budgets.
- **Natural movement:** a separate helper adds small look variations and non-constant sprinting. Pathfinder still handles navigation.

The current `backend/src/index.js` still creates **one Minecraft bot per Node process**. Do not launch 1,000 copies on a small host. The next fleet phase must introduce bounded multi-bot workers or a supervisor with measured worker sizing, squad messaging, backpressure, reconnect budgets and shared storage.

## OpenRouter configuration

Copy `.env.example` and set:

```env
OPENROUTER_API_KEY=...
OPENROUTER_MODEL=openrouter/free
AI_DAILY_LIMIT=35
AI_PER_MINUTE_LIMIT=12
AI_CHAT_COOLDOWN_MS=12000
```

The gateway defaults to 35 daily calls and 12 calls per minute, with one concurrent request. Free-model availability and provider capacity vary; `openrouter/free` is a router over available free models, not a promise of a particular model or uptime. If the gateway is unavailable or the quota is exhausted, chat falls back to a short local response. Routine bot behaviour continues without the API key.

Limits are **per process**, not global across several deployed workers. If multiple workers share one OpenRouter key, place the gateway behind one service or use a shared Redis/database quota before increasing worker count. Keep the API key on the backend only.

## Adaptive learning

`AdaptiveBrain` is a lightweight contextual action-value learner, not a model fine-tuner. It learns which permitted action tends to work for a compact state made from role, situation, health/food bands, nearby threats and terrain.

The runtime currently:
- penalises the action active when the bot takes damage;
- penalises navigation actions when movement remains stuck;
- rewards reaching a pathfinding goal;
- chooses between retreat/evade options using the learned values.

Learning files are isolated by worker ID/process ID by default. That prevents concurrent workers overwriting one shared JSON file, but it also means learning is not yet shared across a squad. Shared squad memory is a future storage-layer task.

## Movement realism

`HumanizedMovement` introduces bounded variation in head-look corrections and sprint decisions. The main loop uses jittered scheduling and avoids repeatedly resetting an unchanged path goal. This is not a full human-client simulator and should not be described as anti-cheat evasion. Only use it where bot automation is allowed.

## Authentication

Set `MC_AUTH=microsoft` for an authenticated Microsoft account. Set `MC_AUTH=offline` only when connecting to an offline-mode server you own or are authorised to use. Offline mode does not authenticate a real Microsoft account and must not be used to impersonate players or bypass server controls. `MC_PASSWORD` is only for a server's own /login or /register plugin prompt; it is not the Microsoft password.

## Tests

From `backend/`:

```bash
npm test
```

The GitHub Actions workflow also runs JavaScript syntax checks and the unit tests on backend changes.

## Remaining work before a 1,000-bot deployment

1. Refactor the one-bot bootstrap into a reusable bot runtime factory.
2. Implement bounded workers hosting a measured number of bots each.
3. Add squad coordinators and compact shared world-state messages.
4. Move learning and global OpenRouter quotas to shared storage/services.
5. Add reconnect backoff, connection staggering, memory/CPU telemetry and graceful worker draining.
6. Benchmark at 1, 5, 10, 25, 50, 100 and upward on an authorised test server, tracking MSPT/TPS, CPU, RAM, network and pathfinding time.

A 1,000-bot target depends on server capacity, client connection costs, world/chunk tracking and pathfinding load. It cannot be guaranteed by code architecture alone.
