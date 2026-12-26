// Cloudflare Workers AI adapter (FREE tier only, no fallback, no paid upgrades).
import { estimateTokens, QUOTA_LIMITS } from "../../core/quota.js";

export const DEFAULT_WORKERS_AI_MODEL = "@cf/qwen/qwen2.5-coder-32b-instruct";
export const DEFAULT_PROVIDER_TIMEOUT_MS = 25000;

function extractTextFromResult(res) {
  if (typeof res === "string") return res;
  if (res && typeof res === "object") {
    if (typeof res.response === "string") return res.response;
    if (
      Array.isArray(res.choices) &&
      res.choices[0] &&
      res.choices[0].message &&
      typeof res.choices[0].message.content === "string"
    ) {
      return res.choices[0].message.content;
    }
    if (typeof res.output_text === "string") return res.output_text;
  }
  throw new Error("Workers AI returned a malformed response payload.");
}

function safeTokenCount(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n >= 0 ? Math.ceil(n) : fallback;
}

export class WorkersAIProvider {
  constructor(
    aiBinding,
    { model = DEFAULT_WORKERS_AI_MODEL, timeoutMs = DEFAULT_PROVIDER_TIMEOUT_MS } = {}
  ) {
    this.ai = aiBinding || null;
    this.name = "cloudflare-workers-ai";
    this.defaultModel = model;
    this.timeoutMs = Math.max(100, Number(timeoutMs) || DEFAULT_PROVIDER_TIMEOUT_MS);
  }

  isConfigured() {
    return Boolean(this.ai && typeof this.ai.run === "function");
  }

  async status() {
    if (!this.isConfigured()) {
      return {
        connected: false,
        reachable: false,
        model_ready: false,
        configured_model: this.defaultModel,
        models: [],
        base_url: "cloudflare-workers-ai-free",
        error: "Workers AI binding not configured.",
        provider: this.name,
        model: this.defaultModel,
        note: "Workers AI binding not configured.",
        off_device: true,
        free_tier_only: true,
      };
    }
    return {
      connected: true,
      reachable: true,
      model_ready: true,
      configured_model: this.defaultModel,
      models: [this.defaultModel],
      base_url: "cloudflare-workers-ai-free",
      error: null,
      provider: this.name,
      model: this.defaultModel,
      note: "Cloudflare Workers AI Free tier ready (explicit off-device processing; no fallback, no paid upgrade).",
      off_device: true,
      free_tier_only: true,
    };
  }

  async generate({ systemPrompt, userPrompt, model, maxTokens, timeoutMs }) {
    if (!this.isConfigured()) {
      throw new Error("Workers AI binding is not available. No fallback configured.");
    }
    const targetModel = model || this.defaultModel;
    const boundedMaxTokens = Math.min(
      Math.max(64, Number(maxTokens) || QUOTA_LIMITS.maxOutputTokens),
      QUOTA_LIMITS.maxOutputTokens
    );
    const limitMs = Math.max(50, Number(timeoutMs) || this.timeoutMs);
    const messages = [
      { role: "system", content: String(systemPrompt || "") },
      { role: "user", content: String(userPrompt || "") },
    ];

    const start = Date.now();
    let timer = null;
    let res;
    try {
      res = await Promise.race([
        this.ai.run(targetModel, {
          messages,
          max_tokens: boundedMaxTokens,
          temperature: 0.2,
        }),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Workers AI request timed out after ${limitMs}ms.`));
          }, limitMs);
        }),
      ]);
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
    const latencyMs = Date.now() - start;

    const text = extractTextFromResult(res).trim();
    if (!text) {
      throw new Error("Workers AI returned an empty response.");
    }

    const inputTokens = safeTokenCount(
      res && typeof res === "object" && res.usage ? res.usage.prompt_tokens : undefined,
      estimateTokens(systemPrompt + "\n" + userPrompt)
    );
    const outputTokens = safeTokenCount(
      res && typeof res === "object" && res.usage ? res.usage.completion_tokens : undefined,
      estimateTokens(text)
    );

    return {
      text,
      model: targetModel,
      provider: this.name,
      inputTokens,
      outputTokens,
      latencyMs,
    };
  }
}
