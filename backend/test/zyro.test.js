import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdaptiveBrain } from "../src/zyro/adaptive-brain.js";
import { AIGateway } from "../src/zyro/ai-gateway.js";

test("adaptive brain learns from outcomes and persists them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "zyro-brain-"));
  const file = join(dir, "learning.json");
  try {
    const brain = await new AdaptiveBrain({ file, exploration: 0 }).load();
    const state = { role: "vanguard", situation: "under-pressure", health: 15, food: 18, nearbyThreats: 2, terrain: "stone" };
    brain.recordOutcome(state, "retreat", -1);
    brain.recordOutcome(state, "hold", 0.8);
    assert.equal(brain.chooseAction(state, ["retreat", "hold"]), "hold");
    await brain.save();

    const restored = await new AdaptiveBrain({ file, exploration: 0 }).load();
    assert.equal(restored.chooseAction(state, ["retreat", "hold"]), "hold");
    assert.ok((await readFile(file, "utf8")).includes("hold"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AI gateway fails closed when no OpenRouter key is configured", async () => {
  const gateway = new AIGateway({ apiKey: "", dailyLimit: 2, perMinuteLimit: 2 });
  assert.equal(await gateway.complete({ key: "test", system: "s", user: "u" }), null);
  assert.equal(gateway.getStats().enabled, false);
});
