/**
 * Shared OpenRouter gateway. One instance per worker process, never per bot.
 * Routine movement and survival decisions must not call an LLM.
 */
export class AIGateway {
  constructor({
    apiKey = process.env.OPENROUTER_API_KEY,
    model = process.env.OPENROUTER_MODEL || "openrouter/free",
    brokerUrl = process.env.HYPERMIND_URL,
    brokerToken = process.env.HYPERMIND_TOKEN,
    dailyLimit = Number(process.env.AI_DAILY_LIMIT || 35),
    perMinuteLimit = Number(process.env.AI_PER_MINUTE_LIMIT || 12),
    concurrency = 1,
    cacheTtlMs = 60_000,
    timeoutMs = 12_000,
    queueMax = 64,
    cacheMax = 500,
  } = {}) {
    this.apiKey = apiKey;
    this.model = model;
    this.brokerUrl = String(brokerUrl || "").replace(/\\/$/, "");
    this.brokerToken = brokerToken || "";
    this.dailyLimit = Math.max(0, Math.min(45, dailyLimit));
    this.perMinuteLimit = Math.max(1, Math.min(18, perMinuteLimit));
    this.concurrency = Math.max(1, concurrency);
    this.cacheTtlMs = cacheTtlMs;
    this.timeoutMs = timeoutMs;
    this.queueMax = queueMax;
    this.cacheMax = cacheMax;
    this.cache = new Map();
    this.inFlight = new Map();
    this.queue = [];
    this.active = 0;
    this.minuteWindow = [];
    this.day = new Date().toISOString().slice(0, 10);
    this.dailyCount = 0;
    this.failures = 0;
    this.cooldownUntil = 0;
  }

  getStats() {
    this.#rollDay();
    this.#rollMinute();
    return {
      enabled: Boolean(this.apiKey || (this.brokerUrl && this.brokerToken)),
      brokered: Boolean(this.brokerUrl && this.brokerToken),
      model: this.model,
      dailyUsed: this.dailyCount,
      dailyLimit: this.dailyLimit,
      minuteUsed: this.minuteWindow.length,
      minuteLimit: this.perMinuteLimit,
      queued: this.queue.length,
      active: this.active,
      cooldownUntil: this.cooldownUntil || null,
    };
  }

  async complete({ key, system, user, maxTokens = 180, temperature = 0.25 }) {
    if (!key) return null;
    if (this.brokerUrl && this.brokerToken) {
      return this.#completeThroughBroker({ key, system, user, maxTokens, temperature });
    }
    if (!this.apiKey) return null;
    const cacheKey = key + ":" + simpleHash(system + "|" + user);
    for (const [entryKey, entry] of this.cache) {
      if (entry.expires <= Date.now()) this.cache.delete(entryKey);
    }
    const cached = this.cache.get(cacheKey);
    if (cached) return cached.value;
    if (this.inFlight.has(cacheKey)) return this.inFlight.get(cacheKey);
    if (this.queue.length >= this.queueMax) return null;

    const task = new Promise((resolve) => {
      this.queue.push({ resolve, cacheKey, system, user, maxTokens, temperature });
      this.#drain();
    });
    this.inFlight.set(cacheKey, task);
    const value = await task;
    this.inFlight.delete(cacheKey);
    if (value) {
      this.cache.set(cacheKey, { value, expires: Date.now() + this.cacheTtlMs });
      while (this.cache.size > this.cacheMax) {
        this.cache.delete(this.cache.keys().next().value);
      }
    }
    return value;
  }

  #rollDay() {
    const day = new Date().toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.dailyCount = 0;
    }
  }

  #rollMinute() {
    const cutoff = Date.now() - 60_000;
    this.minuteWindow = this.minuteWindow.filter((time) => time > cutoff);
  }

  #drain() {
    while (this.active < this.concurrency && this.queue.length) {
      this.#rollDay();
      this.#rollMinute();
      if (Date.now() < this.cooldownUntil ||
          this.dailyCount >= this.dailyLimit ||
          this.minuteWindow.length >= this.perMinuteLimit) {
        const pending = this.queue.splice(0);
        for (const item of pending) item.resolve(null);
        return;
      }
      const item = this.queue.shift();
      this.active++;
      this.dailyCount++;
      this.minuteWindow.push(Date.now());
      this.#request(item).then(item.resolve).finally(() => {
        this.active--;
        this.#drain();
      });
    }
  }

  async #completeThroughBroker({ key, system, user, maxTokens, temperature }) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.brokerUrl + "/v1/complete", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: "Bearer " + this.brokerToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ key, system, user, maxTokens, temperature }),
      });
      if (!response.ok) return null;
      const payload = await response.json();
      return typeof payload.text === "string" ? payload.text : null;
    } catch {
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  async #request({ system, user, maxTokens, temperature }) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        signal: controller.signal,
        headers: {
          Authorization: "Bearer " + this.apiKey,
          "Content-Type": "application/json",
          "HTTP-Referer": process.env.OPENROUTER_SITE_URL || "https://github.com/Ayush7736/Ai-McPlayer-Br",
          "X-Title": "ZYRO Minecraft Bot Framework",
        },
        body: JSON.stringify({
          model: this.model,
          messages: [
            { role: "system", content: system },
            { role: "user", content: user },
          ],
          max_tokens: maxTokens,
          temperature,
        }),
      });
      if (response.status === 429) {
        const retry = Number(response.headers.get("retry-after") || 30);
        this.cooldownUntil = Date.now() + Math.min(300_000, retry * 1000);
        return null;
      }
      if (!response.ok) {
        if (response.status >= 500) this.#backoff();
        return null;
      }
      const data = await response.json();
      this.failures = 0;
      return data.choices?.[0]?.message?.content?.trim() || null;
    } catch {
      this.#backoff();
      return null;
    } finally {
      clearTimeout(timeout);
    }
  }

  #backoff() {
    this.failures++;
    this.cooldownUntil = Date.now() +
      Math.min(120_000, 1000 * (2 ** Math.min(7, this.failures)));
  }
}

function simpleHash(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  }
  return (hash >>> 0).toString(36);
}
