import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeuralPolicy } from "../src/zyro/neural-policy.js";

test("neural policy chooses a recovery action and updates its weights", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zyro-neural-"));
  const file = join(dir, "policy.json");
  try {
    const policy = await new NeuralPolicy({ file, exploration: 0 }).load();
    const action = policy.choose({
      health: 14, food: 18, distance: 12, stuckSeconds: 6,
      hasTarget: true, inCave: false,
    });
    assert.ok(["direct-repath", "offset-repath", "jump-offset-repath"].includes(action));
    const before = JSON.stringify(policy.weights);
    policy.learn(0.8);
    assert.notEqual(JSON.stringify(policy.weights), before);
    assert.equal(policy.getStats().updates, 1);
    await policy.save();

    const restored = await new NeuralPolicy({ file, exploration: 0 }).load();
    assert.equal(restored.getStats().updates, 1);
    assert.equal(JSON.parse(await readFile(file, "utf8")).updates, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
