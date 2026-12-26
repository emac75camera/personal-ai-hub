// Provider interface contract for Personal AI Hub.
// Any provider adapter (local Ollama, Cloudflare Workers AI, or future opt-in APIs)
// must implement:
//   - name: string
//   - defaultModel: string
//   - isConfigured(): boolean
//   - status(): Promise<{ connected: boolean, provider: string, model: string, note: string }>
//   - generate({ systemPrompt, userPrompt, model, maxTokens }): Promise<{
//       text: string,
//       model: string,
//       provider: string,
//       inputTokens: number,
//       outputTokens: number,
//       latencyMs: number
//     }>
export function assertProvider(provider) {
  if (!provider || typeof provider.generate !== "function" || typeof provider.status !== "function") {
    throw new Error("AI provider adapter must implement generate() and status()");
  }
  return provider;
}
