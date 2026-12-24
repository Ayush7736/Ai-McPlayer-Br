# ZYRO / Ai-McPlayer-Br — Claude Engineering Handoff

> Purpose: continue engineering the ZYRO Minecraft AI bot safely. Read this document and inspect the current branch before editing. Do not assume features described as goals already exist.

## 1. Repository and deployment context

- GitHub repository: `Ayush7736/Ai-McPlayer-Br`
- Main branch: `master`
- Current work branch: `zyro/ci-chat-fixes`
- This branch is based on PR #3's head commit and includes the PR #3 recovery-loop fix plus follow-up CI/chat changes.
- PR #3: https://github.com/Ayush7736/Ai-McPlayer-Br/pull/3
- Render service: `Ai-McPlayer-Br`
- Render URL: https://ai-mcplayer-br.onrender.com
- Minecraft server host configured by the owner: `lithium-ion.mcsh.gg`
- Server target version: Java Edition 1.21.11
- Bot username currently configured: `Liyro74`
- Owner username currently configured: `MrPikco74`
- Runtime: Node.js 22+ (Render logs have shown Node 22); repository CI currently uses Node 24.
- Hosting constraint: the owner prefers free/low-cost hosting and free model routes. Do not introduce paid services or recurring costs without explicit approval.

Never put API keys, Minecraft passwords, tokens, or other secrets in source code, commits, issue comments, or this document. Secrets belong only in Render environment variables.

## 2. Important repository structure

This repository is a Mineflayer source tree with a separate ZYRO application nested inside it.

### Root project
The root package identifies itself as Mineflayer 4.37.1. It contains Mineflayer's own library, external Minecraft-version integration tests, and root CI.

Important files:
- `lib/plugins/game.js`: processes Minecraft login/respawn/game-state packets and maintains `bot.game`.
- `test/externalTests/plugins/testCommon.js`: common setup helpers used by the external server integration tests.
- `lib/version.js`: supported/tested Minecraft versions.
- `.github/workflows/ci.yml`: root lint and Minecraft version matrix.
- Root `package.json`: Mineflayer scripts, including StandardJS lint.

### ZYRO application
- `backend/src/index.js`: Render entrypoint, Mineflayer connection, reconnect supervisor, movement/follow/roam loop, chat/LLM integration, health endpoint.
- `backend/src/zyro/neural-policy.js`: small online neural policy used only to select among navigation-recovery actions.
- `backend/test/neural-policy.test.js`: policy persistence/update test.
- `backend/package.json`: separate Node application package.

Do not confuse the root Mineflayer library tests with the ZYRO backend tests. They test different layers.

## 3. Existing ZYRO behavior — what is actually implemented

The current backend creates **one Mineflayer client**. It is not currently a 12-agent system.

Evidence in `backend/src/index.js`:
- One global `bot` variable.
- One `connectBot()` function.
- One call to `mineflayer.createBot(...)`.
- One `BOT_NAME` value, sourced from `MC_USERNAME` or `BOT_NAME`.
- One set of movement state variables such as `currentMode`, `currentAction`, `manualFollowUsername`, and `lastPosition`.

Current capabilities:
- Connects to the configured Minecraft server using SRV lookup and IPv4 socket setup.
- Reconnects after disconnects with exponential backoff and jitter.
- Uses Mineflayer Pathfinder for follow/roam/escape behavior.
- Supports simple chat commands such as `follow me`, `stop`, `inventory`, and owner-only item dropping.
- Sends ordinary chat messages to OpenRouter for LLM-generated replies.
- Tracks basic world context (health, food, nearest hostile).
- Uses a tiny 6-input → 8-hidden → 3-output online MLP to choose between three stuck-recovery actions.
- Persists that policy to `data/zyro-neural-policy.json` when the filesystem allows it.
- Exposes a JSON status endpoint at `/`.

Important limitation: the neural policy is **not** a pretrained Minecraft brain, general reinforcement-learning agent, combat AI, or shared multi-agent mind. It only learns a narrow recovery-action preference from rewards.

Render's ordinary ephemeral filesystem may lose the policy file on restart/redeploy. Durable learning needs a persistent disk or external database; do not claim learning is durable unless persistence is verified.

## 4. PR #3 recovery-loop fix

PR #3 ("Stop ZYRO follow loop from cancelling recovery") addresses a real movement bug:
- The one-second `think()` loop could overwrite a recovery waypoint with the normal follow goal.
- A short recovery grace period now protects an active recovery waypoint.
- The stuck detector now avoids treating a bot as stuck when it is already close to the owner.
- OpenRouter 401 errors are identified explicitly.

Preserve this behavior when changing movement logic. Do not reintroduce a follow-goal overwrite during active recovery. Add tests around recovery state transitions if practical.

## 5. CI failures investigated and fixes added on this branch

The previous PR #3 run showed:
- Root StandardJS lint failed because the standalone backend files used a different formatting style.
- Some Minecraft external tests timed out waiting for `game_state_change`.
- Minecraft 1.19 external tests timed out waiting for inventory `updateSlot`.

