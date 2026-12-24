/**
 * Tiny online neural policy for ZYRO navigation recovery.
 * A 6 -> 8 -> 3 MLP scores recovery actions. It learns from observed
 * path success/failure and persists weights locally between restarts.
 * This is an online contextual policy, not a pretrained Minecraft model.
 */
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";

const ACTIONS = ["direct-repath", "offset-repath", "jump-offset-repath"];
const INPUTS = 6;
const HIDDEN = 8;

export class NeuralPolicy {
  constructor({ file = "data/zyro-neural-policy.json", learningRate = 0.025, exploration = 0.12 } = {}) {
    this.file = file;
    this.learningRate = learningRate;
    this.exploration = exploration;
    this.weights = null;
    this.dirty = false;
    this.saveChain = Promise.resolve();
    this.lastDecision = null;
    this.resetWeights();
  }

  resetWeights() {
    const rand = () => (Math.random() - 0.5) * 0.24;
    this.weights = {
      w1: Array.from({ length: HIDDEN }, () => Array.from({ length: INPUTS }, rand)),
      b1: Array.from({ length: HIDDEN }, rand),
      w2: Array.from({ length: ACTIONS.length }, () => Array.from({ length: HIDDEN }, rand)),
      b2: Array.from({ length: ACTIONS.length }, rand),
      updates: 0,
    };
  }

  async load() {
    try {
      const saved = JSON.parse(await readFile(this.file, "utf8"));
      if (saved?.w1?.length === HIDDEN && saved?.w2?.length === ACTIONS.length) {
        this.weights = saved;
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    return this;
  }

  features(state = {}) {
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, Number(v) || 0));
    return [
      clamp(state.health, 0, 20) / 20,
      clamp(state.food, 0, 20) / 20,
      clamp(state.distance, 0, 32) / 32,
      clamp(state.stuckSeconds, 0, 30) / 30,
      state.hasTarget ? 1 : 0,
      state.inCave ? 1 : 0,
    ];
  }

  forward(input) {
    const { w1, b1, w2, b2 } = this.weights;
    const hidden = w1.map((row, i) => Math.tanh(row.reduce((sum, weight, j) => sum + weight * input[j], b1[i])));
    const output = w2.map((row, i) => row.reduce((sum, weight, j) => sum + weight * hidden[j], b2[i]));
    return { hidden, output };
  }

  choose(state = {}) {
    const input = this.features(state);
    const { output } = this.forward(input);
    let index;
    if (Math.random() < this.exploration) {
      index = Math.floor(Math.random() * ACTIONS.length);
    } else {
      index = output.indexOf(Math.max(...output));
    }
    this.lastDecision = { input, action: ACTIONS[index], index };
    return ACTIONS[index];
  }

  learn(reward, decision = this.lastDecision) {
    if (!decision) return;
    const target = Math.max(-1, Math.min(1, Number(reward) || 0));
    const { input, index } = decision;
    const { hidden, output } = this.forward(input);
    const error = Math.max(-2, Math.min(2, target - output[index]));
    const rate = this.learningRate;
    const oldW2 = [...this.weights.w2[index]];

    this.weights.b2[index] += rate * error;
    for (let h = 0; h < HIDDEN; h++) {
      this.weights.w2[index][h] += rate * error * hidden[h];
      const hiddenError = error * oldW2[h] * (1 - hidden[h] * hidden[h]);
      this.weights.b1[h] += rate * hiddenError;
      for (let i = 0; i < INPUTS; i++) {
        this.weights.w1[h][i] += rate * hiddenError * input[i];
      }
    }
    this.weights.updates += 1;
    this.dirty = true;
    this.lastDecision = null;
  }

  async save() {
    if (!this.dirty) return;
    this.saveChain = this.saveChain.catch(() => {}).then(async () => {
      const snapshot = JSON.stringify(this.weights);
      this.dirty = false;
      const temp = this.file + ".tmp";
      try {
        await mkdir(dirname(this.file), { recursive: true });
        await writeFile(temp, snapshot, "utf8");
        await rename(temp, this.file);
      } catch (error) {
        this.dirty = true;
        throw error;
      }
    });
    return this.saveChain;
  }

  getStats() {
    return { type: "online-mlp", actions: ACTIONS, updates: this.weights.updates, enabled: true };
  }
}
