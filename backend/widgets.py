"""Standardized artifact helpers and sandboxed HTML widget validation.

Design rules:
- Pure Python standard library only; never executes generated HTML/JS on the backend.
- Default-deny isolation: generated widgets are intended ONLY for an opaque-origin
  `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer">` (NO `allow-same-origin`,
  NO `allow-forms`, NO `allow-popups`, NO `allow-top-navigation`, NO `allow-downloads`,
  NO `allow-modals`) wrapped with a strict in-document Content-Security-Policy.
- Honest limitations: static pattern scans are best-effort warnings, not a security
  boundary. The iframe sandbox + CSP contain backend/origin/network access, but
  cannot guarantee stopping an infinite JavaScript CPU loop or browser tab hang.
"""
from __future__ import annotations

import html as html_lib
import re
from typing import Any

ARTIFACT_KIND_TEXT = "text"
ARTIFACT_KIND_WIDGET_HTML = "widget_html"
SUPPORTED_ARTIFACT_KINDS = {ARTIFACT_KIND_TEXT, ARTIFACT_KIND_WIDGET_HTML}

MAX_WIDGET_BYTES = 128 * 1024  # 128 KB hard cap
SANDBOX_ATTRIBUTE = "allow-scripts"
WIDGET_CSP = (
    "default-src 'none'; "
    "script-src 'unsafe-inline'; "
    "style-src 'unsafe-inline'; "
    "img-src data:; "
    "connect-src 'none'; "
    "form-action 'none'; "
    "base-uri 'none';"
)

WIDGET_LIMITATIONS: list[str] = [
    "Runs in an opaque-origin iframe (sandbox=\"allow-scripts\", no allow-same-origin) with network/backend/storage blocked by CSP.",
    "No shell execution, no filesystem access, and no access to local SQLite or coordinator APIs.",
    "An iframe sandbox cannot guarantee stopping an infinite JavaScript CPU loop or browser tab hang; click Stop / Clear or close the tab if a widget freezes.",
    "Static validation checks are advisory warnings only; review the source before previewing untrusted widgets.",
]

_FENCED_HTML_RE = re.compile(r"```(?:html|htm|svg)\s*\r?\n(.*?)```", re.IGNORECASE | re.DOTALL)
_FULL_DOC_RE = re.compile(r"<!doctype\s+html|<html[\s>]", re.IGNORECASE)
_FRAGMENT_TAG_RE = re.compile(r"<(?:div|section|main|svg|canvas|button|style|script)\b", re.IGNORECASE)
_META_REFRESH_RE = re.compile(r"<meta\b[^>]*http-equiv\s*=\s*['\"]?refresh['\"]?[^>]*>", re.IGNORECASE)
_BASE_TAG_RE = re.compile(r"<base\b[^>]*>", re.IGNORECASE)

_WARNING_PATTERNS: list[tuple[str, re.Pattern[str], str]] = [
    (
        "network_api",
        re.compile(r"\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon)\s*\(", re.IGNORECASE),
        "Contains network API call (blocked by CSP connect-src 'none').",
    ),
    (
        "external_url",
        re.compile(r"""(?:src|href|action)\s*=\s*['"]?\s*(?:https?:)?//""", re.IGNORECASE),
        "References an external URL (blocked by CSP default-src 'none').",
    ),
    (
        "css_import_url",
        re.compile(r"@import\s+(?:url\s*\()?['\"]?\s*(?:https?:)?//", re.IGNORECASE),
        "Contains external CSS @import (blocked by CSP).",
    ),
    (
        "parent_access",
        re.compile(r"\b(?:window|self|globalThis)\s*\.\s*(?:parent|top|opener)\b|\b(?:parent|top|opener)\s*\.\s*(?:document|location|postMessage|fetch|localStorage|sessionStorage|frames|window)\b", re.IGNORECASE),
        "References parent/top/opener window (isolated by opaque sandbox origin).",
    ),
    (
        "storage_access",
        re.compile(r"\b(?:localStorage|sessionStorage|indexedDB|document\.cookie)\b", re.IGNORECASE),
        "References browser storage or cookies (blocked in opaque sandbox origin).",
    ),
    (
        "dynamic_eval",
        re.compile(r"\b(?:eval\s*\(|new\s+Function\s*\()", re.IGNORECASE),
        "Uses dynamic code execution (eval / new Function).",
    ),
    (
        "meta_refresh",
        _META_REFRESH_RE,
        "Contains meta-refresh redirect tag (stripped before preview).",
    ),
    (
        "base_tag",
        _BASE_TAG_RE,
        "Contains <base> tag (stripped before preview).",
    ),
    (
        "form_element",
        re.compile(r"<form\b", re.IGNORECASE),
        "Contains <form> element (form submission blocked by sandbox and CSP form-action 'none').",
    ),
    (
        "nested_frame",
        re.compile(r"<(?:iframe|object|embed)\b", re.IGNORECASE),
        "Contains nested frame/embed tag (blocked by CSP default-src 'none').",
    ),
]


