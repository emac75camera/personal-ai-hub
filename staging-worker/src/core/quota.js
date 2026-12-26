// Conservative atomic daily quota policy for Free-tier hosted staging.
// Fails closed with NO provider fallback and NO paid upgrade.
export const QUOTA_LIMITS = Object.freeze({
  dailyMaxRuns: 12,
  dailyMaxTokens: 24000, // Estimated input + output tokens (well below Workers AI 10,000 Neurons/day)
  maxPromptChars: 4000,
  maxTaskChars: 8000,
  maxOutputTokens: 2048,
  maxOutputChars: 65536,
});

export function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD
}

export function estimateTokens(text) {
  const len = String(text || "").length;
  return Math.max(1, Math.ceil(len / 4));
}

export function buildQuotaStatus(row) {
  const runsUsed = row ? Number(row.runs_used || 0) : 0;
  const tokensUsed = row ? Number(row.tokens_used || 0) : 0;
  return {
    day: row ? row.day : utcDayKey(),
    runs_used: runsUsed,
    runs_limit: QUOTA_LIMITS.dailyMaxRuns,
    tokens_used: tokensUsed,
    tokens_limit: QUOTA_LIMITS.dailyMaxTokens,
    max_prompt_chars: QUOTA_LIMITS.maxPromptChars,
    max_output_tokens: QUOTA_LIMITS.maxOutputTokens,
    max_output_chars: QUOTA_LIMITS.maxOutputChars,
    remaining_runs: Math.max(0, QUOTA_LIMITS.dailyMaxRuns - runsUsed),
    remaining_tokens: Math.max(0, QUOTA_LIMITS.dailyMaxTokens - tokensUsed),
    exhausted:
      runsUsed >= QUOTA_LIMITS.dailyMaxRuns || tokensUsed >= QUOTA_LIMITS.dailyMaxTokens,
  };
}
