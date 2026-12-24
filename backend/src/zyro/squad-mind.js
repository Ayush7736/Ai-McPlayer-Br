/**
 * Shared squad blackboard. Bots publish structured observations here; they do
 * not send bot-to-bot chat messages. A single hub can merge observations from
 * multiple worker processes.
 */
export class SquadMind {
  constructor({ ttlMs = 30_000, maxMembers = 2048 } = {}) {
    this.ttlMs = Math.max(5_000, ttlMs);
    this.maxMembers = Math.max(8, maxMembers);
    this.members = new Map();
  }

  observe(observation) {
    const normalized = normalizeObservation(observation);
    if (!normalized) return false;
    const key = normalized.workerId + ":" + normalized.botId;
    this.members.delete(key);
    this.members.set(key, { ...normalized, updatedAt: Date.now() });
    this.#trim();
    return true;
  }

  merge(observations = []) {
    let merged = 0;
    for (const observation of observations.slice(0, this.maxMembers)) {
      if (this.observe(observation)) merged++;
    }
    return merged;
  }

  snapshot({ squadId, excludeBotId, workerId, centers, radius = 96, limit = 64 } = {}) {
    this.#prune();
    let members = [...this.members.values()].filter((member) =>
      (!squadId || member.squadId === squadId) &&
      (!excludeBotId || member.botId !== excludeBotId) &&
      (!workerId || member.workerId === workerId)
    );
    if (Array.isArray(centers) && centers.length) {
      const radiusSquared = Math.max(16, Math.min(512, radius)) ** 2;
      members = members.filter((member) => member.position && centers.some((center) =>
        center &&
        (!center.squadId || center.squadId === member.squadId) &&
        center.dimension === member.position.dimension &&
        ((member.position.x - finite(center.x)) ** 2 +
          (member.position.y - finite(center.y)) ** 2 +
          (member.position.z - finite(center.z)) ** 2) <= radiusSquared
      ));
    }
    members.sort((a, b) => b.updatedAt - a.updatedAt);
    members = members.slice(0, Math.max(1, Math.min(512, limit)));
    return { members, memberCount: members.length, generatedAt: Date.now() };
  }

  getStats() {
    this.#prune();
    return { members: this.members.size, ttlMs: this.ttlMs, maxMembers: this.maxMembers };
  }

  #prune() {
    const cutoff = Date.now() - this.ttlMs;
    for (const [key, member] of this.members) {
      if (member.updatedAt < cutoff) this.members.delete(key);
    }
  }

  #trim() {
    this.#prune();
    while (this.members.size > this.maxMembers) {
      this.members.delete(this.members.keys().next().value);
    }
  }
}

function normalizeObservation(value) {
  if (!value || typeof value !== "object") return null;
  const text = (input, fallback, max = 64) =>
    String(input ?? fallback).trim().slice(0, max);
  const position = value.position && typeof value.position === "object"
    ? {
        x: finite(value.position.x),
        y: finite(value.position.y),
        z: finite(value.position.z),
        dimension: text(value.position.dimension, "unknown", 40),
      }
    : null;
  return {
    workerId: text(value.workerId, "worker", 80),
    squadId: text(value.squadId, "default", 100),
    botId: text(value.botId, "", 80),
    username: text(value.username, "unknown", 32),
    role: text(value.role, "companion", 40),
    personality: text(value.personality, "default", 80),
    position,
    health: clamp(finite(value.health, 20), 0, 20),
    food: clamp(finite(value.food, 20), 0, 20),
    mode: text(value.mode, "unknown", 48),
    threat: value.threat && typeof value.threat === "object"
      ? {
          type: text(value.threat.type, "unknown", 40),
          distance: clamp(finite(value.threat.distance, 0), 0, 128),
          position: value.threat.position && typeof value.threat.position === "object"
            ? {
                x: finite(value.threat.position.x),
                y: finite(value.threat.position.y),
                z: finite(value.threat.position.z),
              }
            : null,
        }
      : null,
  };
}

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}
function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

/**
 * Optional HTTP relay. Set HYPERMIND_URL to the dedicated hypermind-server
 * address to share the blackboard between independent worker processes.
 */
export class HyperMindClient {
  constructor({
    url = process.env.HYPERMIND_URL,
    token = process.env.HYPERMIND_TOKEN,
    workerId = process.env.WORKER_ID || String(process.pid),
    mind,
    intervalMs = Number(process.env.HYPERMIND_SYNC_INTERVAL_MS || 3000),
  } = {}) {
    this.url = String(url || "").replace(/\/$/, "");
    this.token = token || "";
    this.workerId = workerId;
    this.mind = mind;
    this.intervalMs = Math.max(1000, intervalMs);
    this.timer = null;
    this.syncing = false;
    this.connected = false;
    this.lastSyncAt = null;
    this.lastError = null;
  }

  start() {
    if (!this.url || this.timer) return;
    this.timer = setInterval(() => void this.sync(), this.intervalMs);
    this.timer.unref?.();
    void this.sync();
  }

  async sync() {
    if (!this.url || !this.token || !this.mind || this.syncing) return;
    this.syncing = true;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const local = this.mind.snapshot({ workerId: this.workerId, limit: 128 }).members;
      const headers = {
        Authorization: "Bearer " + this.token,
        "Content-Type": "application/json",
      };
      const push = await fetch(this.url + "/v1/observations", {
        method: "POST",
        headers,
        body: JSON.stringify({ observations: local }),
        signal: controller.signal,
      });
      if (!push.ok) throw new Error("HyperMind publish returned HTTP " + push.status);
      const centers = local.filter((member) => member.position).map((member) => ({
        squadId: member.squadId,
        x: member.position.x,
        y: member.position.y,
        z: member.position.z,
        dimension: member.position.dimension,
      }));
      const pull = await fetch(this.url + "/v1/snapshot", {
        method: "POST",
        headers,
        body: JSON.stringify({ centers, radius: Number(process.env.HYPERMIND_NEAR_RADIUS || 96) }),
        signal: controller.signal,
      });
      if (!pull.ok) throw new Error("HyperMind snapshot returned HTTP " + pull.status);
      const payload = await pull.json();
      this.mind.merge((payload.observations || []).filter((item) =>
        item.workerId !== this.workerId
      ));
      this.connected = true;
      this.lastSyncAt = Date.now();
      this.lastError = null;
    } catch (error) {
      this.connected = false;
      this.lastError = String(error?.message || error).slice(0, 180);
    } finally {
      clearTimeout(timeout);
      this.syncing = false;
    }
  }

  getStats() {
    return {
      configured: Boolean(this.url && this.token),
      connected: this.connected,
      lastSyncAt: this.lastSyncAt,
      lastError: this.lastError,
      localMembers: this.mind?.getStats().members ?? 0,
    };
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
