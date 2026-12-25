import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import mineflayer from "mineflayer";
import OpenAI from "openai";
import pkg from "mineflayer-pathfinder";
import minecraftData from "minecraft-data";
import dns from "node:dns/promises";
import net from "node:net";
import { NeuralPolicy } from "./zyro/neural-policy.js";
import { PluginlessWorldSafety, PluginlessSafeActionExecutor, normalizeDimension } from "./zyro/pluginless-safety.js";
import { looksLikeActionRequest, interpretOwnerCommand } from "./zyro/command-interpreter.js";

dotenv.config();

const { pathfinder, Movements, goals } = pkg;
const PORT = Number(process.env.PORT || 3000);
const BOT_NAME = process.env.MC_USERNAME || process.env.BOT_NAME || "Liyro74";
const OWNER = process.env.OWNER_USERNAME || "MrPikco74";
const MC_HOST = (process.env.MC_HOST || "").trim();
const MC_PORT = Number(process.env.MC_PORT || 25565);
const MC_VERSION = process.env.MC_VERSION || false;
const MC_PASSWORD = process.env.MC_PASSWORD || "";
const LEARNING_FILE = process.env.LEARNING_FILE || "data/zyro-neural-policy.json";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "liquid/lfm-2.5-1.2b-instruct:free";
const OPENROUTER_FALLBACK_MODEL = process.env.OPENROUTER_FALLBACK_MODEL || "";
const OPENROUTER_TIMEOUT_MS = Math.max(8000, Number(process.env.OPENROUTER_TIMEOUT_MS || 25000));
const openai = OPENROUTER_API_KEY ? new OpenAI({
  apiKey: OPENROUTER_API_KEY,
  baseURL: "https://openrouter.ai/api/v1",
  timeout: OPENROUTER_TIMEOUT_MS,
  maxRetries: 1
}) : null;
const chatCooldowns = new Map();

const app = express();
app.use(cors());
app.use(express.json());

const neural = await new NeuralPolicy({ file: LEARNING_FILE }).load();
const worldSafety = await new PluginlessWorldSafety({ file: process.env.WORLD_SAFETY_FILE || "data/liyro-world-safety.json" }).load();
let bot = null;
let safeActions = null;
let movementReady = false;
let reconnectTimer = null;
let reconnectAttempts = 0;
let reconnectDelayMs = 0;
let manualFollowUsername = null;
let currentMode = "offline";
let currentAction = "none";
let roamTarget = null;
let lastPosition = null;
let lastProgressAt = 0;
let lastRecoveryAt = 0;
let lastRecoveryDecision = null;
let recoveryTimeout = null;
let recoveryActiveUntil = 0;
let openRouterAuthFailed = false;
let chatLastError = null;
let chatLastSuccessAt = null;
let chatLastModel = null;
let shuttingDown = false;
let lastAuthAt = 0;

const HOSTILES = new Set([
  "zombie", "skeleton", "spider", "creeper", "witch",
  "pillager", "vindicator", "drowned", "husk", "stray",
]);

function connectMinecraftIPv4(client) {
  (async () => {
    if (!MC_HOST) throw new Error("MC_HOST is missing");
    let target = MC_HOST;
    let port = MC_PORT;

    try {
      const records = await dns.resolveSrv("_minecraft._tcp." + MC_HOST);
      if (records.length) {
        records.sort((a, b) => a.priority - b.priority);
        target = records[0].name.replace(/\.$/, "");
        port = records[0].port;
        console.log("[MC] SRV:", target + ":" + port);
      }
    } catch (error) {
      console.log("[MC] SRV lookup unavailable; using configured host/port:", error.code || error.message);
    }

    const resolved = await dns.lookup(target, { family: 4 });
    console.log("[MC] Connecting IPv4:", resolved.address + ":" + port);
    const socket = net.createConnection({ host: resolved.address, port, family: 4 });
    socket.setTimeout(15000);
    socket.once("connect", () => {
      socket.setTimeout(0);
      console.log("[MC] TCP connected; Minecraft login starting");
    });
    socket.once("timeout", () => socket.destroy(new Error("Minecraft TCP connection timed out")));
    client.setSocket(socket);
  })().catch((error) => {
    console.error("[MC] Connection setup failed:", error.message);
    try { client.emit("error", error); } catch {}
  });
}