def extract_widget_html(raw_text: str) -> str | None:
    """Extract a self-contained HTML/SVG snippet from model output, if present."""
    if not raw_text or not raw_text.strip():
        return None
    fenced = _FENCED_HTML_RE.search(raw_text)
    if fenced:
        candidate = fenced.group(1).strip()
        if candidate and _FRAGMENT_TAG_RE.search(candidate) or _FULL_DOC_RE.search(candidate):
            return candidate
    stripped = raw_text.strip()
    if _FULL_DOC_RE.search(stripped):
        return stripped
    # Direct standalone SVG widget output
    if stripped.lower().startswith("<svg") and "</svg>" in stripped.lower():
        return stripped
    return None


def validate_widget_html(raw_html: str) -> dict[str, Any]:
    """Validate widget HTML size and scan for risky/disallowed patterns.

    Returns a JSON-serializable report dict. Never mutates or executes code.
    """
    text = (raw_html or "").strip()
    byte_size = len(text.encode("utf-8"))
    errors: list[str] = []
    warnings: list[dict[str, str]] = []

    if not text:
        errors.append("Widget HTML cannot be empty.")
    elif byte_size > MAX_WIDGET_BYTES:
        errors.append(
            f"Widget HTML is {byte_size:,} bytes, exceeding the {MAX_WIDGET_BYTES:,}-byte limit."
        )

    if text and not (_FULL_DOC_RE.search(text) or _FRAGMENT_TAG_RE.search(text)):
        errors.append("Content does not appear to contain HTML or SVG markup.")

    for code, pattern, message in _WARNING_PATTERNS:
        if pattern.search(text):
            warnings.append({"code": code, "message": message})

    return {
        "ok": len(errors) == 0,
        "errors": errors,
        "warnings": warnings,
        "warning_count": len(warnings),
        "byte_size": byte_size,
        "max_bytes": MAX_WIDGET_BYTES,
        "sandbox_attr": SANDBOX_ATTRIBUTE,
        "csp_policy": WIDGET_CSP,
        "limitations": WIDGET_LIMITATIONS,
    }


def _strip_dangerous_head_tags(raw_html: str) -> str:
    cleaned = _META_REFRESH_RE.sub("", raw_html)
    cleaned = _BASE_TAG_RE.sub("", cleaned)
    return cleaned


def wrap_widget_srcdoc(raw_html: str) -> str:
    """Wrap widget HTML with a strict in-document CSP meta tag for iframe srcdoc."""
    cleaned = _strip_dangerous_head_tags((raw_html or "").strip())
    csp_meta = (
        f'<meta http-equiv="Content-Security-Policy" content="{html_lib.escape(WIDGET_CSP, quote=True)}">'
        '<meta name="referrer" content="no-referrer">'
    )
    base_style = (
        "<style>"
        "*,*::before,*::after{box-sizing:border-box}"
        "html,body{margin:0;padding:0;min-height:100%;background:#101511;color:#e9eee8;"
        "font-family:system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}"
        "</style>"
    )

    if _FULL_DOC_RE.search(cleaned):
        # Inject CSP right after <head ...> if present, otherwise prepend to document.
        head_match = re.search(r"<head\b[^>]*>", cleaned, re.IGNORECASE)
        if head_match:
            pos = head_match.end()
            return cleaned[:pos] + "\n" + csp_meta + "\n" + cleaned[pos:]
        html_match = re.search(r"<html\b[^>]*>", cleaned, re.IGNORECASE)
        if html_match:
            pos = html_match.end()
            return cleaned[:pos] + "\n<head>" + csp_meta + "</head>\n" + cleaned[pos:]
        return f"<!doctype html><html><head>{csp_meta}</head><body>{cleaned}</body></html>"

    return (
        "<!doctype html>"
        "<html lang=\"en\">"
        "<head>"
        "<meta charset=\"utf-8\">"
        "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
        f"{csp_meta}"
        f"{base_style}"
        "</head>"
        f"<body>{cleaned}</body>"
        "</html>"
    )


