// Platform-independent deterministic Coordinator router.
// Zero extra AI calls, zero tokens spent on routing.
// Only routes among tools that actually exist in this hub:
//   1. deterministic calculator (= / calc: prefix)
//   2. widget builder (single-file HTML/CSS/JS saved for sandboxed preview)
//   3. general coordinator text response
// Explicit user-selected roles (research, development, review, dashboard, widget)
// are always respected without overriding them.
import { tryCalculate } from "./calculator.js";

const WIDGET_EXPLICIT_RE = /\b(widget|single[- ]file\s+html|self[- ]contained\s+html|html\s*\/\s*css\s*\/\s*js|html\s+app|html\s+tool|interactive\s+html)\b/i;
const BUILD_VERB_RE = /\b(build|create|make|generate|design|code|write)\b/i;
const INTERACTIVE_UI_RE = /\b(timer|stopwatch|hourglass|pomodoro|countdown|counter|clicker|converter|checklist|to[- ]?do(?:\s+list|\s+app)?|scoreboard|clock|tracker|quiz|flashcard|spinner|dice|picker|wheel|kanban|board|habit\s+tracker|unit\s+converter|color\s+picker|tip\s+calculator|mortgage\s+calculator|study\s+timer)\b/i;
const PURE_QUESTION_RE = /^\s*(what|why|how|when|where|who|explain|describe|compare|summarize|list|tell\s+me)\b/i;

export function isWidgetRequest(prompt) {
  const text = String(prompt || "").trim();
  if (!text) return false;
  if (WIDGET_EXPLICIT_RE.test(text)) {
    // Avoid routing pure questions like "what is a widget?" into code generation.
    if (PURE_QUESTION_RE.test(text) && !BUILD_VERB_RE.test(text)) return false;
    return true;
  }
  if (BUILD_VERB_RE.test(text) && INTERACTIVE_UI_RE.test(text)) {
    return true;
  }
  return false;
}

export function resolveExecutionRoute(task) {
  const prompt = String(task?.prompt || "").trim();
  const requestedRole = String(task?.role || "coordinator");

  // 1. Deterministic calculator runs for any role (0 AI tokens, 0 quota).
  const calc = tryCalculate(prompt);
  if (calc) {
    return {
      route: "calculator",
      effectiveRole: requestedRole,
      autoRouted: requestedRole === "coordinator",
      reason: "Matched bounded arithmetic prefix (= or calc:); evaluated without AI tokens.",
      calc,
    };
  }

  // 2. Respect explicit non-coordinator role selections.
  if (requestedRole !== "coordinator") {
    return {
      route: requestedRole === "widget" ? "widget" : "text",
      effectiveRole: requestedRole,
      autoRouted: false,
      reason: `User selected ${requestedRole} role explicitly.`,
      calc: null,
    };
  }

  // 3. Coordinator auto-routes interactive HTML/widget build requests to widget builder.
  if (isWidgetRequest(prompt)) {
    return {
      route: "widget",
      effectiveRole: "widget",
      autoRouted: true,
      reason: "Coordinator detected interactive widget build request and routed to Widget builder.",
      calc: null,
    };
  }

  // 4. Default to general coordinator text response (no shell/web/external tools).
  return {
    route: "text",
    effectiveRole: "coordinator",
    autoRouted: false,
    reason: "Coordinator handled as general text task.",
    calc: null,
  };
}
