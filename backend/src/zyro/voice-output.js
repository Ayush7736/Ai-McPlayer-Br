/**
 * Optional local TTS -> Simple Voice Chat bridge.
 * Kokoro-FastAPI returns raw 24 kHz PCM; the Paper bridge resamples and plays
 * it from the Mineflayer bot's server-side player entity.
 */
export class VoiceOutput {
  constructor({
    enabled = process.env.ZYRO_VOICE_ENABLED === "true",
    mode = process.env.ZYRO_VOICE_MODE || "both",
    ttsUrl = process.env.ZYRO_TTS_URL || "http://127.0.0.1:8880/v1/audio/speech",
    ttsModel = process.env.ZYRO_TTS_MODEL || "kokoro",
    bridgeUrl = process.env.ZYRO_VOICE_BRIDGE_URL || "http://127.0.0.1:8765",
    bridgeToken = process.env.ZYRO_VOICE_BRIDGE_TOKEN || "",
    brokerUrl = process.env.HYPERMIND_URL,
    brokerToken = process.env.HYPERMIND_TOKEN,
    timeoutMs = Number(process.env.ZYRO_TTS_TIMEOUT_MS || 20_000),
    queueMax = 16,
  } = {}) {
    this.brokerUrl = String(brokerUrl || "").replace(/\/$/, "");
    this.brokerToken = brokerToken || "";
    this.enabled = enabled && Boolean(bridgeToken || (this.brokerUrl && this.brokerToken));
    this.brokered = Boolean(this.brokerUrl && this.brokerToken);
    this.mode = ["text", "voice", "both"].includes(mode) ? mode : "both";
    this.ttsUrl = ttsUrl;
    this.ttsModel = ttsModel;
    this.bridgeUrl = String(bridgeUrl).replace(/\/$/, "");
    this.bridgeToken = bridgeToken;
    this.timeoutMs = timeoutMs;
    this.queueMax = queueMax;
    this.queue = [];
    this.active = false;
    this.spoken = 0;
    this.failed = 0;
    this.dropped = 0;
    this.lastError = null;
  }

  isEnabled() {
    return this.enabled;
  }

  async speak({ botUsername, text, voice = "af_bella" }) {
    const input = String(text || "").trim().slice(0, 260);
    if (!this.enabled || !input || !botUsername) return false;
    if (this.brokered) return this.#speakThroughBroker({
      botUsername: String(botUsername).slice(0, 32),
      text: input,
      voice,
    });
    if (this.queue.length >= this.queueMax) {
      this.dropped++;
      return false;
    }
    return new Promise((resolve) => {
      this.queue.push({ botUsername: String(botUsername).slice(0, 32), input, voice, resolve });
      void this.#drain();
    });
  }

  async #speakThroughBroker(item) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs + 5000);
    try {
      const response = await fetch(this.brokerUrl + "/v1/speak", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: "Bearer " + this.brokerToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(item),
      });
      if (!response.ok) {
        this.failed++;
        return false;
      }
      const payload = await response.json();
      if (payload.ok === true) {
        this.spoken++;
        this.lastError = null;
        return true;
      }
      this.failed++;
      return false;
    } catch (error) {
      this.lastError = String(error?.message || error).slice(0, 180);
      this.failed++;
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  async #drain() {
    if (this.active) return;
    this.active = true;
    while (this.queue.length) {
      const item = this.queue.shift();
      let success = false;
      try {
        success = await this.#synthesizeAndSend(item);
        if (success) this.spoken++;
        else this.failed++;
      } catch (error) {
        this.failed++;
        this.lastError = String(error?.message || error).slice(0, 180);
      }
      item.resolve(success);
    }
    this.active = false;
  }

  async #synthesizeAndSend(item) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const generated = await fetch(this.ttsUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.ttsModel,
          input: item.input,
          voice: item.voice,
          response_format: "pcm",
          speed: 1.0,
        }),
        signal: controller.signal,
      });
      if (!generated.ok) throw new Error("TTS returned HTTP " + generated.status);
      const pcm = await generated.arrayBuffer();
      if (pcm.byteLength < 2 || pcm.byteLength > 1_500_000) {
        throw new Error("TTS audio size is outside the accepted range");
      }
      const delivered = await fetch(this.bridgeUrl + "/v1/speak", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + this.bridgeToken,
          "Content-Type": "application/octet-stream",
          "X-Zyro-Bot": item.botUsername,
          "X-Zyro-Sample-Rate": "24000",
          "X-Zyro-Voice": String(item.voice).slice(0, 40),
        },
        body: pcm,
        signal: controller.signal,
      });
      if (!delivered.ok) throw new Error("Voice bridge returned HTTP " + delivered.status);
      this.lastError = null;
      return true;
    } finally {
      clearTimeout(timeout);
    }
  }

  getStats() {
    return {
      enabled: this.enabled,
      brokered: this.brokered,
      mode: this.mode,
      spoken: this.spoken,
      failed: this.failed,
      dropped: this.dropped,
      queued: this.queue.length,
      lastError: this.lastError,
    };
  }
}
