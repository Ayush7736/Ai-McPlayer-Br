import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import mineflayer from "mineflayer";
import pkg from "mineflayer-pathfinder";
import minecraftData from "minecraft-data";
import { AIGateway, AdaptiveBrain, HumanizedMovement } from "./zyro/index.js";

dotenv.config();

const { pathfinder, Movements, goals } = pkg;
const PORT = Number(process.env.PORT || 3000);
const BOT_NAME = process.env.BOT_NAME || "Liyro74";
const OWNER = process.env.OWNER_USERNAME || "MrZyro74";
const HOST = process.env.MC_HOST;
const USERNAME = process.env.MC_USERNAME || BOT_NAME;
const MC_PASSWORD = process.env.MC_PASSWORD;
const AI_CHAT_COOLDOWN_MS = Number(process.env.AI_CHAT_COOLDOWN_MS || 12_000);
const MAIN_LOOP_MS = Number(process.env.BOT_THINK_INTERVAL_MS || 2_500);

if (!HOST) throw new Error("MC_HOST is required.");
if (!USERNAME) throw new Error("MC_USERNAME or BOT_NAME is required.");

// One gateway per worker process. Never create one per bot.
const aiGateway = new AIGateway();
const brain = await new AdaptiveBrain({
  file: process.env.LEARNING_FILE || `data/zyro-learning-${process.env.BOT_ID || process.pid}.json`,
  exploration: Number(process.env.LEARNING_EXPLORATION || 0.08),
}).load();

const app = express();
app.use(cors({ origin: process.env.STATUS_CORS_ORIGIN || false }));
app.get("/", (_req, res) => {
  res.json({
    status: "online",
    bot: USERNAME,
    ai: aiGateway.getStats(),
    learning: { states: brain.table.size, enabled: true },
    note: "This endpoint reports one worker/bot, not fleet capacity.",
  });
});

const botOptions = {
  host: HOST,
  port: Number(process.env.MC_PORT || 25565),
  username: USERNAME,
  version: process.env.MC_VERSION || false,
  hideErrors: false,
};
// Explicitly configure auth only when supplied. Use microsoft for authenticated
// accounts; offline is only for an offline-mode server you own or are authorised to use.
if (process.env.MC_AUTH) botOptions.auth = process.env.MC_AUTH;
if (process.env.MC_AUTH === "microsoft" && process.env.MC_PROFILES_FOLDER) {
  botOptions.profilesFolder = process.env.MC_PROFILES_FOLDER;
}

const bot = mineflayer.createBot(botOptions);
bot.loadPlugin(pathfinder);

let movementReady = false;
let naturalMovement;
let roamTarget = null;
let currentMode = "idle";
let currentAction = "idle";
let currentLearningState = null;
let lastPosition = null;
let lastProgressAt = Date.now();
let lastAIChatAt = new Map();
let lastServerAuthAt = 0;
let thinkTimer;
let saveTimer;
let shuttingDown = false;
let lastThreatKey = "";

const HOSTILE_MOBS = new Set(["Zombie", "Skeleton", "Spider", "Creeper", "Witch", "Pillager", "Vindicator", "Drowned", "Husk", "Stray"]);

function distanceTo(entity) {
  return bot.entity.position.distanceTo(entity.position);
}

function findNearestHostile() {
  return bot.nearestEntity((entity) =>
    Boolean(entity?.mobType && HOSTILE_MOBS.has(entity.mobType))
  );
}

function perceiveWorld() {
  if (!bot.entity) return { health: bot.health ?? 20, food: bot.food ?? 20, nearbyPlayers: [], hostile: null };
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
    hostile: hostile ? { type: hostile.mobType, distance: distanceTo(hostile) } : null,
  };
}

