# ZYRO scalable + adaptive bot framework

This branch adds a modular foundation under `backend/src/zyro/`. It is deliberately separate from the current bot bootstrap so existing behaviour is not silently replaced.

## Design for large fleets

**Do not create one LLM agent per bot.** Mineflayer movement, perception and routine decisions remain local. Group bots into squads (suggested 8–16 bots); a squad leader receives objectives and shares compact state. The LLM is only consulted for exceptional/high-level decisions, never for every tick or every bot.

Recommended process layout:

- Fleet manager: assigns bot IDs, roles, squad membership and reconnect budgets.
- Worker process: owns a bounded number of Mineflayer connections and local controllers.
- Squad coordinator: broadcasts compact objective/state messages.
- Local bot loop: deterministic survival/pathfinding/combat policy.
- Shared AI gateway: queues, deduplicates, caches and rate-limits high-level reasoning.

A single process is not a credible 1,000-connection target. Scale workers horizontally and load-test connection counts in stages. Server tick rate, network, chunk tracking and pathfinding CPU are likely to become bottlenecks before LLM inference.

## OpenRouter usage

Set:

```env
OPENROUTER_API_KEY=...
OPENROUTER_MODEL=openrouter/free
AI_DAILY_LIMIT=35
AI_PER_MINUTE_LIMIT=12
```

Create **one** `AIGateway` per worker and inject it into squad leaders. The default 35/day is intentionally below OpenRouter's published free-model cap of 50/day for accounts below the higher allowance. Free-model availability and provider capacity can vary. A returned `null` means the bot must continue with local policy.

The gateway includes in-flight deduplication, short TTL caching, a serial queue, minute/day caps, request timeout and cooldown after rate-limit/provider failures. For multiple worker processes, these limits are process-local: use a single gateway service or shared Redis/DB quota if workers share one OpenRouter key. Never expose the key to Minecraft clients.

## Adaptive learning

`AdaptiveBrain` is a local contextual action-value learner. It stores a compact state (role, situation, health/food bands, nearby threats, terrain), chooses among permitted actions, and updates values from outcomes. Record a negative reward for avoidable falls, getting stuck, losing a target, or entering a dangerous situation; reward safe navigation, successful objective completion and efficient resource use.

This is not a foundation model training itself. It is online policy adaptation with a small persistent memory. Keep safety constraints outside the learner: it may rank valid actions but must never invent or bypass server rules.

## Natural movement

`HumanizedMovement` adds varied look corrections and non-constant sprint decisions while leaving route planning to Mineflayer Pathfinder. Integrate it once per bot after bot creation:

```js
import { HumanizedMovement } from "./zyro/index.js";
const naturalMovement = new HumanizedMovement(bot);
naturalMovement.start();
bot.once("end", () => naturalMovement.stop());
```

This is a starting layer, not a human-client emulator. Tune it against the server version and disable any behaviour disallowed by the server.

## Integration example

```js
import { AIGateway, AdaptiveBrain } from "./zyro/index.js";

const aiGateway = new AIGateway(); // one per worker, not one per bot
const brain = await new AdaptiveBrain().load();

// In a squad-level event handler, not a 50ms/3s per-bot loop:
const suggestion = await aiGateway.complete({
  key: "squad-1:objective:fortify",
  system: "Choose one valid high-level squad objective. Return only the objective ID.",
  user: JSON.stringify({ squad: 1, situation: "under pressure", options: ["hold", "retreat", "regroup"] }),
  maxTokens: 24,
});
const action = brain.chooseAction(
  { role: "vanguard", situation: "under-pressure", health: 15, food: 18, nearbyThreats: 2 },
  ["hold", "retreat", "regroup"]
);
// Validate any LLM suggestion against the same allow-list before execution.
```

## Current status / limitations

- These modules are added but **not yet wired into the existing backend entrypoint**.
- Fleet orchestration, squad messaging, reconnect/backpressure management and shared cross-process quotas remain the next integration phase.
- Validate Mineflayer API compatibility and run unit/integration tests before deployment.
- Test only on servers you own or are authorised to automate.