function safeChat(message) {
  if (!bot?.entity) return;
  try { bot.chat(String(message).slice(0, 180)); } catch {}
}

function distance(a, b) {
  return a.position.distanceTo(b.position);
}

function getOwnerTarget() {
  if (manualFollowUsername) {
    const manual = bot?.players?.[manualFollowUsername];
    if (manual?.entity) return { username: manualFollowUsername, entity: manual.entity };
    return null;
  }
  const owner = bot?.players?.[OWNER];
  if (owner?.entity && distance(bot.entity, owner.entity) < 48) {
    return { username: OWNER, entity: owner.entity };
  }
  return null;
}

function blockAt(x, y, z) {
  if (!bot?.entity) return null;
  const origin = bot.entity.position;
  return bot.blockAt(origin.offset(x - origin.x, y - origin.y, z - origin.z));
}

function findHostile() {
  return bot?.nearestEntity((entity) =>
    HOSTILES.has(String(entity?.name || entity?.displayName || "").toLowerCase())
  ) || null;
}

function worldState() {
  if (!bot?.entity) return { health: 20, food: 20, hostile: null };
  const hostile = findHostile();
  return {
    health: bot.health ?? 20,
    food: bot.food ?? 20,
    hostile: hostile ? {
      distance: distance(bot.entity, hostile),
      type: hostile.displayName || hostile.name,
    } : null,
  };
}

async function requestChatCompletion(model, username, message) {
  const completion = await openai.chat.completions.create({
    model,
    max_tokens: 90,
    messages: [
      {
        role: "system",
        content: "You are ZYRO, a friendly Minecraft companion. Speak naturally, stay concise, and never claim to be a human. You can follow, explore, and react to the world."
      },
      {
        role: "user",
        content: JSON.stringify({ player: username, message, world: worldState() })
      }
    ]
  });
  return completion.choices?.[0]?.message?.content?.trim() || "mhm";
}

function chatFailureReply(error) {
  const status = error?.status || error?.response?.status;
  const code = error?.code || "";
  if (status === 401) return "my chat key was rejected; my owner needs to update it";
  if (status === 402) return "my chat provider needs credits; I can't answer right now";
  if (status === 403) return "my chat provider denied this request";
  if (status === 404) return "my configured chat model isn't available right now";
  if (status === 429) return "my chat provider is busy; try me again shortly";
  if (status >= 500 || ["ETIMEDOUT", "ECONNRESET", "ECONNABORTED"].includes(code)) {
    return "my chat provider is temporarily unavailable; try me again shortly";
  }
  return "I couldn't reach my chat service just now";
}

async function generateAIReply(username, message) {
  if (!openai) return "my chat brain is offline right now";
  try {
    const reply = await requestChatCompletion(OPENROUTER_MODEL, username, message);
    openRouterAuthFailed = false;
    chatLastError = null;
    chatLastSuccessAt = new Date().toISOString();
    chatLastModel = OPENROUTER_MODEL;
    return reply;
  } catch (error) {
    const status = error?.status || error?.response?.status || null;
    const code = error?.code || null;
    chatLastError = {
      status,
      code,
      message: String(error?.message || "unknown error").slice(0, 180),
      at: new Date().toISOString()
    };
    openRouterAuthFailed = status === 401;
    console.error("[ZYRO] Chat request failed:", JSON.stringify(chatLastError));

    const canFallback = OPENROUTER_FALLBACK_MODEL &&
      OPENROUTER_FALLBACK_MODEL !== OPENROUTER_MODEL &&
      (status === 429 || status >= 500 || ["ETIMEDOUT", "ECONNRESET", "ECONNABORTED"].includes(code));
    if (canFallback) {
      try {
        const reply = await requestChatCompletion(OPENROUTER_FALLBACK_MODEL, username, message);
        openRouterAuthFailed = false;
        chatLastError = null;
        chatLastSuccessAt = new Date().toISOString();
        chatLastModel = OPENROUTER_FALLBACK_MODEL;
        console.log("[ZYRO] Chat fallback succeeded:", OPENROUTER_FALLBACK_MODEL);
        return reply;
      } catch (fallbackError) {
        const fallbackStatus = fallbackError?.status || fallbackError?.response?.status || null;
        const fallbackCode = fallbackError?.code || null;
        chatLastError = {
          status: fallbackStatus,
          code: fallbackCode,
          message: String(fallbackError?.message || "unknown fallback error").slice(0, 180),
          at: new Date().toISOString(),
          model: OPENROUTER_FALLBACK_MODEL
        };
        console.error("[ZYRO] Chat fallback failed:", JSON.stringify(chatLastError));
        openRouterAuthFailed = fallbackStatus === 401;
        return chatFailureReply(fallbackError);
      }
    }
    return chatFailureReply(error);
  }
}

