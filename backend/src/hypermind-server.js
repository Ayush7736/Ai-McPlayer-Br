import express from "express";
import { timingSafeEqual } from "node:crypto";
import { SquadMind } from "./zyro/squad-mind.js";
import { AIGateway } from "./zyro/ai-gateway.js";
import { VoiceOutput } from "./zyro/voice-output.js";

const PORT = Number(process.env.HYPERMIND_PORT || 3100);
const HOST = process.env.HYPERMIND_HOST || "0.0.0.0";
const TOKEN = process.env.HYPERMIND_TOKEN || "";
if (TOKEN.length < 24) {
  throw new Error("HYPERMIND_TOKEN must be set to a random secret of at least 24 characters.");
}

const mind = new SquadMind({
  ttlMs: Number(process.env.HYPERMIND_TTL_MS || 30_000),
  maxMembers: Number(process.env.HYPERMIND_MAX_MEMBERS || 2048),
});
// This is the one global model gateway for every worker connected to this hub.
const aiGateway = new AIGateway({ brokerUrl: "", brokerToken: "" });
const voiceOutput = new VoiceOutput({ brokerUrl: "", brokerToken: "" });
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "128kb" }));

function authorized(req) {
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const left = Buffer.from(supplied);
  const right = Buffer.from(TOKEN);
  return left.length === right.length && timingSafeEqual(left, right);
}

app.use("/v1", (req, res, next) => {
  if (!authorized(req)) return res.status(401).json({ error: "unauthorized" });
  next();
});

app.get("/health", (_req, res) => res.json({
  status: "online",
  ...mind.getStats(),
  ai: aiGateway.getStats(),
  voice: voiceOutput.getStats(),
}));

app.post("/v1/observations", (req, res) => {
  const observations = req.body?.observations;
  if (!Array.isArray(observations) || observations.length > 128) {
    return res.status(400).json({ error: "observations must be an array with at most 128 entries" });
  }
  const accepted = mind.merge(observations);
  res.json({ accepted, ...mind.getStats() });
});

app.get("/v1/snapshot", (_req, res) => {
  res.json({ observations: mind.snapshot({ limit: 512 }).members, ...mind.getStats() });
});

app.post("/v1/snapshot", (req, res) => {
  const centers = Array.isArray(req.body?.centers) ? req.body.centers.slice(0, 32) : [];
  const radius = Math.max(16, Math.min(512, Number(req.body?.radius) || 96));
  res.json({
    observations: mind.snapshot({ centers, radius, limit: 128 }).members,
    ...mind.getStats(),
  });
});

app.post("/v1/speak", async (req, res) => {
  const body = req.body || {};
  if (
    typeof body.botUsername !== "string" || body.botUsername.length > 32 ||
    typeof body.text !== "string" || body.text.length > 260 ||
    typeof body.voice !== "string" || body.voice.length > 40
  ) {
    return res.status(400).json({ error: "invalid speech payload" });
  }
  const ok = await voiceOutput.speak(body);
  res.json({ ok, voice: voiceOutput.getStats() });
});

app.post("/v1/complete", async (req, res) => {
  const body = req.body || {};
  if (
    typeof body.key !== "string" || body.key.length > 220 ||
    typeof body.system !== "string" || body.system.length > 5000 ||
    typeof body.user !== "string" || body.user.length > 8000
  ) {
    return res.status(400).json({ error: "invalid completion payload" });
  }
  const text = await aiGateway.complete({
    key: body.key,
    system: body.system,
    user: body.user,
    maxTokens: Math.max(1, Math.min(256, Number(body.maxTokens) || 120)),
    temperature: Math.max(0, Math.min(1.2, Number(body.temperature) || 0.25)),
  });
  res.json({ text, ai: aiGateway.getStats() });
});

const server = app.listen(PORT, HOST, () =>
  console.log("[ZYRO-HYPERMIND] listening on", HOST + ":" + PORT)
);

function shutdown() {
  server.close(() => process.exit(0));
}
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
