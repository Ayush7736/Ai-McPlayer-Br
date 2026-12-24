import test from "node:test";
import assert from "node:assert/strict";
import { SquadMind } from "../src/zyro/squad-mind.js";
import { resolvePersonality, buildPersonalityPrompt } from "../src/zyro/personality.js";

test("SquadMind shares structured state without a chat transcript", () => {
  const mind = new SquadMind({ ttlMs: 5000 });
  assert.equal(mind.observe({
    workerId: "worker-a",
    squadId: "north",
    botId: "vanguard-01",
    username: "Vanguard01",
    role: "vanguard",
    position: { x: 12.25, y: 64, z: -8, dimension: "overworld" },
    health: 17,
    food: 19,
    mode: "roam",
  }), true);
  assert.equal(mind.observe({
    workerId: "worker-b",
    squadId: "north",
    botId: "seraph-01",
    username: "Seraph01",
    role: "seraph",
    position: { x: 14, y: 64, z: -8, dimension: "overworld" },
    health: 20,
    food: 20,
    mode: "follow-owner",
  }), true);
  assert.equal(mind.snapshot({ squadId: "north" }).memberCount, 2);
  assert.equal(mind.snapshot({ squadId: "south" }).memberCount, 0);
  assert.equal(mind.snapshot({ squadId: "north", excludeBotId: "vanguard-01" }).members[0].botId, "seraph-01");
});

test("personality profiles stay separate from the shared tactical mind", () => {
  const profile = resolvePersonality("seraph", "speaks softly and checks allies first");
  assert.equal(profile.id, "seraph");
  assert.equal(profile.voice, "af_heart");
  const prompt = buildPersonalityPrompt("Seraph01", "seraph", profile);
  assert.match(prompt, /speaks softly/);
  assert.match(prompt, /squad blackboard/);
});

 
test("SquadMind spatial snapshots only return nearby same-dimension allies", () => {
  const mind = new SquadMind({ ttlMs: 5000 });
  mind.observe({workerId:"w1",squadId:"north",botId:"near",position:{x:10,y:64,z:10,dimension:"overworld"},health:7});
  mind.observe({workerId:"w2",squadId:"north",botId:"far",position:{x:500,y:64,z:500,dimension:"overworld"},health:20});
  mind.observe({workerId:"w3",squadId:"north",botId:"nether",position:{x:11,y:64,z:10,dimension:"the_nether"},health:20});
  const result = mind.snapshot({
    squadId:"north",
    centers:[{squadId:"north",x:0,y:64,z:0,dimension:"overworld"}],
    radius:96,
    limit:128
  });
  assert.deepEqual(result.members.map((member)=>member.botId),["near"]);
});