function setGoal(goal, mode, action, dynamic = false, force = false) {
  if (!bot?.entity || !movementReady) return;
  if (!force && currentMode === mode && currentAction === action) return;
  bot.pathfinder.setGoal(goal, dynamic);
  currentMode = mode;
  currentAction = action;
}

function chooseRoamTarget() {
  if (!bot?.entity) return;
  const origin = bot.entity.position;
  for (let attempt = 0; attempt < 8; attempt++) {
    const angle = Math.random() * Math.PI * 2;
    const radius = 5 + Math.random() * 10;
    const x = Math.floor(origin.x + Math.cos(angle) * radius);
    const z = Math.floor(origin.z + Math.sin(angle) * radius);
    const y = Math.floor(origin.y);
    const support = blockAt(x, y - 1, z);
    const feet = blockAt(x, y, z);
    const head = blockAt(x, y + 1, z);
    if (support && support.boundingBox !== "empty" &&
        feet?.boundingBox === "empty" && head?.boundingBox === "empty") {
      return { x, y, z };
    }
  }
  return null;
}

function roam() {
  if (!bot?.entity || !movementReady) return;
  if (!roamTarget || bot.entity.position.distanceTo(roamTarget) < 2.5) {
    roamTarget = chooseRoamTarget();
  }
  if (roamTarget) {
    setGoal(new goals.GoalNear(roamTarget.x, roamTarget.y, roamTarget.z, 2), "roam", "wander");
  }
}

function candidateAround(target) {
  if (!bot?.entity || !target?.entity) return null;
  const baseX = Math.floor(target.entity.position.x);
  const baseY = Math.floor(target.entity.position.y);
  const baseZ = Math.floor(target.entity.position.z);
  const offsets = [
    [2, 0], [-2, 0], [0, 2], [0, -2],
    [2, 2], [-2, 2], [2, -2], [-2, -2],
    [3, 0], [-3, 0], [0, 3], [0, -3],
  ];
  const candidates = offsets.map(([dx, dz]) => {
    const point = { x: baseX + dx, y: baseY, z: baseZ + dz };
    const support = blockAt(point.x, point.y - 1, point.z);
    const feet = blockAt(point.x, point.y, point.z);
    const head = blockAt(point.x, point.y + 1, point.z);
    return support && support.boundingBox !== "empty" &&
      feet?.boundingBox === "empty" && head?.boundingBox === "empty"
      ? { ...point, distance: bot.entity.position.distanceTo(point) }
      : null;
  }).filter(Boolean);
  candidates.sort((a, b) => a.distance - b.distance);
  return candidates[0] || null;
}