STARTER_HOURGLASS_ID = "starter-hourglass-120s"
STARTER_HOURGLASS_TITLE = "120s Hourglass Sand Timer (Starter)"
STARTER_HOURGLASS_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>120s Hourglass Sand Timer</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: radial-gradient(circle at top, #1b281e 0%, #101511 65%);
      color: #e9eee8;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      padding: 20px;
    }
    .card {
      width: min(360px, 100%);
      background: #171f19;
      border: 1px solid #2f3e32;
      border-radius: 16px;
      padding: 24px 20px 22px;
      text-align: center;
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.35);
    }
    .eyebrow {
      font: 600 10px ui-monospace, SFMono-Regular, Menlo, monospace;
      letter-spacing: 0.14em;
      color: #8fa18e;
      text-transform: uppercase;
      margin-bottom: 6px;
    }
    h1 {
      font-size: 16px;
      font-weight: 700;
      margin: 0 0 14px;
      letter-spacing: -0.02em;
    }
    .hourglass-wrap {
      width: 156px;
      height: 196px;
      margin: 0 auto 12px;
    }
    svg { width: 100%; height: 100%; display: block; }
    .stream {
      opacity: 0;
      transition: opacity 0.2s ease;
    }
    .running .stream {
      opacity: 1;
      stroke-dasharray: 4 5;
      animation: fall 0.45s linear infinite;
    }
    @keyframes fall {
      from { stroke-dashoffset: 0; }
      to { stroke-dashoffset: -18; }
    }
    .time {
      font: 700 44px/1.1 ui-monospace, SFMono-Regular, Menlo, monospace;
      font-variant-numeric: tabular-nums;
      letter-spacing: 0.03em;
      color: #e9eee8;
      margin: 4px 0 4px;
    }
    .status {
      font-size: 12px;
      color: #97a896;
      min-height: 18px;
      margin-bottom: 14px;
    }
    .status.done { color: #b8e58c; font-weight: 600; }
    .controls {
      display: flex;
      justify-content: center;
      gap: 8px;
      margin-bottom: 12px;
    }
    button {
      border: 1px solid #3c4f3d;
      background: #1f2b21;
      color: #e9eee8;
      border-radius: 9px;
      padding: 9px 16px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover:not(:disabled) { border-color: #b8e58c; }
    button:disabled { opacity: 0.45; cursor: not-allowed; }
    button.primary {
      background: #b8e58c;
      color: #141c13;
      border-color: #b8e58c;
    }
    button.primary:hover:not(:disabled) { background: #cef0aa; }
    .presets {
      display: flex;
      justify-content: center;
      gap: 6px;
    }
    .presets button {
      font-size: 11px;
      padding: 5px 10px;
      color: #a9b8a8;
      background: #131a15;
    }
    .presets button.active {
      border-color: #6d8f5d;
      color: #b8e58c;
    }
  </style>
</head>
<body>
  <main class="card" id="card">
    <div class="eyebrow">Sandboxed Display Widget</div>
    <h1>Sand Timer</h1>
    <div class="hourglass-wrap" aria-hidden="true">
      <svg viewBox="0 0 120 160" role="img" aria-label="Animated hourglass">
        <defs>
          <clipPath id="top-bulb">
            <path d="M22,22 L98,22 C98,52 74,70 60,78 C46,70 22,52 22,22 Z"></path>
          </clipPath>
          <clipPath id="bottom-bulb">
            <path d="M60,82 C74,90 98,108 98,138 L22,138 C22,108 46,90 60,82 Z"></path>
          </clipPath>
          <linearGradient id="sand-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#f2d68a"></stop>
            <stop offset="100%" stop-color="#cfa34b"></stop>
          </linearGradient>
        </defs>
        <!-- Frame caps -->
        <rect x="14" y="10" width="92" height="10" rx="5" fill="#4f634b"></rect>
        <rect x="14" y="140" width="92" height="10" rx="5" fill="#4f634b"></rect>
        <!-- Glass outline -->
        <path d="M20,20 L100,20 C100,54 74,72 60,80 C74,88 100,106 100,140 L20,140 C20,106 46,88 60,80 C46,72 20,54 20,20 Z"
              fill="#111813" stroke="#7d9576" stroke-width="3" stroke-linejoin="round"></path>
        <!-- Top sand -->
        <g clip-path="url(#top-bulb)">
          <rect id="top-sand" x="18" y="26" width="84" height="54" fill="url(#sand-grad)"></rect>
        </g>
        <!-- Falling stream -->
        <line id="sand-stream" class="stream" x1="60" y1="79" x2="60" y2="138"
              stroke="#ebd07e" stroke-width="2.5" stroke-linecap="round"></line>
        <!-- Bottom sand -->
        <g clip-path="url(#bottom-bulb)">
          <rect id="bottom-sand" x="18" y="138" width="84" height="0" fill="url(#sand-grad)"></rect>
        </g>
        <!-- Glass highlight -->
        <path d="M31,28 C33,44 41,56 50,64" fill="none" stroke="rgba(255,255,255,0.22)" stroke-width="3" stroke-linecap="round"></path>
      </svg>
    </div>
    <div class="time" id="display" role="timer" aria-live="polite">02:00</div>
    <div class="status" id="status">Ready · 2 minutes</div>
    <div class="controls">
      <button type="button" class="primary" id="start-btn">Start</button>
      <button type="button" id="pause-btn" disabled>Pause</button>
      <button type="button" id="reset-btn">Reset</button>
    </div>
    <div class="presets" aria-label="Timer presets">
      <button type="button" data-seconds="10">0:10 test</button>
      <button type="button" data-seconds="60">1:00</button>
      <button type="button" data-seconds="120" class="active">2:00</button>
    </div>
  </main>
  <script>
    (() => {
      let totalMs = 120000;
      let remainingMs = totalMs;
      let running = false;
      let endTime = 0;
      let rafId = null;

      const card = document.getElementById("card");
      const display = document.getElementById("display");
      const statusEl = document.getElementById("status");
      const topSand = document.getElementById("top-sand");
      const bottomSand = document.getElementById("bottom-sand");
      const startBtn = document.getElementById("start-btn");
      const pauseBtn = document.getElementById("pause-btn");
      const resetBtn = document.getElementById("reset-btn");
      const presetBtns = Array.from(document.querySelectorAll("[data-seconds]"));

      function formatTime(ms) {
        const secs = Math.max(0, Math.ceil(ms / 1000));
        const m = Math.floor(secs / 60);
        const s = secs % 60;
        return String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
      }

      function render() {
        const progress = totalMs > 0 ? Math.min(1, Math.max(0, 1 - remainingMs / totalMs)) : 1;
        const maxTopHeight = 52;
        const topHeight = maxTopHeight * (1 - progress);
        topSand.setAttribute("y", String(26 + (maxTopHeight - topHeight)));
        topSand.setAttribute("height", String(Math.max(0, topHeight)));

        const maxBottomHeight = 54;
        const bottomHeight = maxBottomHeight * progress;
        bottomSand.setAttribute("y", String(138 - bottomHeight));
        bottomSand.setAttribute("height", String(Math.max(0, bottomHeight)));

        display.textContent = formatTime(remainingMs);
        card.classList.toggle("running", running && remainingMs > 0);
        startBtn.disabled = running || remainingMs <= 0;
        pauseBtn.disabled = !running;
      }

      function tick() {
        if (!running) return;
        remainingMs = Math.max(0, endTime - performance.now());
        if (remainingMs <= 0) {
          running = false;
          rafId = null;
          statusEl.textContent = "Time's up!";
          statusEl.classList.add("done");
          render();
          return;
        }
        render();
        rafId = requestAnimationFrame(tick);
      }

      function start() {
        if (running || remainingMs <= 0) return;
        running = true;
        statusEl.textContent = "Running…";
        statusEl.classList.remove("done");
        endTime = performance.now() + remainingMs;
        render();
        rafId = requestAnimationFrame(tick);
      }

      function pause() {
        if (!running) return;
        running = false;
        remainingMs = Math.max(0, endTime - performance.now());
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        statusEl.textContent = "Paused";
        statusEl.classList.remove("done");
        render();
      }

      function reset() {
        running = false;
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        remainingMs = totalMs;
        statusEl.textContent = totalMs === 120000 ? "Ready · 2 minutes" : "Ready · " + Math.round(totalMs / 1000) + "s";
        statusEl.classList.remove("done");
        render();
      }

      startBtn.addEventListener("click", start);
      pauseBtn.addEventListener("click", pause);
      resetBtn.addEventListener("click", reset);

      presetBtns.forEach((btn) => {
        btn.addEventListener("click", () => {
          const secs = Number(btn.dataset.seconds) || 120;
          totalMs = secs * 1000;
          presetBtns.forEach((b) => b.classList.toggle("active", b === btn));
          reset();
        });
      });

      render();
    })();
  </script>
</body>
</html>"""
