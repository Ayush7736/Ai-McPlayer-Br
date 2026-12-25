# Liyro AI Companion — Pluginless Cross-Server Safety

**Brand:** Liyro AI Companion · **Operator:** Aero · **Minecraft agent:** Liyro (Liyro74).

## No server plugin required

This edition uses Mineflayer's client-side API only. It does not require Paper, Bukkit, Spigot, Fabric, Forge, NeoForge, a server plugin, server commands, a webhook or a shared tracker token. It is designed for Minecraft Java servers that accept Mineflayer clients and permit the requested actions.

Apply the integration from the repository root:

```bash
node scripts/apply-pluginless-safety.mjs .
cd backend
npm test
npm run lint
```

No new npm package is required. Existing Minecraft connection and OpenRouter Render variables remain unchanged. Optional safety ledger path: WORLD_SAFETY_FILE=data/liyro-world-safety.json. Remove WORLD_EVENT_TOKEN if it was only used by the previous Paper tracker.

## Critical limitation: block provenance

An unmodified Minecraft server does not tell a normal client who placed every arbitrary block. Mineflayer can observe block updates and identify blocks Liyro herself placed, but it cannot prove who placed an old block or a block placed by another player. Therefore this is cross-server compatible **best-effort safety**, not a flawless provenance detector. No LLM or visual classifier can reconstruct missing server history with certainty.

The pluginless classifier:
- Never treats chests, shulkers, furnaces, signs, doors, beds, redstone, lights and other sensitive blocks as generic resource targets.
- Tracks Liyro's own placements and temporarily distrusts blocks appearing during nearby player activity.
- Skips resource candidates near construction materials, utility blocks and obvious build signals.
- Mines only a fixed resource allow-list when the local neighborhood looks geological.
- Supports optional owner-marked protected zones and preferred mining areas. Mining hints do not override protection.
- Rechecks the block before digging and verifies the expected drop in inventory.
- Stops when evidence is insufficient instead of guessing.

A large stone build without obvious markers can still resemble natural terrain. Mark important bases with "Protect my base 40" (or an appropriate radius). The command is optional, but strongly recommended on unfamiliar servers.

## Shulker retrieval

A vanilla client cannot prove who placed a shulker. An explicit owner request such as "Bring my purple shulker here" authorizes only one uniquely identified matching box. If multiple boxes are similarly close, Liyro asks which one. She rechecks the exact coordinates, breaks only that box, collects it and returns it to the owner when visible. This does not grant permission to break surrounding blocks. The action relies on the owner's explicit authorization; do not use it to take another player's container without permission.

## Example commands

- "Go get some stone" — search for stone passing the terrain classifier; requires Silk Touch to collect stone itself.
- "Get me 32 cobblestone" — mine eligible stone with a non-Silk-Touch pickaxe.
- "Get 16 iron" — search for iron ore.
- "Bring my purple shulker here" — retrieve one matching box.
- "Protect my base 40" — mark a protected area.
- "Mark this a mining area 32" — add a preferred mining hint, not an unconditional permission.
- "Stop mining" — cancel the active task.

Casual statements, jokes and roleplay must not trigger actions. The LLM only returns validated allow-listed intents; it never receives arbitrary command execution.

## Compatibility and remaining limits

Works without knowing whether the server is Vanilla, Paper/Spigot, Fabric, Forge or NeoForge, provided its protocol and permissions are compatible with the installed Mineflayer version. Anti-bot systems, claim plugins, anti-cheat, custom blocks, modified protocols and server rules can still reject actions. Modded resources require an explicit allow-list addition and testing.

The safety ledger is saved on the backend filesystem. If Render uses an ephemeral filesystem, protected zones may be lost on restart/redeploy; re-mark them or later migrate this state to durable shared memory.

## Validation

Run npm test and npm run lint, then test on a disposable world. Include an old stone build, a chest, lights, a natural cave and several shulkers. Confirm suspicious stone is skipped, natural stone can be gathered, stop cancels promptly, and only the selected shulker is broken. Repeat for each server software/version. Do not call the classifier flawless without server-specific testing.

## References

- Mineflayer API: https://github.com/PrismarineJS/mineflayer/blob/master/docs/api.md
- Mineflayer Pathfinder: https://github.com/PrismarineJS/mineflayer-pathfinder (set Movements.canDig=false so ordinary navigation never digs).