function recoverFromStuck() {
  if (!bot?.entity || !movementReady || Date.now() - lastRecoveryAt < 9000) return;
  lastRecoveryAt = Date.now();
  recoveryActiveUntil = Date.now() + 7000;

  const target = getOwnerTarget();
  const state = worldState();
  const decision = {
    health: state.health,
    food: state.food,
    distance: target ? distance(bot.entity, target.entity) : 32,
    stuckSeconds: (Date.now() - lastProgressAt) / 1000,
    hasTarget: Boolean(target),
    inCave: (bot.entity.position.y < 50),
  };
  const strategy = neural.choose(decision);
  lastRecoveryDecision = neural.lastDecision;
  console.warn("[ZYRO] Stuck detected; neural recovery strategy:", strategy);

  bot.pathfinder.setGoal(null);
  currentMode = "recovering";
  currentAction = strategy;
  roamTarget = null;

  if (strategy === "jump-offset-repath") {
    try { bot.setControlState("jump", true); } catch {}
    setTimeout(() => { try { bot?.setControlState("jump", false); } catch {} }, 450);
  }

  if (target && strategy !== "direct-repath") {
    const candidate = candidateAround(target);
    if (candidate) {
      setGoal(
        new goals.GoalNear(candidate.x, candidate.y, candidate.z, 1),
        "recovery-waypoint",
        strategy,
        false,
        true
      );
    } else {
      setGoal(new goals.GoalFollow(target.entity, 3), "follow:" + target.username, "follow", true, true);
    }
  } else if (target) {
    setGoal(new goals.GoalFollow(target.entity, 3), "follow:" + target.username, "follow", true, true);
  } else {
    roamTarget = chooseRoamTarget();
    if (roamTarget) setGoal(new goals.GoalNear(roamTarget.x, roamTarget.y, roamTarget.z, 2), "recovery-roam", strategy);
  }

  if (recoveryTimeout) clearTimeout(recoveryTimeout);
  recoveryTimeout = setTimeout(() => {
    if (lastRecoveryDecision) {
      neural.learn(-0.7, lastRecoveryDecision);
      lastRecoveryDecision = null;
      recoveryActiveUntil = 0;
      const latestTarget = getOwnerTarget();
      if (latestTarget) {
        setGoal(new goals.GoalFollow(latestTarget.entity, 3), "follow:" + latestTarget.username, "follow", true, true);
      } else {
        currentMode = "idle";
      }
    }
  }, 6500);
}

function checkStuck() {
  if (!bot?.entity || !movementReady) return;
  const now = Date.now();
  if (now < recoveryActiveUntil) return;
  const position = bot.entity.position;
  if (!lastPosition || position.distanceTo(lastPosition) > 0.2) {
    lastPosition = position.clone();
    lastProgressAt = now;
    return;
  }
  const following = currentMode.startsWith("follow:");
  const target = following ? getOwnerTarget() : null;
  const followNeedsMovement = Boolean(target && distance(bot.entity, target.entity) > 4.5);
  const moving = bot.pathfinder?.isMoving?.();
  const recoveryNeedsMovement = currentMode === "recovery-waypoint";
  if ((moving || followNeedsMovement || recoveryNeedsMovement) &&
      now - lastProgressAt > 4500) {
    recoverFromStuck();
    lastProgressAt = now;
  }
}

function think() {
  if (!bot?.entity || !movementReady) return;
  if (safeActions?.active) {
    const hostile = findHostile();
    if (hostile && distance(bot.entity, hostile) < 5) safeActions.cancel();
    return;
  }
  checkStuck();

  // Let a recovery waypoint finish; otherwise the normal follow goal overwrites it
  // on the next one-second AI tick and the bot never gets out of the trap.
  if (currentMode === "recovery-waypoint" && Date.now() < recoveryActiveUntil) return;

  const world = worldState();
  const hostile = findHostile();
  if (hostile && distance(bot.entity, hostile) < 5) {
    const dx = bot.entity.position.x - hostile.position.x;
    const dz = bot.entity.position.z - hostile.position.z;
    const length = Math.hypot(dx, dz) || 1;
    const x = Math.floor(bot.entity.position.x + (dx / length) * 7);
    const z = Math.floor(bot.entity.position.z + (dz / length) * 7);
    setGoal(new goals.GoalNear(x, Math.floor(bot.entity.position.y), z, 2), "escape", "retreat");
    return;
  }

  const target = getOwnerTarget();
  if (target) {
    setGoal(new goals.GoalFollow(target.entity, 3), "follow:" + target.username, "follow", true);
    return;
  }

  if (manualFollowUsername) manualFollowUsername = null;
  roam();
}

