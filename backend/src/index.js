import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import mineflayer from "mineflayer";
import pkg from "mineflayer-pathfinder";
import minecraftData from "minecraft-data";
import { AIGateway, AdaptiveBrain, HumanizedMovement } from "./zyro/index.js";
import { SquadMind, HyperMindClient } from "./zyro/squad-mind.js";
import { resolvePersonality, buildPersonalityPrompt } from "./zyro/personality.js";
import { VoiceOutput } from "./zyro/voice-output.js";

dotenv.config();

const { pathfinder, Movements, goals } = pkg;
const PORT = Number(process.env.PORT || 3000);
const BOT_NAME = process.env.BOT_NAME || "Liyro74";
const DEFAULT_OWNER = process.env.OWNER_USERNAME || "MrZyro74";
const MAX_BOTS_PER_WORKER = Math.max(1, Math.min(32, Number(process.env.MAX_BOTS_PER_WORKER) || 12));
const CONNECT_STAGGER_MS = Math.max(250, Number(process.env.BOT_CONNECT_STAGGER_MS) || 1500);
const MAIN_LOOP_MS = Math.max(1000, Number(process.env.BOT_THINK_INTERVAL_MS) || 2500);
const AI_CHAT_COOLDOWN_MS = Math.max(1000, Number(process.env.AI_CHAT_COOLDOWN_MS) || 12000);

function readBotConfigs() {
  if (process.env.BOT_CONFIGS_JSON) {
    let parsed;
    try {
      parsed = JSON.parse(process.env.BOT_CONFIGS_JSON);
    } catch {
      throw new Error("BOT_CONFIGS_JSON must be valid JSON.");
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("BOT_CONFIGS_JSON must be a non-empty array.");
    }
    return parsed.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new Error("Each BOT_CONFIGS_JSON entry must be an object.");
      }
      return ({
      id: String(item.id || "bot-" + (index + 1)),
      host: item.host || process.env.MC_HOST,
      port: Number(item.port || process.env.MC_PORT || 25565),
      username: item.username,
      version: item.version || process.env.MC_VERSION || false,
      auth: item.auth || process.env.MC_AUTH,
      password: item.password || process.env.MC_PASSWORD,
      role: item.role || process.env.BOT_ROLE || "companion",
      owner: item.owner || DEFAULT_OWNER,
      profilesFolder: item.profilesFolder || process.env.MC_PROFILES_FOLDER,
      chatEnabled: item.chatEnabled === true ||
        (item.chatEnabled !== false && index === 0 && process.env.BOT_CHAT_RESPONDER === "true"),
      personality: item.personality || process.env.BOT_PERSONALITY || "",
      voice: item.voice || "",
      squadId: item.squadId || process.env.ZYRO_SQUAD_ID || ((item.host || process.env.MC_HOST) + ":" + Number(item.port || process.env.MC_PORT || 25565)),
      });
    });
  }

  return [{
    id: process.env.BOT_ID || "primary",
    host: process.env.MC_HOST,
    port: Number(process.env.MC_PORT || 25565),
    username: process.env.MC_USERNAME || BOT_NAME,
    version: process.env.MC_VERSION || false,
    auth: process.env.MC_AUTH,
    password: process.env.MC_PASSWORD,
    role: process.env.BOT_ROLE || "companion",
    owner: DEFAULT_OWNER,
    profilesFolder: process.env.MC_PROFILES_FOLDER,
    chatEnabled: true,
    personality: process.env.BOT_PERSONALITY || "",
    voice: process.env.BOT_VOICE || "",
    squadId: process.env.ZYRO_SQUAD_ID || (process.env.MC_HOST + ":" + Number(process.env.MC_PORT || 25565)),
  }];
}

const botConfigs = readBotConfigs();
if (botConfigs.length > MAX_BOTS_PER_WORKER) {
  throw new Error(
    "This worker is configured for " + botConfigs.length +
    " bots, exceeding MAX_BOTS_PER_WORKER=" + MAX_BOTS_PER_WORKER +
    ". Split the fleet across workers."
  );
}
const botIds = new Set();
const botUsernames = new Set();
for (const config of botConfigs) {
  if (typeof config.host !== "string" || !config.host.trim() || typeof config.username !== "string" || !config.username.trim()) {
    throw new Error("Each bot config requires host and username (bot id: " + config.id + ").");
  }
  if (botIds.has(config.id)) throw new Error("Duplicate bot id: " + config.id);
  if (botUsernames.has(config.username.toLowerCase())) {
    throw new Error("Duplicate Minecraft username in this worker: " + config.username);
  }
  botIds.add(config.id);
  botUsernames.add(config.username.toLowerCase());
}

