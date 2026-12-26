// Cloudflare Workers AI adapter (FREE tier only, no fallback, no paid upgrades).
import { estimateTokens, QUOTA_LIMITS } from "../../core/quota.js";

export const DEFAULT_WORKERS_AI_MODEL = "@cf/qwen/qwen2.5-coder-32b-instruct";

export class WorkersAIProvider {
  constructor(aiBinding, { model = DEFAULT_WORKERS_AI_MODEL } = {}) {
    this.ai = aiBinding || null;
    this.name = "cloudflare-workers-ai";
    this.defaultModel = model;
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

  async generate({ systemPrompt, userPrompt, model, maxTokens }) {
    if (!this.isConfigured()) {
      throw new Error("Workers AI binding is not available. No fallback configured.");
    }
    const targetModel = model || this.defaultModel;
    const boundedMaxTokens = Math.min(
      Math.max(64, Number(maxTokens) || QUOTA_LIMITS.maxOutputTokens),
      QUOTA_LIMITS.maxOutputTokens
    );
    const messages = [
      { role: "system", content: String(systemPrompt || "") },
      { role: "user", content: String(userPrompt || "") },
    ];

    const start = Date.now();
    const res = await this.ai.run(targetModel, {
      messages,
      max_tokens: boundedMaxTokens,
      temperature: 0.2,
    });
    const latencyMs = Date.now() - start;

    let text = "";
    if (typeof res === "string") {
      text = res;
    } else if (res && typeof res.response === "string") {
      text = res.response;
    } else if (res && res.choices && res.choices[0] && res.choices[0].message) {
      text = String(res.choices[0].message.content || "");
    } else if (res && typeof res.output_text === "string") {
      text = res.output_text;
    }

    const inputTokens =
      (res && res.usage && Number(res.usage.prompt_tokens)) ||
      estimateTokens(systemPrompt + "\n" + userPrompt);
    const outputTokens =
      (res && res.usage && Number(res.usage.completion_tokens)) || estimateTokens(text);

    return {
      text: text.trim(),
      model: targetModel,
      provider: this.name,
      inputTokens,
      outputTokens,
      latencyMs,
    };
  }
}