### 5.1 Modern game-mode normalization

Root cause in `lib/plugins/game.js`:
- On protocol versions using `spawnRespawnWorldDataField`, `packet.gamemode` was copied directly into `bot.game.gameMode`.
- On modern protocol versions this value can be numeric.
- Test helpers compare `bot.game.gameMode` with strings such as `'creative'` and `'survival'`.
- When the server starts in Creative, a numeric value such as `1` fails the string comparison. The test helper then sends a redundant `gamemode creative` command.
- A redundant gamemode command may not produce a state-change packet because the mode did not actually change, so the test waits until its timeout.

Change currently made on this branch:
- Normalize numeric modern values through `parseGameMode()`.
- Preserve an already-string value rather than passing it to the numeric parser.

Verify this against every supported modern protocol shape. Do not assume the exact packet field type without checking protocol data and tests.

### 5.2 Inventory test listener race

Root cause in `test/externalTests/plugins/testCommon.js`:
- `clearInventory()` sent `/give @a stone 1` before registering its `updateSlot` listener.
- If the server response arrived quickly, the event could fire before the listener existed.
- The test then waited 10 seconds for an event that had already happened.

Change currently made on this branch:
- Register the `updateSlot` promise first.
- Send the `/give` command second.
- Await the already-registered promise.

Verify this fixes the 1.19 inventory timeout without masking genuine inventory update failures.

### 5.3 Lint boundary between root Mineflayer and backend

The root package is Mineflayer and its StandardJS lint was recursively picking up the separate ZYRO application, which had been written with semicolons/double quotes and a different formatting style.

Changes currently made:
- Added root `.eslintignore` entry for `backend/**`.
- Added `backend` package script `lint` that runs `node --check` on the backend entrypoint, neural policy, and policy test.
- Added a root CI step to run `npm --prefix backend run lint`.

This separates root Mineflayer style lint from backend syntax validation. It does **not** mean the backend has a full independent style linter. If adding one, configure and run it deliberately; do not silently remove lint coverage or claim formatting has been checked when it has not.

## 6. "Brain lag" chat replies — diagnosis and changes

The old `generateAIReply()` catch block returned the literal string `"brain lag"` for almost every error other than HTTP 401. Therefore "brain lag" was not a personality response or evidence that the model was thinking; it was a generic error fallback.

Likely underlying causes include:
- OpenRouter free-provider capacity/rate limits (often HTTP 429).
- Provider/server errors (HTTP 5xx).
- Network timeout or connection reset.
- Invalid/revoked API key (HTTP 401; earlier Render logs showed `401 User not found`).
- Model/provider route unavailable (potentially HTTP 404 or other provider error).

Changes currently made in `backend/src/index.js`:
- OpenAI SDK request timeout is configurable through `OPENROUTER_TIMEOUT_MS` (default 25000 ms, minimum 8000 ms).
- SDK retries are limited to one retry.
- Optional fallback model is supported through `OPENROUTER_FALLBACK_MODEL`.
- A fallback is attempted for rate limits, provider/server failures, and common network timeout/reset codes.
- The literal generic `brain lag` reply has been replaced with cause-specific user-facing messages.
- Logs now include status, code, and a bounded error message, never the API key.
- The health endpoint now exposes selected model, fallback configuration, last error, and last successful chat time.

Current default primary model remains:
`liquid/lfm-2.5-1.2b-instruct:free`

Important:
- Do not promise a free model will always be available. Free routes can be congested or unavailable.
- Configure `OPENROUTER_FALLBACK_MODEL` in Render only after selecting a model that is actually available to this account.
- Never ask the owner to paste their key into chat. They should update it directly in Render environment variables.
- Earlier logs showed 401 authentication failure. If 401 persists, changing model names will not fix the key; replace the key in Render.
- Test normal replies, rate-limit errors, timeouts, invalid-key behavior, fallback success, and fallback failure.
- Consider adding request deduplication/concurrency limits if multiple agents are later introduced.