// One shared gateway and one shared role-aware learner per worker process.
const aiGateway = new AIGateway();
const brain = await new AdaptiveBrain({
  file: process.env.LEARNING_FILE ||
    "data/zyro-learning-" + (process.env.WORKER_ID || process.pid) + ".json",
  exploration: Number(process.env.LEARNING_EXPLORATION || 0.08),
}).load();

const squadMind = new SquadMind({ ttlMs: Number(process.env.HYPERMIND_TTL_MS || 30_000) });
const hyperMind = new HyperMindClient({ mind: squadMind });
hyperMind.start();
const voiceOutput = new VoiceOutput();
const workerId = process.env.WORKER_ID || String(process.pid);

const runtimes = [];
let shuttingDown = false;

function createBotRuntime(config) {
  const personality = resolvePersonality(config.role, config.personality);
  let bot;
  let movementReady = false;
  let naturalMovement;
  let roamTarget = null;
  let currentMode = "idle";
  let currentAction = "idle";
  let currentLearningState = null;
  let manualFollowUsername = null;
  let lastPosition = null;
  let lastProgressAt = Date.now();
  let lastAIChatAt = new Map();
  let lastServerAuthAt = 0;
  let thinkTimer;
  let reconnectTimer;
  let reconnectAttempts = 0;
  let stopped = false;
  let lastThreatKey = "";
  const hostileMobs = new Set([
    "Zombie", "Skeleton", "Spider", "Creeper", "Witch",
    "Pillager", "Vindicator", "Drowned", "Husk", "Stray",
  ]);

  function safeChat(message) {
    const text = String(message).trim().slice(0, 180);
    if (!text || !bot?.entity) return;
    const sendText = () => { try { bot.chat(text); } catch {} };
    const mode = voiceOutput.mode;
    if (!voiceOutput.isEnabled() || mode === "text" || mode === "both") sendText();
    if (voiceOutput.isEnabled() && mode !== "text") {
      void voiceOutput.speak({ botUsername: bot.username, text, voice: config.voice || personality.voice })
        .then((spoken) => { if (!spoken && mode === "voice") sendText(); });
    }
  }

  function distanceTo(entity) {
    return bot.entity.position.distanceTo(entity.position);
  }

  function findNearestHostile() {
    return bot.nearestEntity((entity) =>
      Boolean(entity?.mobType && hostileMobs.has(entity.mobType))
    );
  }

  function perceiveWorld() {
    if (!bot?.entity) {
      return { health: bot?.health ?? 20, food: bot?.food ?? 20, nearbyPlayers: [], hostile: null };
    }
    const nearbyPlayers = Object.values(bot.players)
      .filter((player) => player.entity && player.username !== bot.username)
      .map((player) => ({ username: player.username, distance: distanceTo(player.entity) }))
      .filter((player) => Number.isFinite(player.distance))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, 8);
    const hostile = findNearestHostile();
    return {
      health: bot.health ?? 20,
      food: bot.food ?? 20,
      nearbyPlayers,
      hostile: hostile ? {
        type: hostile.mobType,
        distance: distanceTo(hostile),
        position: {
          x: hostile.position.x,
          y: hostile.position.y,
          z: hostile.position.z,
        },
      } : null,
    };
  }

  function learningState(world, situation) {
    const below = bot?.entity ? bot.blockAt(bot.entity.position.offset(0, -1, 0)) : null;
    return {
      role: config.role,
      situation,
      health: world.health,
      food: world.food,
      nearbyThreats: world.hostile && world.hostile.distance < 10 ? 1 : 0,
      terrain: below?.name || "unknown",
    };
  }

  function setMode(mode, action) {
    currentMode = mode;
    currentAction = action;
    if (mode === "idle" || mode === "dead") currentLearningState = null;
  }

  function setGoal(goal, mode, action, dynamic = false) {
    if (currentMode === mode) return;
    bot.pathfinder.setGoal(goal, dynamic);
    lastProgressAt = Date.now();
    if (bot.entity) lastPosition = bot.entity.position.clone();
    setMode(mode, action);
    const situation = mode.startsWith("escape:") ? "close-threat" :
      mode === "roam" ? "navigation" : "following";
    currentLearningState = learningState(perceiveWorld(), situation);
  }

  function randomRoamTarget() {
    const origin = bot.entity.position;
    const radius = 7 + Math.floor(Math.random() * 15);
    const angle = Math.random() * Math.PI * 2;
    const x = Math.floor(origin.x + Math.cos(angle) * radius);
    const z = Math.floor(origin.z + Math.sin(angle) * radius);
    const y = Math.floor(origin.y);
    const support = bot.blockAt(origin.offset(x - origin.x, y - 1 - origin.y, z - origin.z));
    if (!support || support.boundingBox === "empty") return null;
    return { x, y, z };
  }

  function autonomousRoam() {
    if (!movementReady || !bot.entity) return;
    const reached = roamTarget && bot.entity.position.distanceTo(roamTarget) < 2.5;
    if (!roamTarget || reached || currentMode !== "roam") {
      roamTarget = randomRoamTarget();
    }
    if (!roamTarget) return;
    setGoal(new goals.GoalNear(roamTarget.x, roamTarget.y, roamTarget.z, 2), "roam", "wander");
  }

  function escapeThreat(hostile, world) {
    if (!hostile || !bot.entity) return;
    const state = learningState(world, "close-threat");
    const action = brain.chooseAction(state, ["retreat", "evade"]);
    const dx = bot.entity.position.x - hostile.position.x;
    const dz = bot.entity.position.z - hostile.position.z;
    const length = Math.hypot(dx, dz) || 1;
    const distance = action === "retreat" ? 9 : 6;
    const tx = Math.floor(bot.entity.position.x + (dx / length) * distance + (Math.random() - 0.5) * 3);
    const tz = Math.floor(bot.entity.position.z + (dz / length) * distance + (Math.random() - 0.5) * 3);
    setGoal(
      new goals.GoalNear(tx, Math.floor(bot.entity.position.y), tz, 2),
      "escape:" + (hostile.id ?? hostile.mobType),
      action
    );
    const threatKey = hostile.id ? String(hostile.id) : hostile.mobType;
    if (threatKey !== lastThreatKey) {
      lastThreatKey = threatKey;
      if (Math.random() < 0.25) safeChat("backing off");
    }
  }

  function checkProgress() {
    if (!bot?.entity) return;
    const pos = bot.entity.position;
    if (!lastPosition || pos.distanceTo(lastPosition) > 0.45) {
      lastPosition = pos.clone();
      lastProgressAt = Date.now();
      return;
    }
    const needsProgress = currentMode === "roam" ||
      currentMode.startsWith("escape:") ||
      currentMode.startsWith("assist-ally:");
    if (needsProgress && Date.now() - lastProgressAt > 10_000) {
      brain.learnFromMistake(
        currentLearningState || learningState(perceiveWorld(), "navigation"),
        currentAction,
        0.8
      );
      bot.pathfinder.setGoal(null);
      setMode("idle", "stuck-recovery");
      roamTarget = null;
      lastProgressAt = Date.now();
    }
  }

  function runLocalDecision() {
    if (!bot?.entity || !movementReady) return;
    const world = perceiveWorld();
    const position = bot.entity.position;
    squadMind.observe({
      workerId,
      squadId: config.squadId,
      botId: config.id,
      username: bot.username,
      role: config.role,
      personality: personality.id,
      position: { x: position.x, y: position.y, z: position.z, dimension: bot.game?.dimension || "unknown" },
      health: world.health,
      food: world.food,
      mode: currentMode,
      threat: world.hostile,
    });
    const hostile = findNearestHostile();
    if (hostile && distanceTo(hostile) < 6) {
      escapeThreat(hostile, world);
      return;
    }
    lastThreatKey = "";

    // The shared blackboard gives support roles a common rescue signal without bot-to-bot chat.
    const role = String(config.role || "companion").toLowerCase();
    if (["seraph", "vanguard", "companion", "bastion"].includes(role) && world.health > 6) {
      const dimension = bot.game?.dimension || "unknown";
      const criticalAlly = squadMind.snapshot({
        squadId: config.squadId,
        excludeBotId: config.id,
        limit: 128,
      }).members
        .filter((member) =>
          member.position &&
          member.position.dimension === dimension &&
          member.health <= 8 &&
          member.mode !== "dead"
        )
        .map((member) => ({
          member,
          distance: position.distanceTo({
            x: member.position.x,
            y: member.position.y,
            z: member.position.z,
          }),
        }))
        .filter((entry) => entry.distance > 4 && entry.distance <= 32)
        .sort((a, b) => a.member.health - b.member.health || a.distance - b.distance)[0];

      if (criticalAlly) {
        const ally = criticalAlly.member;
        setGoal(
          new goals.GoalNear(ally.position.x, ally.position.y, ally.position.z, 3),
          "assist-ally:" + ally.botId,
          "rally-to-ally",
          true
        );
        return;
      }
    }

    if (manualFollowUsername) {
      const manualTarget = bot.players[manualFollowUsername];
      if (manualTarget?.entity) {
        setGoal(new goals.GoalFollow(manualTarget.entity, 3), "follow-player:" + manualFollowUsername, "follow", true);
        return;
      }
      manualFollowUsername = null;
    }

    const owner = bot.players[config.owner];
    if (owner?.entity && distanceTo(owner.entity) < 48) {
      setGoal(new goals.GoalFollow(owner.entity, 3), "follow-owner", "follow", true);
      return;
    }
    autonomousRoam();
  }

  function scheduleThink() {
    if (stopped || shuttingDown) return;
    try {
      checkProgress();
      runLocalDecision();
    } catch (error) {
      console.error("[ZYRO]", config.id, "local decision error:", error.message);
    }
    thinkTimer = setTimeout(
      scheduleThink,
      MAIN_LOOP_MS + Math.floor(Math.random() * 500)
    );
  }

  async function generateAIReply(username, message) {
    const response = await aiGateway.complete({
      key: "companion-chat:" + config.id + ":" + username.toLowerCase() + ":" + message.trim().toLowerCase(),
      system: buildPersonalityPrompt(config.username || BOT_NAME, config.role, personality),
      user: JSON.stringify({
        player: username,
        message,
        world: perceiveWorld(),
        squad: squadMind.snapshot({ squadId: config.squadId, excludeBotId: config.id, limit: 8 }).members,
      }),
      maxTokens: 90,
      temperature: 0.65,
    });
    return response || "hmm, give me a sec";
  }

  function onSpawn() {
    console.log("[ZYRO]", config.id, "spawned as", bot.username, "version", bot.version);
    reconnectAttempts = 0;
    currentMode = "idle";
    currentAction = "idle";
    currentLearningState = null;
    manualFollowUsername = null;
    roamTarget = null;
    const movements = new Movements(bot, minecraftData(bot.version));
    movements.canDig = false;
    movements.allowParkour = true;
    movements.allowSprinting = true;
    movements.allow1by1towers = false;
    bot.pathfinder.setMovements(movements);

    naturalMovement = new HumanizedMovement(bot, {
      minPauseMs: 250,
      maxPauseMs: 850,
    });
    naturalMovement.start();
    movementReady = true;
    lastPosition = bot.entity.position.clone();
    lastProgressAt = Date.now();
    scheduleThink();
  }

  function attachBotEvents() {
    bot.once("spawn", onSpawn);

    bot.on("messagestr", (message) => {
      if (!config.password) return;
      const msg = message.toLowerCase();
      const now = Date.now();
      if (now - lastServerAuthAt < 8_000) return;
      if (msg.includes("/register")) {
        lastServerAuthAt = now;
        setTimeout(() => safeChat("/register " + config.password + " " + config.password), 2500);
      } else if (msg.includes("/login")) {
        lastServerAuthAt = now;
        setTimeout(() => safeChat("/login " + config.password), 2500);
      }
    });

    bot.on("entityHurt", (entity) => {
      if (entity !== bot.entity) return;
      brain.learnFromMistake(
        currentLearningState || learningState(perceiveWorld(), "taking-damage"),
        currentAction,
        0.65
      );
      if (Math.random() < 0.3) safeChat("ow");
    });

    bot.on("goal_reached", () => {
      brain.learnFromSuccess(
        currentLearningState || learningState(perceiveWorld(), "navigation"),
        currentAction,
        0.55
      );
      if (currentMode === "roam") roamTarget = null;
      setMode("idle", "completed");
    });

    bot.on("death", () => {
      brain.learnFromMistake(
        currentLearningState || learningState(perceiveWorld(), "death"),
        currentAction,
        1
      );
      setMode("dead", "death");
      setTimeout(() => safeChat("that went badly"), 2500);
    });

    bot.on("kicked", (reason) =>
      console.warn("[ZYRO]", config.id, "kicked:", String(reason).slice(0, 300))
    );
    bot.on("error", (error) =>
      console.error("[ZYRO]", config.id, "bot error:", error.message)
    );
    bot.on("end", onDisconnected);

    bot.on("chat", onChat);
  }

  function onDisconnected() {
    console.warn("[ZYRO]", config.id, "disconnected");
    movementReady = false;
    naturalMovement?.stop();
    naturalMovement = null;
    if (thinkTimer) clearTimeout(thinkTimer);
    if (stopped || shuttingDown) return;
    reconnectAttempts++;
    const backoff = Math.min(60_000, 2_000 * (2 ** Math.min(5, reconnectAttempts - 1)));
    const delay = backoff + Math.floor(Math.random() * 1500);
    console.log("[ZYRO]", config.id, "reconnect scheduled in", delay, "ms");
    reconnectTimer = setTimeout(connect, delay);
  }

  async function onChat(username, message) {
    if (username === bot.username) return;
    const lower = message.trim().toLowerCase();
    const player = bot.players[username];

    if (lower === "stop") {
      bot.pathfinder.setGoal(null);
      manualFollowUsername = null;
      setMode("idle", "stop");
      safeChat("okay");
      return;
    }
    if (lower === "follow me") {
      if (!player?.entity) return safeChat("i can't see you");
      manualFollowUsername = username;
      setGoal(new goals.GoalFollow(player.entity, 3), "follow-player:" + username, "follow", true);
      safeChat("coming");
      return;
    }
    if (lower === "inventory") {
      const items = bot.inventory.items();
      safeChat(items.length
        ? items.slice(0, 12).map((item) => item.name + " x" + item.count).join(", ")
        : "inventory empty");
      return;
    }
    if (lower === "drop all" || lower.startsWith("drop ")) {
      if (username !== config.owner) return safeChat("only my owner can ask that");
      if (lower === "drop all") {
        safeChat("i won't drop my entire inventory automatically");
        return;
      }
      const itemName = lower.slice(5).trim();
      const item = bot.inventory.items().find((entry) => entry.name.includes(itemName));
      if (!item) return safeChat("i don't have that");
      try {
        await bot.tossStack(item);
        safeChat("dropped " + item.name);
      } catch {
        safeChat("couldn't drop that");
      }
      return;
    }

    if (!config.chatEnabled) return;
    if (!message.trim() || message.length > 240) return;
    const last = lastAIChatAt.get(username) || 0;
    if (Date.now() - last < AI_CHAT_COOLDOWN_MS) return;
    lastAIChatAt.set(username, Date.now());
    safeChat(await generateAIReply(username, message));
  }

  function connect() {
    if (stopped || shuttingDown) return;
    const options = {
      host: config.host,
      port: config.port,
      username: config.username,
      version: config.version,
      hideErrors: false,
    };
    if (config.auth) options.auth = config.auth;
    if (config.auth === "microsoft" && config.profilesFolder) {
      options.profilesFolder = config.profilesFolder;
    }
    try {
      bot = mineflayer.createBot(options);
      bot.loadPlugin(pathfinder);
      attachBotEvents();
    } catch (error) {
      console.error("[ZYRO]", config.id, "connection setup failed:", error.message);
      onDisconnected();
    }
  }

  function status() {
    return {
      id: config.id,
      username: config.username,
      role: config.role,
      chatEnabled: config.chatEnabled,
      connected: Boolean(bot?.entity),
      health: bot?.health ?? null,
      food: bot?.food ?? null,
      mode: currentMode,
      reconnectAttempts,
    };
  }

  function stop() {
    stopped = true;
    if (thinkTimer) clearTimeout(thinkTimer);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    naturalMovement?.stop();
    try { bot?.quit("worker shutdown"); } catch {}
  }

  connect();
  return { status, stop };
}

