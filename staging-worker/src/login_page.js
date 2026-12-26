// Zero-JS, strict-CSP same-origin login form.
// Submits via standard POST /auth/login and receives an HttpOnly; Secure; SameSite=Strict cookie.
export function renderLoginPage(errorMessage = "") {
  const errHtml = errorMessage
    ? `<div class="error" role="alert">${escapeHtml(errorMessage)}</div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>Sign in · Personal AI Hub (Staging)</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    display: flex;
    align-items: center;
    justify-content: center;
    background: #0d120e;
    color: #e9eee8;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    padding: 20px;
  }
  .card {
    width: 100%;
    max-width: 400px;
    background: #141c16;
    border: 1px solid #28362a;
    border-radius: 16px;
    padding: 28px 24px;
    box-shadow: 0 18px 40px rgba(0, 0, 0, 0.45);
  }
  .badge {
    display: inline-block;
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    padding: 4px 10px;
    border-radius: 999px;
    background: #1f2d21;
    border: 1px solid #354c38;
    color: #b8e58c;
    margin-bottom: 14px;
  }
  h1 {
    margin: 0 0 8px;
    font-size: 22px;
    letter-spacing: -0.02em;
  }
  p {
    margin: 0 0 20px;
    font-size: 13.5px;
    line-height: 1.5;
    color: #9cb09e;
  }
  label {
    display: block;
    font-size: 12.5px;
    font-weight: 600;
    color: #c7d6c8;
    margin-bottom: 6px;
  }
  input[type="password"] {
    width: 100%;
    padding: 11px 13px;
    border-radius: 10px;
    border: 1px solid #314233;
    background: #0f1510;
    color: #e9eee8;
    font-size: 15px;
    margin-bottom: 14px;
    outline: none;
  }
  input[type="password"]:focus {
    border-color: #b8e58c;
  }
  button {
    width: 100%;
    padding: 11px 16px;
    border: 0;
    border-radius: 10px;
    background: #b8e58c;
    color: #101711;
    font-size: 14px;
    font-weight: 700;
    cursor: pointer;
  }
  button:hover {
    filter: brightness(1.06);
  }
  .error {
    background: #351b18;
    border: 1px solid #6e332c;
    color: #f4ada3;
    font-size: 13px;
    border-radius: 10px;
    padding: 10px 12px;
    margin-bottom: 14px;
  }
  .note {
    margin-top: 16px;
    padding-top: 14px;
    border-top: 1px solid #243026;
    font-size: 12px;
    color: #7d9280;
    line-height: 1.45;
  }
</style>
</head>
<body>
  <main class="card">
    <span class="badge">Private Staging · Free Tier</span>
    <h1>Personal AI Hub</h1>
    <p>Enter your private staging password to access the dashboard and sandboxed widget preview.</p>
    ${errHtml}
    <form method="POST" action="/auth/login" autocomplete="off">
      <label for="password">Staging password</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required autofocus />
      <button type="submit">Sign in</button>
    </form>
    <div class="note">
      Protected by an HttpOnly, Secure, SameSite=Strict session cookie (24 h expiry). Prompts sent to AI run on Cloudflare Workers AI Free tier with a strict daily quota and no paid fallback.
    </div>
  </main>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}