function attachEvents(client) {
  client.on("spawn", () => {
    if (bot !== client) return;
    console.log("[ZYRO] Online as", client.username, "version", client.version);
    reconnectAttempts = 0;
    reconnectDelayMs = 0;
    const movements = new Movements(client, minecraftData(client.version));
    movements.canDig = false; // Ordinary pathfinding must never break blocks.
    movements.allowParkour = true;
    movements.allowSprinting = true;
    movements.allow1by1towers = false;
    client.pathfinder.setMovements(movements);
    worldSafety.setBot(client);
    safeActions = new PluginlessSafeActionExecutor({ bot: client, ownerName: OWNER, safety: worldSafety, goals, notify: (message) => { if (bot === client && client.entity) safeChat(message); } });
    movementReady = true;
    currentMode = "idle";
    currentAction = "spawn";
    lastPosition = client.entity.position.clone();
    lastProgressAt = Date.now();
    safeChat("I'm back.");
  });

  client.on("blockPlaced", (_oldBlock, newBlock) => { if (bot === client) worldSafety.recordBotPlacement(newBlock); });
  client.on("blockUpdate", (oldBlock, newBlock) => { if (bot === client) worldSafety.recordBlockUpdate(oldBlock, newBlock); });

  client.on("messagestr", (message) => {
    if (bot !== client || !MC_PASSWORD) return;
    const msg = String(message).toLowerCase();
    const now = Date.now();
    if (now - lastAuthAt < 7000) return;
    if (msg.includes("/register")) {
      lastAuthAt = now;
      setTimeout(() => { if (bot === client && client.entity) safeChat("/register " + MC_PASSWORD + " " + MC_PASSWORD); }, 2500);
    } else if (msg.includes("/login")) {
      lastAuthAt = now;
      setTimeout(() => { if (bot === client && client.entity) safeChat("/login " + MC_PASSWORD); }, 2500);
    }
  });

  client.on("chat", async (username, message) => {
    if (bot !== client || username === client.username) return;
    const lower = String(message).trim().toLowerCase();
    if (lower === "stop") {
      safeActions?.cancel();
      client.pathfinder.setGoal(null);
      manualFollowUsername = null;
      currentMode = "idle";
      safeChat("okay");
    } else if (lower === "follow me") {
      const player = client.players[username];
      if (!player?.entity) return safeChat("I can't see you.");
      manualFollowUsername = username;
      setGoal(new goals.GoalFollow(player.entity, 3), "follow:" + username, "follow", true, true);
      safeChat("coming");
    } else if (lower === "inventory") {
      const items = client.inventory.items();
      safeChat(items.length ? items.slice(0, 12).map((item) => item.name + " x" + item.count).join(", ") : "inventory empty");
    } else if (lower === "drop all") {
      safeChat("I won't drop my entire inventory automatically.");
    } else if (lower.startsWith("drop ")) {
      if (username !== OWNER) return safeChat("only my owner can ask that");
      const name = lower.slice(5).trim();
      const item = client.inventory.items().find((entry) => entry.name.includes(name));
      if (!item) return safeChat("I don't have that");
      try { await client.tossStack(item); safeChat("dropped " + item.name); }
      catch { safeChat("couldn't drop that"); }
    } else {
      if (!message.trim() || message.length > 240) return;
      if (username.toLowerCase() === OWNER.toLowerCase() && safeActions && looksLikeActionRequest(message)) {
        const intent = await interpretOwnerCommand({
          openai, model: OPENROUTER_MODEL, username, message,
          context: {
            dimension: normalizeDimension(client.game?.dimension),
            position: client.entity ? { x: Math.floor(client.entity.position.x), y: Math.floor(client.entity.position.y), z: Math.floor(client.entity.position.z) } : null,
            health: client.health, food: client.food,
            inventory: client.inventory.items().slice(0, 36).map((item) => ({ name: item.name, count: item.count }))
          }
        });
        if (intent?.type === "action") { safeChat(await safeActions.execute(intent, username)); return; }
        if (intent?.type === "clarify") { safeChat(intent.question); return; }
        if (intent?.type === "chat") { safeChat(intent.reply); return; }
      }
      if (!openai) return;
      const last = chatCooldowns.get(username) || 0;
      if (Date.now() - last < 12000) return;
      chatCooldowns.set(username, Date.now());
      safeChat(await generateAIReply(username, message));
    }
  });

  client.on("goal_reached", () => {
    if (bot !== client) return;
    if (lastRecoveryDecision) {
      neural.learn(currentMode === "recovery-waypoint" ? 0.8 : 0.45, lastRecoveryDecision);
      lastRecoveryDecision = null;
      if (recoveryTimeout) clearTimeout(recoveryTimeout);
      const target = getOwnerTarget();
      if (target) setGoal(new goals.GoalFollow(target.entity, 3), "follow:" + target.username, "follow", true, true);
      else if (currentMode === "recovery-waypoint") currentMode = "idle";
    } else if (currentMode === "roam" || currentMode === "recovery-roam") {
      roamTarget = null;
      currentMode = "idle";
    }
  });

  client.on("entityHurt", (entity) => {
    if (bot !== client || entity !== client.entity) return;
    if (lastRecoveryDecision) neural.learn(-0.25, lastRecoveryDecision);
  });

  client.on("death", () => {
    if (bot !== client) return;
    console.warn("[ZYRO] died; waiting for server respawn");
    currentMode = "dead";
    setTimeout(() => { if (bot === client && client.entity) safeChat("that went badly"); }, 2500);
  });

  client.on("kicked", (reason) => console.error("[MC] Kicked:", String(reason).slice(0, 300)));
  client.on("error", (error) => console.error("[MC] Bot error:", error.message));

  client.on("end", (reason) => {
    if (bot !== client || shuttingDown) return;
    console.warn("[MC] Disconnected:", reason || "connection ended");
    movementReady = false;
    safeActions?.cancel();
    safeActions = null;
    currentMode = "offline";
    lastPosition = null;
    try { client.clearControlStates(); } catch {}
    scheduleReconnect();
  });
}

