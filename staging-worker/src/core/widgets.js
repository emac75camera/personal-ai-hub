// Pure JS widget HTML extraction, static warning scan, CSP wrapping, and starter hourglass.
// Default-deny isolation: generated HTML is NEVER executed on the backend or same-origin.

export const MAX_WIDGET_BYTES = 128 * 1024;
export const SANDBOX_ATTRIBUTE = "allow-scripts";
export const WIDGET_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";
export const WIDGET_LIMITATIONS =
  "Widgets run inside an opaque-origin iframe sandbox (allow-scripts only, strict CSP blocking network/storage/parent access). A browser iframe sandbox cannot guarantee stopping infinite JavaScript CPU loops or browser tab hangs — use Stop / Clear or close the tab if a widget stalls.";

export const STARTER_HOURGLASS_ID = "starter-hourglass-120s";
export const STARTER_HOURGLASS_TITLE = "120-Second Hourglass (Starter Widget)";

export const STARTER_HOURGLASS_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>120-Second Hourglass</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #101511;
    color: #e9eee8;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 18px;
  }
  .card {
    width: 100%;
    max-width: 340px;
    background: #171f19;
    border: 1px solid #2c3b2e;
    border-radius: 16px;
    padding: 20px;
    text-align: center;
    box-shadow: 0 12px 30px rgba(0,0,0,0.35);
  }
  .clock {
    font-size: 40px;
    font-weight: 700;
    letter-spacing: 0.04em;
    font-variant-numeric: tabular-nums;
    margin: 8px 0 4px;
    color: #b8e58c;
  }
  .status {
    font-size: 13px;
    color: #9ab09d;
    min-height: 18px;
    margin-bottom: 14px;
  }
  svg { width: 150px; height: 190px; display: block; margin: 0 auto 6px; }
  .controls, .presets {
    display: flex;
    gap: 8px;
    justify-content: center;
    flex-wrap: wrap;
    margin-top: 10px;
  }
  button {
    border: 1px solid #354738;
    background: #202b22;
    color: #e9eee8;
    border-radius: 10px;
    padding: 8px 14px;
    font-size: 13px;
    font-weight: 600;
    cursor: pointer;
  }
  button.primary {
    background: #b8e58c;
    color: #111811;
    border-color: #b8e58c;
  }
  button.preset {
    padding: 5px 10px;
    font-size: 12px;
    color: #b9cbb9;
  }
  button:disabled { opacity: 0.5; cursor: default; }
</style>
</head>
<body>
  <div class="card">
    <svg viewBox="0 0 160 200" aria-label="Animated hourglass">
      <defs>
        <clipPath id="top-bulb"><path d="M36 22 H124 Q124 72 86 98 H74 Q36 72 36 22 Z" /></clipPath>
        <clipPath id="bot-bulb"><path d="M74 102 H86 Q124 128 124 178 H36 Q36 128 74 102 Z" /></clipPath>
      </defs>
      <rect x="24" y="12" width="112" height="10" rx="5" fill="#4f6653" />
      <rect x="24" y="178" width="112" height="10" rx="5" fill="#4f6653" />
      <path d="M36 22 H124 Q124 72 86 98 Q124 128 124 178 H36 Q36 128 74 98 Q36 72 36 22 Z"
            fill="#101712" stroke="#6c8570" stroke-width="3" />
      <rect id="sand-top" x="34" y="22" width="92" height="76" fill="#e6c36c" clip-path="url(#top-bulb)" />
      <rect id="sand-bot" x="34" y="178" width="92" height="0" fill="#e6c36c" clip-path="url(#bot-bulb)" />
      <line id="stream" x1="80" y1="98" x2="80" y2="178" stroke="#e6c36c" stroke-width="3" opacity="0" />
    </svg>
    <div class="clock" id="display">02:00</div>
    <div class="status" id="status">Ready</div>
    <div class="controls">
      <button type="button" class="primary" id="start-btn">Start</button>
      <button type="button" id="pause-btn" disabled>Pause</button>
      <button type="button" id="reset-btn">Reset</button>
    </div>
    <div class="presets">
      <button type="button" class="preset" data-seconds="10">0:10 test</button>
      <button type="button" class="preset" data-seconds="60">1:00</button>
      <button type="button" class="preset" data-seconds="120">2:00</button>
    </div>
  </div>
  <script>
    (function () {
      const display = document.getElementById("display");
      const status = document.getElementById("status");
      const startBtn = document.getElementById("start-btn");
      const pauseBtn = document.getElementById("pause-btn");
      const resetBtn = document.getElementById("reset-btn");
      const sandTop = document.getElementById("sand-top");
      const sandBot = document.getElementById("sand-bot");
      const stream = document.getElementById("stream");

      let totalSeconds = 120;
      let remainingMs = totalSeconds * 1000;
      let lastTick = 0;
      let timerId = null;

      function fmt(ms) {
        const sec = Math.max(0, Math.ceil(ms / 1000));
        const m = Math.floor(sec / 60);
        const s = sec % 60;
        return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
      }

      function paint() {
        const frac = totalSeconds > 0 ? Math.max(0, Math.min(1, remainingMs / (totalSeconds * 1000))) : 0;
        const topH = 76 * frac;
        sandTop.setAttribute("y", String(98 - topH));
        sandTop.setAttribute("height", String(topH));
        const botH = 76 * (1 - frac);
        sandBot.setAttribute("y", String(178 - botH));
        sandBot.setAttribute("height", String(botH));
        stream.setAttribute("opacity", timerId && remainingMs > 0 ? "1" : "0");
        display.textContent = fmt(remainingMs);
      }

      function stopLoop() {
        if (timerId !== null) {
          clearInterval(timerId);
          timerId = null;
        }
        startBtn.disabled = remainingMs <= 0;
        pauseBtn.disabled = true;
      }

      function tick() {
        const now = Date.now();
        const delta = Math.max(0, now - lastTick);
        lastTick = now;
        remainingMs = Math.max(0, remainingMs - delta);
        if (remainingMs <= 0) {
          stopLoop();
          status.textContent = "Time is up!";
        }
        paint();
      }

      startBtn.addEventListener("click", function () {
        if (timerId !== null || remainingMs <= 0) return;
        lastTick = Date.now();
        timerId = setInterval(tick, 100);
        startBtn.disabled = true;
        pauseBtn.disabled = false;
        status.textContent = "Running…";
        paint();
      });

      pauseBtn.addEventListener("click", function () {
        if (timerId === null) return;
        tick();
        stopLoop();
        if (remainingMs > 0) status.textContent = "Paused";
        paint();
      });

      resetBtn.addEventListener("click", function () {
        stopLoop();
        remainingMs = totalSeconds * 1000;
        status.textContent = "Ready";
        paint();
      });

      document.querySelectorAll("[data-seconds]").forEach(function (btn) {
        btn.addEventListener("click", function () {
          stopLoop();
          totalSeconds = Number(btn.getAttribute("data-seconds")) || 120;
          remainingMs = totalSeconds * 1000;
          status.textContent = "Ready";
          paint();
        });
      });

      paint();
    })();
  </script>
