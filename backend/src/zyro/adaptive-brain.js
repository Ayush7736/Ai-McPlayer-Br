/**
 * Local adaptive policy: learns from outcomes without calling an LLM.
 * Use one brain per bot role (or one shared brain per squad role).
 */
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

export class AdaptiveBrain {
  constructor({ file = "data/zyro-learning.json", exploration = 0.08 } = {}) {
    this.file = file;
    this.exploration = exploration;
    this.table = new Map();
    this.dirty = false;
    this.saveChain = Promise.resolve();
  }

  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8"));
      for (const [state, actions] of Object.entries(parsed)) {
        this.table.set(state, new Map(Object.entries(actions)));
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return this;
  }

  chooseAction(state, actions) {
    if (!actions?.length) return null;
    const key = normalizeState(state);
    const values = this.table.get(key) || new Map();
    if (Math.random() < this.exploration) return actions[Math.floor(Math.random() * actions.length)];
    return [...actions].sort((a, b) =>
      (values.get(b)?.value ?? 0) - (values.get(a)?.value ?? 0)
    )[0];
  }

  recordOutcome(state, action, reward, { alpha = 0.18 } = {}) {
    const key = normalizeState(state);
    if (!this.table.has(key)) this.table.set(key, new Map());
    const actions = this.table.get(key);
    const old = actions.get(action) || { value: 0, attempts: 0, failures: 0 };
    const boundedReward = Math.max(-1, Math.min(1, Number(reward) || 0));
    actions.set(action, {
      value: old.value + alpha * (boundedReward - old.value),
      attempts: old.attempts + 1,
      failures: old.failures + (boundedReward < 0 ? 1 : 0),
    });
    this.dirty = true;
  }

  async save() {
    if (!this.dirty) return;
    this.saveChain = this.saveChain.catch(() => {}).then(async () => {
      // Snapshot and clear dirty before awaiting I/O. New outcomes recorded
      // during the write set dirty again and will be included in the next save.
      const serializable = Object.fromEntries([...this.table].map(([state, actions]) =>
        [state, Object.fromEntries(actions)]));
      this.dirty = false;
      const temp = this.file + ".tmp";
      try {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(temp, JSON.stringify(serializable), "utf8");
        await rename(temp, this.file);
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
    return this.saveChain;
  }

  /** Convert an observed mistake into a negative reward for the action that caused it. */
  learnFromMistake(state, action, severity = 1) {
    this.recordOutcome(state, action, -Math.max(0.1, Math.min(1, severity)));
  }

  /** Reward actions that achieve their objective without damage or stuck time. */
  learnFromSuccess(state, action, quality = 1) {
    this.recordOutcome(state, action, Math.max(0.1, Math.min(1, quality)));
  }
}

function normalizeState(state) {
  if (typeof state === "string") return state.slice(0, 180);
  const compact = {
    role: state?.role || "general",
    situation: state?.situation || "idle",
    healthBand: Math.floor((state?.health ?? 20) / 5),
    foodBand: Math.floor((state?.food ?? 20) / 5),
    nearbyThreats: Math.min(3, state?.nearbyThreats ?? 0),
    terrain: state?.terrain || "unknown",
  };
  return JSON.stringify(compact);
}