Relevant Render environment variable names (values must remain private):
- `MC_HOST`
- `MC_PORT`
- `MC_USERNAME`
- `MC_VERSION` (currently 1.21.11)
- `MC_PASSWORD` (only if the server's auth plugin requires it)
- `OWNER_USERNAME`
- `OPENROUTER_API_KEY`
- `OPENROUTER_MODEL` (optional override)
- `OPENROUTER_FALLBACK_MODEL` (optional fallback)
- `OPENROUTER_TIMEOUT_MS` (optional timeout)
- `LEARNING_FILE` (optional policy path)

## 7. Why there is one bot instead of twelve

There is one because the current application was built as a single-client prototype. It has one global client reference and one username setting. It does not yet contain a bot registry, per-agent state, a coordinator, or a shared HyperMind.

The desired future direction is a **12-agent Minecraft squad**:
- 12 separately connected Minecraft player agents.
- Each agent has its own identity, role, personality, inventory, health, position, pathfinder, and local action state.
- A shared HyperMind/coordinator provides common knowledge, squad goals, tactical state, and coordination.
- Agents should still have individual local autonomy; a single shared LLM call should not be required for every movement tick.
- Agents need communication through a structured internal event/message bus. They should not need to type Minecraft chat to communicate with one another.
- Optional text-to-speech/proximity voice integration can be a later layer, not a prerequisite for core navigation.

Do not simply duplicate the current `bot` variable twelve times. A safe design should introduce:
1. A `BotManager` that owns and supervises N agent instances.
2. A `BotAgent` class with isolated Mineflayer client, pathfinder, connection lifecycle, state, command handler, role, personality, and per-agent cooldowns.
3. A `SquadCoordinator` / shared HyperMind with a typed event bus and shared world/mission memory.
4. A scheduler that rate-limits expensive LLM requests and distributes tasks.
5. Per-agent health/status reporting and independent reconnect behavior.
6. Configurable squad size, with a default of 1 for safe rollout and a target configuration of 12 after validation.
7. Graceful shutdown of every client and persistence of shared learning state.

### Critical requirements before 12 real connections

- Each online-mode Java player needs a valid, distinct authenticated account/session. One account cannot be used as twelve simultaneous player identities.
- On offline-mode servers, distinct usernames may be possible, but server rules/auth plugins and account protections still apply.
- Confirm the server permits 12 simultaneous connections and has enough player slots/resources.
- Confirm Render plan/network limits can sustain twelve long-lived TCP connections and the server host does not rate-limit or ban them.
- Do not store twelve plaintext passwords in code. Prefer supported Microsoft auth profiles/session storage or a secure secret-management approach.
- Add a staged rollout: 1 bot → 2 bots → 4 bots → 8 bots → 12 bots. Do not enable 12 by default until load and reconnect tests pass.
- The owner has not yet supplied/confirmed twelve distinct account identities. Do not invent them or silently reuse the same credentials.

## 8. Desired engineering roadmap

### Phase A — Stabilize current single bot
- Verify all changes on this branch and rerun CI.
- Confirm bot connects to Java 1.21.11 and follows reliably in a live world.
- Test follow behavior at short and long distances, owner leaving render distance, obstacles, caves, stairs, water, death/respawn, server restart, and Render redeploy.
- Confirm recovery waypoint is not overwritten by the normal think loop.
- Confirm health endpoint correctly reports Minecraft state and chat provider state.
- Add unit tests for error classification and fallback behavior.
- Confirm policy save/load behavior; document ephemeral filesystem limitations.

### Phase B — Reliable chat
- Keep chat model calls out of the 1-second movement loop.
- Add bounded concurrency, per-player cooldowns, request timeout, fallback model, and structured error diagnostics.
- Preserve concise companion-style responses without falsely claiming actions.
- Add short conversation context only if memory size/cost is bounded.
- Avoid sending sensitive server data or credentials to the LLM.

### Phase C — Multi-agent architecture
- Refactor single global `bot` state into independent agent instances.
- Implement a manager and shared coordinator.
- Add 12 configurable roles/personality profiles only after the runtime architecture works.
- Use event-based coordination for sightings, threats, positions, task assignment, regrouping, and emergency requests.
- Prevent duplicated decisions and conflicting goals between agents.
- Persist shared squad memory safely and atomically.

### Phase D — Voice
- Only after multi-agent movement/coordination is stable, integrate speech-to-text/text-to-speech and the server's proximity voice plugin.
- Verify the plugin's actual protocol/API and license before implementing integration.
- Internal agent-to-agent communication must work even if voice is disabled.

## 9. Required validation commands

At repository root:
```bash
npm install
npm run lint
```

Backend syntax and unit tests:
```bash
npm --prefix backend run lint
npm --prefix backend install
npm --prefix backend test
```

Minecraft external integration tests use the root project's Mocha suite and CI version matrix. Run targeted versions with the existing root scripts, following the workflow's pattern:
```bash
npm run mocha_test -- --retries 3 -g "1.21.8v"
npm run mocha_test -- --retries 3 -g "1.21.11v"
npm run mocha_test -- --retries 3 -g "1.19v"
```

Do not mark a fix complete merely because code compiles. Report exactly which commands/checks passed, which were not run, and which require a live server.

## 10. Instructions to Claude

1. Inspect the current branch and the actual diff before editing.
2. Preserve the PR #3 recovery fix.
3. Verify the game-mode normalization against actual packet structures and all relevant version tests.
4. Verify the inventory event ordering fix against the failing 1.19 integration test.
5. Review the chat error-handling changes; ensure errors are correctly classified and fallback is not attempted for invalid credentials.
6. Add automated tests for the fixes rather than just increasing timeouts.
7. Do not "fix" failing tests by skipping versions, disabling tests, weakening assertions, or blindly extending timeouts.
8. Do not claim the 12-agent system exists until the manager, independent accounts, coordination, and staged load tests are implemented.
9. Keep secrets out of Git and chat.
10. Open a focused PR with a clear summary, changed files, test evidence, known limitations, and Render environment-variable changes required.