</body>
</html>`;

export function extractWidgetHtml(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  const fenced = raw.match(/```(?:html|htm)\s*([\s\S]*?)```/i);
  if (fenced && fenced[1]) {
    const candidate = fenced[1].trim();
    if (/<[a-z][\s\S]*>/i.test(candidate)) return candidate;
  }

  const docMatch = raw.match(/<!doctype\s+html[\s\S]*?<\/html>/i);
  if (docMatch) return docMatch[0].trim();

  const htmlMatch = raw.match(/<html[\s\S]*?<\/html>/i);
  if (htmlMatch) return htmlMatch[0].trim();

  if (/<(div|section|main|svg|canvas|button|style|script)\b/i.test(raw) && raw.includes("</")) {
    return raw;
  }
  return null;
}

const WARNING_RULES = [
  {
    code: "external_resource",
    regex: /\b(?:src|href)\s*=\s*["']https?:\/\//i,
    message: "External HTTP(S) resource reference detected (blocked by CSP).",
  },
  {
    code: "network_api",
    regex: /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\b/i,
    message: "Network API call detected (blocked by sandbox CSP connect-src 'none').",
  },
  {
    code: "parent_access",
    regex: /\b(?:window|self|globalThis)\.(?:parent|top)\b|\b(?:parent|top)\.(?:document|location|postMessage|window|frames)\b/i,
    message: "Parent/top frame access pattern detected (blocked by opaque-origin sandbox).",
  },
  {
    code: "storage_access",
    regex: /\b(?:localStorage|sessionStorage|indexedDB|document\.cookie)\b/i,
    message: "Browser storage/cookie access detected (blocked in opaque-origin sandbox).",
  },
  {
    code: "dynamic_eval",
    regex: /\b(?:eval|new\s+Function)\s*\(/i,
    message: "Dynamic code evaluation (eval / new Function) detected.",
  },
  {
    code: "meta_refresh",
    regex: /<meta[^>]+http-equiv\s*=\s*["']?refresh/i,
    message: "Meta refresh tag detected (stripped during preview wrap).",
  },
];

export function byteLengthUtf8(str) {
  return new TextEncoder().encode(String(str || "")).length;
}

export function validateWidgetHtml(html) {
  const src = String(html || "");
  const byteSize = byteLengthUtf8(src);
  if (!src.trim()) {
    return { valid: false, error: "Widget HTML cannot be empty.", byte_size: 0, warnings: [], warning_count: 0 };
  }
  if (byteSize > MAX_WIDGET_BYTES) {
    return {
      valid: false,
      error: `Widget HTML exceeds maximum size (${MAX_WIDGET_BYTES} bytes).`,
      byte_size: byteSize,
      warnings: [],
      warning_count: 0,
    };
  }
  const warnings = [];
  for (const rule of WARNING_RULES) {
    if (rule.regex.test(src)) {
      warnings.push({ code: rule.code, message: rule.message });
    }
  }
  return {
    valid: true,
    byte_size: byteSize,
    warnings,
    warning_count: warnings.length,
    sandbox: SANDBOX_ATTRIBUTE,
    csp: WIDGET_CSP,
  };
}

export function wrapWidgetSrcdoc(html) {
  let cleaned = String(html || "");
  cleaned = cleaned.replace(/<meta[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
  cleaned = cleaned.replace(/<base\b[^>]*>/gi, "");
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${WIDGET_CSP}">`;
  const referrerMeta = `<meta name="referrer" content="no-referrer">`;
  const headInject = `${cspMeta}\n${referrerMeta}`;

  if (/<head\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<head\b[^>]*>/i, (m) => `${m}\n${headInject}`);
  }
  if (/<html\b[^>]*>/i.test(cleaned)) {
    return cleaned.replace(/<html\b[^>]*>/i, (m) => `${m}\n<head>${headInject}</head>`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${headInject}</head><body>${cleaned}</body></html>`;
}
