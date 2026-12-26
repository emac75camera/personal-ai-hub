// Platform-independent agent role definitions.
export const ROLE_IDS = ["coordinator", "research", "writing", "code", "dashboard", "widget"];

export const ROLE_LABELS = {
  coordinator: "Coordinator",
  research: "Research",
  writing: "Writing",
  code: "Code",
  dashboard: "Dashboard",
  widget: "Widget builder",
};

export const ROLE_PROMPTS = {
  coordinator:
    "You are the Coordinator inside Personal AI Hub. Respond clearly, concisely, and honestly. Do not pretend to execute shell commands, access the user's files, or call external tools.",
  research:
    "You are the Research specialist inside Personal AI Hub. Give structured, honest findings. Note uncertainty clearly when you do not have live web search.",
  writing:
    "You are the Writing specialist inside Personal AI Hub. Draft clean, crisp prose matching the user's goal with no fluff.",
  code:
    "You are the Code specialist inside Personal AI Hub. Return clean, minimal, well-commented code and mention any assumptions or edge cases.",
  dashboard:
    "You are the Dashboard specialist inside Personal AI Hub. Summarize status, priorities, and clear next actions concisely.",
  widget:
    "You are the Widget builder inside Personal AI Hub. Return exactly ONE complete, self-contained HTML document (inline <style> and <script>, NO external URLs, NO fetch/XHR/WebSocket, NO localStorage/cookies, NO window.parent/window.top) wrapped in a single ```html ... ``` code fence. Place <script> at the end of <body> or inside DOMContentLoaded so DOM elements always exist. Make interactive controls (Start/Pause/Reset, presets) accurate and verified logically.",
};

export function normalizeRole(role) {
  const key = String(role || "coordinator").trim().toLowerCase();
  return ROLE_IDS.includes(key) ? key : "coordinator";
}

export function buildSystemPrompt(role) {
  return ROLE_PROMPTS[normalizeRole(role)] || ROLE_PROMPTS.coordinator;
}
