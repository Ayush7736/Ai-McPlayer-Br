/**
 * Natural movement helpers for Mineflayer bots.
 * Keep pathfinding responsible for navigation; this layer varies cadence,
 * look direction and sprint choices. It does not automate combat.
 */
export class HumanizedMovement {
  constructor(bot, { minPauseMs = 180, maxPauseMs = 650 } = {}) {
    this.bot = bot;
    this.minPauseMs = minPauseMs;
    this.maxPauseMs = maxPauseMs;
    this.lastLookAt = 0;
    this.lastSprintDecision = 0;
    this.disposed = false;
    this.timer = null;
  }

  start() {
    if (this.timer) return;
    const tick = () => {
      if (this.disposed || !this.bot.entity) return;
      const now = Date.now();
      // Occasional small camera corrections instead of perfectly fixed gaze.
      if (now - this.lastLookAt > randomBetween(900, 2400)) {
        const yaw = this.bot.entity.yaw + randomBetween(-0.10, 0.10);
        const pitch = clamp(this.bot.entity.pitch + randomBetween(-0.045, 0.045), -1.2, 1.2);
        this.bot.look(yaw, pitch, true).catch(() => {});
        this.lastLookAt = now;
      }
      // Sprint only on longer, safe travel segments; avoid constant sprinting.
      if (now - this.lastSprintDecision > randomBetween(1800, 3600)) {
        const moving = Boolean(this.bot.pathfinder?.isMoving?.());
        const health = this.bot.health ?? 20;
        const safe = health > 8 && (this.bot.food ?? 20) > 6;
        try { this.bot.setControlState("sprint", moving && safe && Math.random() < 0.62); } catch {}
        this.lastSprintDecision = now;
      }
      this.timer = setTimeout(tick, randomBetween(this.minPauseMs, this.maxPauseMs));
    };
    this.timer = setTimeout(tick, randomBetween(this.minPauseMs, this.maxPauseMs));
  }

  stop() {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    try { this.bot.setControlState("sprint", false); } catch {}
  }
}

function randomBetween(min, max) { return min + Math.random() * (max - min); }
function clamp(value, min, max) { return Math.max(min, Math.min(max, value)); }