function learningState(world, situation) {
  const below = bot.entity ? bot.blockAt(bot.entity.position.offset(0, -1, 0)) : null;
  return {
    role: process.env.BOT_ROLE || "companion",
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
  const situation = mode.startsWith("escape:") ? "close-threat" : mode === "roam" ? "navigation" : "following";
  currentLearningState = learningState(perceiveWorld(), situation);
}

function randomRoamTarget() {
  const origin = bot.entity.position;
  // Keep destinations near the currently loaded area; avoid long blind routes.
  const radius = 7 + Math.floor(Math.random() * 15);
  const angle = Math.random() * Math.PI * 2;
  const x = Math.floor(origin.x + Math.cos(angle) * radius);
  const z = Math.floor(origin.z + Math.sin(angle) * radius);
  const y = Math.floor(origin.y);
  const support = bot.blockAt({ x, y: y - 1, z });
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
  setGoal(new goals.GoalNear(tx, Math.floor(bot.entity.position.y), tz, 2), "escape:" + (hostile.id ?? hostile.mobType), action);
  const threatKey = hostile.id ? String(hostile.id) : hostile.mobType;
  if (threatKey !== lastThreatKey) {
    lastThreatKey = threatKey;
    if (Math.random() < 0.25) safeChat("backing off");
  }
}

function checkProgress() {
  if (!bot.entity) return;
  const pos = bot.entity.position;
  if (!lastPosition || pos.distanceTo(lastPosition) > 0.45) {
    lastPosition = pos.clone();
    lastProgressAt = Date.now();
    return;
  }
  const needsProgress = currentMode === "roam" || currentMode.startsWith("escape:");
  if (needsProgress && Date.now() - lastProgressAt > 10_000) {
    brain.learnFromMistake(currentLearningState || learningState(perceiveWorld(), "navigation"), currentAction, 0.8);
    bot.pathfinder.setGoal(null);
    setMode("idle", "stuck-recovery");
    roamTarget = null;
    lastProgressAt = Date.now();
    // A short pause avoids hammering the pathfinder with repeated recovery goals.
  }
}

function safeChat(message) {
  try {
    if (bot.entity) bot.chat(String(message).slice(0, 180));
  } catch {}
}

function runLocalDecision() {
  if (!bot.entity || !movementReady) return;
  const world = perceiveWorld();
  const hostile = findNearestHostile();
  if (hostile && distanceTo(hostile) < 6) {
    escapeThreat(hostile, world);
    return;
  }
  lastThreatKey = "";

  const owner = bot.players[OWNER];
  if (owner?.entity && distanceTo(owner.entity) < 48) {
    setGoal(new goals.GoalFollow(owner.entity, 3), "follow-owner", "follow", true);
    return;
  }
  autonomousRoam();
}

function scheduleThink() {
  if (shuttingDown) return;
  try {
    checkProgress();
    runLocalDecision();
  } catch (error) {
    console.error("[ZYRO] local decision error:", error.message);
  }
  thinkTimer = setTimeout(scheduleThink, MAIN_LOOP_MS + Math.floor(Math.random() * 500));
}

const CHAT_SYSTEM = `You are ${BOT_NAME}, a Minecraft companion. Reply like a concise, natural player in chat. Keep replies short, context-aware, and never claim to have performed an action you did not perform. Do not issue commands or instructions to bypass server rules.`;

async function generateAIReply(username, message) {
  const world = perceiveWorld();
  const response = await aiGateway.complete({
    key: "companion-chat:" + username.toLowerCase() + ":" + message.trim().toLowerCase(),
    system: CHAT_SYSTEM,
    user: JSON.stringify({ player: username, message, world }),
    maxTokens: 90,
    temperature: 0.65,
  });
  return response || "hmm, give me a sec";
}

bot.once("spawn", () => {
  console.log("[ZYRO] bot spawned:", bot.username, "version:", bot.version);
  const mcData = minecraftData(bot.version);
  const movements = new Movements(bot, mcData);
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
  scheduleThink();
});

bot.on("messagestr", (message) => {
  const msg = message.toLowerCase();
  if (!MC_PASSWORD) return;
  const now = Date.now();
  if (now - lastServerAuthAt < 8_000) return;
  if (msg.includes("/register")) {
    lastServerAuthAt = now;
    setTimeout(() => safeChat(`/register ${MC_PASSWORD} ${MC_PASSWORD}`), 2500);
  } else if (msg.includes("/login")) {
    lastServerAuthAt = now;
    setTimeout(() => safeChat(`/login ${MC_PASSWORD}`), 2500);
  }
});

bot.on("entityHurt", (entity) => {
  if (entity !== bot.entity) return;
  const world = perceiveWorld();
  brain.learnFromMistake(currentLearningState || learningState(world, "taking-damage"), currentAction, 0.65);
  if (Math.random() < 0.3) safeChat("ow");
});

bot.on("goal_reached", () => {
  brain.learnFromSuccess(currentLearningState || learningState(perceiveWorld(), "navigation"), currentAction, 0.55);
  if (currentMode === "roam") roamTarget = null;
  setMode("idle", "completed");
});

bot.on("death", () => {
  brain.learnFromMistake(currentLearningState || learningState(perceiveWorld(), "death"), currentAction, 1);
  setMode("dead", "death");
  setTimeout(() => safeChat("that went badly"), 2500);
});

bot.on("kicked", (reason) => console.warn("[ZYRO] kicked:", String(reason).slice(0, 300)));
bot.on("error", (error) => console.error("[ZYRO] bot error:", error.message));
bot.on("end", () => {
  console.warn("[ZYRO] bot disconnected");
  movementReady = false;
  naturalMovement?.stop();
  if (thinkTimer) clearTimeout(thinkTimer);
});

bot.on("chat", async (username, message) => {
  if (username === bot.username) return;
  const lower = message.trim().toLowerCase();
  const player = bot.players[username];

  if (lower === "stop") {
    bot.pathfinder.setGoal(null);
    setMode("idle", "stop");
    safeChat("okay");
    return;
  }
  if (lower === "follow me") {
    if (!player?.entity) return safeChat("i can't see you");
    setGoal(new goals.GoalFollow(player.entity, 3), "follow-player:" + username, "follow", true);
    safeChat("coming");
    return;
  }
  if (lower === "inventory") {
    const items = bot.inventory.items();
    safeChat(items.length ? items.slice(0, 12).map((item) => item.name + " x" + item.count).join(", ") : "inventory empty");
    return;
  }
  if (lower === "drop all" || lower.startsWith("drop ")) {
    // Destructive inventory commands are owner-only.
    if (username !== OWNER) return safeChat("only my owner can ask that");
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

  if (!message.trim() || message.length > 240) return;
  const last = lastAIChatAt.get(username) || 0;
  if (Date.now() - last < AI_CHAT_COOLDOWN_MS) return;
  lastAIChatAt.set(username, Date.now());

  // Only chat uses the LLM. Navigation, survival and routine decisions stay local.
  const reply = await generateAIReply(username, message);
  safeChat(reply);
});

const server = app.listen(PORT, () => console.log("[ZYRO] status server listening on", PORT));
saveTimer = setInterval(() => {
  brain.save().catch((error) => console.error("[ZYRO] learning save failed:", error.message));
}, 30_000);
saveTimer.unref?.();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[ZYRO] shutting down:", signal);
  if (thinkTimer) clearTimeout(thinkTimer);
  if (saveTimer) clearInterval(saveTimer);
  naturalMovement?.stop();
  try { await brain.save(); } catch (error) { console.error("[ZYRO] final save failed:", error.message); }
  try { bot.quit("worker shutdown"); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