const app = express();
app.use(cors({ origin: process.env.STATUS_CORS_ORIGIN || false }));
app.get("/", (_req, res) => {
  res.json({
    status: "online",
    workerId: process.env.WORKER_ID || process.pid,
    bots: runtimes.map((runtime) => runtime.status()),
    botCount: runtimes.length,
    maxBotsPerWorker: MAX_BOTS_PER_WORKER,
    ai: aiGateway.getStats(),
    learning: { states: brain.table.size, enabled: true },
    hyperMind: { ...hyperMind.getStats(), squad: squadMind.getStats() },
    voice: voiceOutput.getStats(),
  });
});
const server = app.listen(PORT, () => console.log("[ZYRO] worker status server listening on", PORT));

for (let index = 0; index < botConfigs.length; index++) {
  if (index > 0) {
    await new Promise((resolve) => setTimeout(resolve, CONNECT_STAGGER_MS));
  }
  runtimes.push(createBotRuntime(botConfigs[index]));
}

const saveTimer = setInterval(() => {
  brain.save().catch((error) => console.error("[ZYRO] learning save failed:", error.message));
}, 30_000);
saveTimer.unref?.();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[ZYRO] shutting down:", signal);
  clearInterval(saveTimer);
  hyperMind.close();
  for (const runtime of runtimes) runtime.stop();
  try { await brain.save(); } catch (error) {
    console.error("[ZYRO] final save failed:", error.message);
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
