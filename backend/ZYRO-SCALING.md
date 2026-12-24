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

Each entry supports `id`, `host`, `port`, `username`, `version`, `auth`, `password`, `role`, `owner`, `profilesFolder` and `chatEnabled`. In multi-bot worker mode, ordinary chat replies are disabled by default. Set `BOT_CHAT_RESPONDER=true` on just one chosen worker, or explicitly set `chatEnabled: true` on one chosen bot entry. Other bots still publish observations and act on shared squad state. This avoids dozens of workers each replying to the same public chat line. Do not put Microsoft passwords in this JSON. Use the supported Microsoft device/login flow. When running multiple Microsoft accounts in one worker, assign a distinct `profilesFolder` to each account so cached authentication profiles do not collide. For multiple authenticated accounts, ensure each account is legitimately authorised to join the server.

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

Without a HyperMind broker, limits are **per worker process**. With HyperMind configured, all workers forward completions to the hub, which applies one global queue, cache, concurrency limit and daily/per-minute budget. Keep the OpenRouter key on the hub only and leave it blank on the workers.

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

1. Add full squad-level task allocation, formation planning and command arbitration. The shared blackboard and basic injured-ally rally are implemented; a strategic planner is not.
2. Add persistent cross-worker long-term memory and a shared learning store. Current observations are TTL-based, and the adaptive learner is worker-local.
3. Add fleet supervision, health monitoring, worker draining and deployment orchestration.
4. Run staged load tests on an authorised server, then benchmark CPU, RAM, network, chunk tracking, pathfinding cost and server MSPT/TPS before increasing fleet size.


A 1,000-bot target depends on server capacity, client connection costs, world/chunk tracking and pathfinding load. It cannot be guaranteed by code architecture alone.


## Shared HyperMind blackboard

The squad blackboard is a shared structured state, not a bot-to-bot chat room. Each bot periodically publishes its role, personality ID, position, dimension, health, food, current mode and nearest observed hostile. Other bots read that common snapshot. No internal bot-to-bot Minecraft chat messages are emitted.

- Same-process bots share one in-memory `SquadMind`.
- For separate worker processes, run `node src/hypermind-server.js` as a dedicated coordinator and set the same `HYPERMIND_URL` and `HYPERMIND_TOKEN` on every worker. Give each worker a **unique stable `WORKER_ID`**; do not rely on the default process ID across multiple hosts, because duplicate IDs can overwrite each other's bot observations.
- The hub only accepts authenticated JSON observations and completion requests. Stale records expire; payloads are bounded. It retains up to 2,048 bot records by default and returns spatially relevant records (within 96 blocks of any bot on the requesting worker), instead of broadcasting the entire fleet to every worker. It also owns the one global OpenRouter gateway: set OPENROUTER_API_KEY on the HyperMind host, configure HYPERMIND_URL and HYPERMIND_TOKEN on every worker, and leave worker API keys blank. Model requests from all workers are then cached, deduplicated, serialized (one concurrent request) and capped by the hub's shared daily/per-minute budget. The same hub can serialize all Kokoro jobs into one shared speech queue. Worker `/` status reports `brokered: true`; the HyperMind `/health` endpoint reports global model use, queue and active request counts.
- Use the same `ZYRO_SQUAD_ID` on workers that belong to the same squad. By default it is derived from the Minecraft host and port.
- The shared board is a common world model, not a central controller that overrides each bot's local pathfinder. It includes basic rescue awareness: Seraph, Vanguard, Bastion and companion roles can rally toward a nearby squad member whose reported health falls to 8 or below. The shared observation also carries the last observed hostile's coordinates, laying the groundwork for threat hand-off and later task allocation.

### Separate personalities

Each bot can set `personality` and `voice` inside `BOT_CONFIGS_JSON`. Role defaults exist for Vanguard, Bastion, Phantom, Tempest/Poseidon, Seraph, Artificer and companion. These profiles affect language, temperament and default Kokoro voice; the underlying squad state is shared.

### Free local voice output