function scheduleReconnect() {
  if (shuttingDown || reconnectTimer) return;
  reconnectAttempts += 1;
  const base = Math.min(60000, 2000 * (2 ** Math.min(5, reconnectAttempts - 1)));
  reconnectDelayMs = base + Math.floor(Math.random() * 1500);
  console.warn("[ZYRO] Reconnecting in", reconnectDelayMs, "ms (attempt", reconnectAttempts + ")");
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBot();
  }, reconnectDelayMs);
}

function connectBot() {
  if (shuttingDown) return;
  try {
    const client = mineflayer.createBot({
      host: MC_HOST,
      port: MC_PORT,
      username: BOT_NAME,
      version: MC_VERSION,
      connect: connectMinecraftIPv4,
    });
    bot = client;
    client.loadPlugin(pathfinder);
    attachEvents(client);
  } catch (error) {
    console.error("[ZYRO] Create connection failed:", error.message);
    scheduleReconnect();
  }
}

app.get("/", (_req, res) => {
  res.json({
    status: bot?.entity ? "connected" : "reconnecting",
    bot: BOT_NAME,
    owner: OWNER,
    mode: currentMode,
    reconnectAttempts,
    reconnectDelayMs,
    neuralPolicy: neural.getStats(),
    worldSafety: worldSafety.getStatus(),
    safeActionActive: Boolean(safeActions?.active),
    chatAI: openRouterAuthFailed ? "auth-error" : (chatLastError ? "provider-error" : (openai ? "configured" : "disabled")),
    chatModel: chatLastModel || OPENROUTER_MODEL,
    chatFallbackConfigured: Boolean(OPENROUTER_FALLBACK_MODEL),
    chatTimeoutMs: OPENROUTER_TIMEOUT_MS,
    chatLastError,
    chatLastSuccessAt,
  });
});

const server = app.listen(PORT, () => console.log("[ZYRO] Status server listening on", PORT));
connectBot();

const thinkTimer = setInterval(() => {
  try { think(); } catch (error) { console.error("[ZYRO] Think loop error:", error.message); }
}, 1000);
const saveTimer = setInterval(() => {
  neural.save().catch((error) => console.error("[ZYRO] Neural save failed:", error.message));
  worldSafety.save().catch((error) => console.error("[LIYRO] World safety save failed:", error.message));
}, 20000);
thinkTimer.unref?.();
saveTimer.unref?.();

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("[ZYRO] Shutting down:", signal);
  clearInterval(thinkTimer);
  clearInterval(saveTimer);
  if (reconnectTimer) clearTimeout(reconnectTimer);
  if (recoveryTimeout) clearTimeout(recoveryTimeout);
  safeActions?.cancel();
  try { await neural.save(); } catch (error) { console.error("[ZYRO] Save failed:", error.message); }
  try { await worldSafety.save(); } catch (error) { console.error("[LIYRO] World safety save failed:", error.message); }
  try { bot?.quit("worker shutdown"); } catch {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