1. Run Kokoro-FastAPI locally (CPU image): `docker run --rm -p 8880:8880 ghcr.io/remsky/kokoro-fastapi-cpu:latest`.
2. Build `voice-bridge/` with Gradle and install the jar on a Paper server that also has Simple Voice Chat installed.
3. Give the bridge a long random token. Keep its bind address on loopback, or expose it only through a private network / authenticated HTTPS reverse proxy.
4. In a multi-worker setup, set `ZYRO_VOICE_ENABLED=true` and `ZYRO_VOICE_MODE=voice` (or `both`) on each worker. On the HyperMind hub also set `ZYRO_VOICE_ENABLED=true`, `ZYRO_TTS_URL`, `ZYRO_TTS_MODEL`, `ZYRO_VOICE_BRIDGE_URL` (reachable from the hub) and `ZYRO_VOICE_BRIDGE_TOKEN`. Workers route speech jobs through the hub's shared queue. In a single-worker setup without HyperMind, set the TTS and bridge values directly on that worker.
5. Install Simple Voice Chat on the Paper server and on each client that should hear the bots. Open/forward its voice UDP port (default `24454`) in the server firewall/host panel. The bridge attaches the generated audio to the corresponding server-side bot entity, so its location and configured voice distance determine who hears it.

The TTS model runs locally and does not consume OpenRouter calls. Kokoro output is serialized through one small queue to avoid launching a synthesis request for every bot at once. Voice mode falls back to text chat if speech synthesis or delivery fails. When HyperMind is configured, workers send short speech requests to the hub and the hub owns one shared TTS queue; this prevents each worker from independently starting TTS jobs.

### Model choice and load budget

Keep `openrouter/free` as the fallback while evaluating models. For ordinary player chat, `nvidia/nemotron-3.5-lightning:free` is a sensible A/B candidate: it is a 30B mixture-of-experts model with about 3B active parameters, intended for high-throughput agentic workloads. The current ZYRO gateway uses OpenRouter's `/chat/completions` endpoint, so Lightning is the Nemotron option that fits the existing chat path. 

`nvidia/nemotron-3.5-decision-8b:free` is a separate **Decisions API** model, not a chat model: it returns typed probabilities for yes/no, option selection and rubric scoring through `/api/v1/decisions`. ZYRO does not yet implement that endpoint, so do not set it as `OPENROUTER_MODEL` in the current code; it needs a dedicated decision-client integration first. It could later be useful for occasional structured squad choices. Neither model automatically learns from a bot's experience simply because it is selected.

Recommended routing:
- no LLM for movement, food, retreat, navigation or routine survival;
- local adaptive policy and reusable skill routines for repeated behaviors;
- no LLM for routine control; occasional calls are reserved for player chat until a shared strategic planner is implemented;
- one short personality-conditioned reply for an actual player interaction;
- local TTS for speech after text has already been selected.

Do not fan one event out to every bot as a separate model request. The HyperMind hub is now the shared model endpoint and the worker fleet can nominate one global chat responder. A full squad-level strategic planner and automatic task allocation are still future work.

### Behavioral learning research direction

For human-like Minecraft control, OpenAI's Video PreTraining (VPT) work is a more direct reference: it learned from human Minecraft videos and outputs native input actions. It is not a drop-in Mineflayer module—the observation/action spaces differ—so the practical route is to train or distill a compact observation-to-action policy from MineRL/BASALT demonstrations, then expose it to Mineflayer as a local sidecar. Voyager is useful as a complementary skill-library idea: store tested multi-step routines and retrieve them instead of asking an LLM to rediscover them every time. The current adaptive learner remains a lightweight online action-value table, not a neural-network trainer.

This branch adds the blackboard, role personalities and voice bridge foundation. It does not yet implement centralized squad task allocation, cross-worker persistent long-term memory, neural-policy training, or a benchmarked large-fleet deployment.


### Fruit-fly connectome experiment

The project you are probably remembering is the [FruitFly Brain Mod](https://flyproject.io/minecraft), built around a real fruit-fly connectome. Its published page describes a Fabric 1.20.1 mod, one live fruit-fly brain of roughly 158,000 neurons, innate behaviors such as looming-threat escape, food seeking, sleep and simple learning, and a rough cost of one CPU core per brain. It says multiplayer has not been tested. That makes it an exciting *research controller*, but a poor default for every soldier: it is a fly brain, not a human-like survival policy, and it is not directly compatible with this Mineflayer 1.21.x player-bot backend. A safe experiment would isolate it in one or two research agents or use it to inspire a tiny reflex layer (looming danger, sensory salience, flee/approach bias), while the normal survival controller remains in charge of inventory, navigation, crafting and squad tactics. Check the project page's stated license and version before redistributing it in a pack.

For human-like Minecraft control, OpenAI's [Video PreTraining (VPT)](https://openai.com/index/vpt/) work is a more direct reference: it learned from human Minecraft videos and outputs native input actions. It is not a drop-in Mineflayer module—the observation/action spaces differ—so the practical route is to train or distill a compact observation-to-action policy from MineRL/BASALT demonstrations, then expose it to Mineflayer as a local sidecar.
