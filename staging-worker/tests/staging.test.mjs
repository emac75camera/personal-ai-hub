import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStorageAdapter } from "../src/adapters/storage/memory.js";
import { tryCalculate } from "../src/core/calculator.js";
import { QUOTA_LIMITS, utcDayKey } from "../src/core/quota.js";
import { WorkersAIProvider } from "../src/adapters/providers/workers_ai.js";
import { D1StorageAdapter } from "../src/adapters/storage/d1.js";
import { isWidgetRequest, resolveExecutionRoute } from "../src/core/router.js";
import { MAX_WIDGET_BYTES, SANDBOX_ATTRIBUTE, STARTER_HOURGLASS_ID, validateWidgetHtml, WIDGET_LIMITATIONS, wrapWidgetSrcdoc } from "../src/core/widgets.js";
import { createAppHandler } from "../src/worker.js";

const ORIGIN = "https://personal-ai-hub-staging.emac75camera-ef9.workers.dev";
const TEST_SECRET = "StagingTestSecret-VeryStrong-987654321!";

function makeFakeProvider(overrides = {}) {
  let calls = 0;
  return {
    name: "workers-ai-mock",
    defaultModel: "@cf/qwen/qwen2.5-coder-32b-instruct",
    get calls() { return calls; },
    async status() {
      return {
        provider: "workers-ai-mock",
        reachable: true,
        model_ready: true,
        configured_model: this.defaultModel,
        models: [this.defaultModel],
      };
    },
    async generate(args) {
      calls += 1;
      if (overrides.generate) return overrides.generate(args, calls);
      return {
        text: "Mock widget:\n```html\n<!doctype html><html><body><div id='ok'>Hi</div><script>document.getElementById('ok').textContent='Ready';</script></body></html>\n```",
        model: this.defaultModel,
        provider: "workers-ai-mock",
        inputTokens: 40,
        outputTokens: 60,
        latencyMs: 12,
      };
    },
  };
}

function makeTestApp({ secret = TEST_SECRET, provider = makeFakeProvider() } = {}) {
  const storage = new MemoryStorageAdapter();
  const handler = createAppHandler({
    storageFactory: () => storage,
    providerFactory: () => provider,
    secretGetter: () => secret,
    assetFetcher: async (req) => new Response("<html><body>Dashboard</body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    }),
  });
  return { storage, provider, handler };
}

async function loginCookie(handler, password = TEST_SECRET, ip = "203.0.113.10") {
  const res = await handler(
    new Request(`${ORIGIN}/auth/login`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Accept: "application/json",
        "Content-Type": "application/json",
        "CF-Connecting-IP": ip,
      },
      body: JSON.stringify({ password }),
    }),
    {},
    {}
  );
  const setCookie = res.headers.get("Set-Cookie") || "";
  const cookiePair = setCookie.split(";")[0];
  return { res, setCookie, cookiePair };
}

describe("Personal AI Hub staging security & core suite", () => {
  it("denies unauthenticated access to /api/* and redirects / to /login", async () => {
    const { handler } = makeTestApp();
    const apiRes = await handler(new Request(`${ORIGIN}/api/tasks`), {}, {});
    assert.equal(apiRes.status, 401);

    const healthRes = await handler(new Request(`${ORIGIN}/api/health`), {}, {});
    assert.equal(healthRes.status, 401);

    const rootRes = await handler(new Request(`${ORIGIN}/`), {}, {});
    assert.equal(rootRes.status, 302);
    assert.equal(rootRes.headers.get("Location"), "/login");

    const pingRes = await handler(new Request(`${ORIGIN}/api/ping`), {}, {});
    assert.equal(pingRes.status, 200);
    const ping = await pingRes.json();
    assert.equal(ping.auth_required, true);
  });

  it("rejects cross-origin and missing-origin CSRF mutations with 403", async () => {
    const { handler } = makeTestApp();
    const cross = await handler(
      new Request(`${ORIGIN}/auth/login`, {
        method: "POST",
        headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
        body: JSON.stringify({ password: TEST_SECRET }),
      }),
      {},
      {}
    );
    assert.equal(cross.status, 403);

    const missing = await handler(
      new Request(`${ORIGIN}/api/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Sneaky" }),
      }),
      {},
      {}
    );
    assert.equal(missing.status, 403);
  });

  it("enforces login failure rate limiting (429 after 5 attempts)", async () => {
    const { handler } = makeTestApp();
    for (let i = 0; i < 5; i++) {
      const { res } = await loginCookie(handler, "wrong-password", "198.51.100.7");
      assert.equal(res.status, 401);
    }
    // 6th attempt even with right password is locked out
    const locked = await loginCookie(handler, TEST_SECRET, "198.51.100.7");
    assert.equal(locked.res.status, 429);
    // Different IP can still log in
    const other = await loginCookie(handler, TEST_SECRET, "198.51.100.8");
    assert.equal(other.res.status, 200);
  });

  it("sets HttpOnly; Secure; SameSite=Strict cookie and invalidates on logout", async () => {
    const { handler, storage } = makeTestApp();
    const { res, setCookie, cookiePair } = await loginCookie(handler);
    assert.equal(res.status, 200);
    assert.match(setCookie, /^__Host-aihub_session=/);
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /Secure/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.equal(storage.sessions.size, 1);

    // Authenticated request succeeds
    const okRes = await handler(
      new Request(`${ORIGIN}/api/health`, { headers: { Cookie: cookiePair } }),
      {},
      {}
    );
    assert.equal(okRes.status, 200);

    // Logout deletes session and subsequent requests return 401
    const logoutRes = await handler(
      new Request(`${ORIGIN}/auth/logout`, {
        method: "POST",
        headers: { Origin: ORIGIN, Accept: "application/json", Cookie: cookiePair },
      }),
      {},
      {}
    );
    assert.equal(logoutRes.status, 200);
    assert.equal(storage.sessions.size, 0);

    const afterLogout = await handler(
      new Request(`${ORIGIN}/api/health`, { headers: { Cookie: cookiePair } }),
      {},
      {}
    );
    assert.equal(afterLogout.status, 401);
  });

  it("runs deterministic calculator with 0 AI provider calls and 0 quota usage", async () => {
    const provider = makeFakeProvider();
    const { handler } = makeTestApp({ provider });
    const { cookiePair } = await loginCookie(handler);

    const createRes = await handler(
      new Request(`${ORIGIN}/api/tasks`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Math check", prompt: "= (12 + 8) * 3.5" }),
      }),
      {},
      {}
    );
    assert.equal(createRes.status, 201);
    const task = await createRes.json();

    const runRes = await handler(
      new Request(`${ORIGIN}/api/tasks/${task.id}/run`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: cookiePair },
      }),
      {},
      {}
    );
    assert.equal(runRes.status, 200);
    const out = await runRes.json();
    assert.equal(out.task.status, "completed");
    assert.match(out.task.result, /70/);
    assert.equal(provider.calls, 0);
    assert.equal(out.quota.runs_used, 0);
    assert.equal(tryCalculate("= 2^10")?.formatted, "1024");
  });

  it("persists tasks across sessions, extracts/validates widgets, and protects starter hourglass", async () => {
    const provider = makeFakeProvider();
    const { handler } = makeTestApp({ provider });
    const s1 = await loginCookie(handler, TEST_SECRET, "203.0.113.1");

    const createRes = await handler(
      new Request(`${ORIGIN}/api/tasks`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: s1.cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Widget test", prompt: "Build a tiny ready badge", role: "widget" }),
      }),
      {},
      {}
    );
    const task = await createRes.json();
    const runRes = await handler(
      new Request(`${ORIGIN}/api/tasks/${task.id}/run`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: s1.cookiePair },
      }),
      {},
      {}
    );
    assert.equal(runRes.status, 200);
    const runOut = await runRes.json();
    assert.equal(runOut.artifact.kind, "widget_html");

    // Second session sees the persisted task & widget
    const s2 = await loginCookie(handler, TEST_SECRET, "203.0.113.2");
    const tasksRes = await handler(
      new Request(`${ORIGIN}/api/tasks`, { headers: { Cookie: s2.cookiePair } }),
      {},
      {}
    );
    const tasks = await tasksRes.json();
    assert.equal(tasks.length, 1);
    assert.equal(tasks[0].id, task.id);

    const previewRes = await handler(
      new Request(`${ORIGIN}/api/artifacts/${runOut.artifact.id}/preview`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: s2.cookiePair },
      }),
      {},
      {}
    );
    const preview = await previewRes.json();
    assert.equal(preview.sandbox, SANDBOX_ATTRIBUTE);
    assert.match(preview.srcdoc, /Content-Security-Policy/);

    // Starter hourglass cannot be deleted
    const delStarter = await handler(
      new Request(`${ORIGIN}/api/artifacts/${STARTER_HOURGLASS_ID}`, {
        method: "DELETE",
        headers: { Origin: ORIGIN, Cookie: s2.cookiePair },
      }),
      {},
      {}
    );
    assert.equal(delStarter.status, 400);

    // Oversized widget rejected
    assert.equal(validateWidgetHtml("a".repeat(130 * 1024)).valid, false);
  });


  it("routes Coordinator tasks automatically across calculator, widget, and general paths while respecting explicit roles and quotas", async () => {
    // Pure deterministic route decisions
    assert.equal(isWidgetRequest("Build a study timer with Start/Pause/Reset buttons"), true);
    assert.equal(isWidgetRequest("Make an interactive habit tracker widget"), true);
    assert.equal(isWidgetRequest("What is a widget?"), false);
    assert.equal(isWidgetRequest("Explain how HTTP caching works"), false);

    assert.equal(resolveExecutionRoute({ role: "coordinator", prompt: "= 12 * 3 + 4" }).route, "calculator");
    assert.equal(resolveExecutionRoute({ role: "coordinator", prompt: "Build a study timer with work and break lengths" }).route, "widget");
    assert.equal(resolveExecutionRoute({ role: "coordinator", prompt: "Build a study timer with work and break lengths" }).autoRouted, true);
    assert.equal(resolveExecutionRoute({ role: "coordinator", prompt: "What is a widget?" }).route, "text");
    assert.equal(resolveExecutionRoute({ role: "widget", prompt: "Simple hello page" }).autoRouted, false);
    assert.equal(resolveExecutionRoute({ role: "research", prompt: "Build a study timer comparison report" }).route, "text");
    assert.equal(resolveExecutionRoute({ role: "research", prompt: "Build a study timer comparison report" }).effectiveRole, "research");

    // End-to-end Coordinator run via HTTP API
    const seenPrompts = [];
    const provider = {
      async status() {
        return { configured: true, available: true, model: "fake-router-model", provider: "fake" };
      },
      async generate({ systemPrompt, userPrompt }) {
        seenPrompts.push({ systemPrompt, userPrompt });
        if (systemPrompt.toLowerCase().includes("widget") || systemPrompt.toLowerCase().includes("single self-contained html")) {
          return {
            text: "```html\n<!doctype html><html><body><button id=\"b\">0</button><script>let n=0;b.onclick=()=>b.textContent=++n;</script></body></html>\n```",
            model: "fake-router-model",
            provider: "fake",
            inputTokens: 40,
            outputTokens: 60,
            latencyMs: 12,
          };
        }
        return {
          text: "A widget is a small self-contained interactive UI component.",
          model: "fake-router-model",
          provider: "fake",
          inputTokens: 20,
          outputTokens: 15,
          latencyMs: 8,
        };
      },
    };
    const { handler } = makeTestApp({ provider });
    const { cookiePair } = await loginCookie(handler);

    // 1. Coordinator + calculator -> 0 AI calls, 0 quota
    const cCalc = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Auto calc", role: "coordinator", prompt: "= 7 * 9" }),
    }), {}, {});
    const tCalc = await cCalc.json();
    const rCalc = await handler(new Request(`${ORIGIN}/api/tasks/${tCalc.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    const dCalc = await rCalc.json();
    assert.equal(rCalc.status, 200);
    assert.equal(dCalc.route.name, "calculator");
    assert.equal(dCalc.task.result, "7 * 9 = 63");
    assert.equal(seenPrompts.length, 0);
    assert.equal(dCalc.quota.runs_used, 0);

    // 2. Coordinator + widget prompt -> auto-routes to widget builder & saves artifact
    const cWid = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Auto study timer", role: "coordinator", prompt: "Build a study timer with Start/Pause/Reset buttons and a single self-contained HTML file." }),
    }), {}, {});
    const tWid = await cWid.json();
    const rWid = await handler(new Request(`${ORIGIN}/api/tasks/${tWid.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    const dWid = await rWid.json();
    assert.equal(rWid.status, 200);
    assert.equal(dWid.route.name, "widget");
    assert.equal(dWid.route.auto_routed, true);
    assert.equal(dWid.route.effective_role, "widget");
    assert.ok(dWid.artifact && dWid.artifact.kind === "widget_html");
    assert.ok(dWid.task.note.includes("Routed by Coordinator"));
    assert.equal(dWid.quota.runs_used, 1);

    // 3. Coordinator + pure question mentioning widget -> stays general text (no artifact)
    const cGen = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Question", role: "coordinator", prompt: "What is a widget?" }),
    }), {}, {});
    const tGen = await cGen.json();
    const rGen = await handler(new Request(`${ORIGIN}/api/tasks/${tGen.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    const dGen = await rGen.json();
    assert.equal(rGen.status, 200);
    assert.equal(dGen.route.name, "text");
    assert.equal(dGen.route.auto_routed, false);
    assert.equal(dGen.artifact, null);
    assert.equal(dGen.quota.runs_used, 2);

    // 4. Activity log records routing transparency
    const actRes = await handler(new Request(`${ORIGIN}/api/activity`, {
      headers: { Cookie: cookiePair },
    }), {}, {});
    const acts = await actRes.json();
    const list = Array.isArray(acts) ? acts : acts.activity || [];
    assert.ok(list.some((a) => a.kind === "routing" && a.message.includes("widget builder")));
  });


  it("enforces sandbox parent/storage/network isolation headers and strips dangerous tags", async () => {
    const { handler } = makeTestApp();
    // Unauth request to /sandbox/widget/:id fails closed with 401
    const unauth = await handler(new Request(`${ORIGIN}/sandbox/widget/starter-hourglass-120s`), {}, {});
    assert.equal(unauth.status, 401);

    const { cookiePair } = await loginCookie(handler);
    const res = await handler(
      new Request(`${ORIGIN}/sandbox/widget/starter-hourglass-120s`, {
        headers: { Cookie: cookiePair },
      }),
      {},
      {}
    );
    assert.equal(res.status, 200);
    const csp = res.headers.get("Content-Security-Policy") || "";
    assert.ok(csp.includes("sandbox allow-scripts;"));
    assert.ok(!csp.includes("allow-same-origin"));
    assert.ok(!csp.includes("allow-top-navigation"));
    assert.ok(!csp.includes("allow-forms"));
    assert.ok(!csp.includes("allow-popups"));
    assert.ok(csp.includes("default-src 'none'"));
    assert.ok(csp.includes("connect-src 'none'"));
    assert.ok(csp.includes("form-action 'none'"));
    assert.ok(csp.includes("base-uri 'none'"));
    assert.ok(csp.includes("frame-ancestors 'self'"));
    assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(res.headers.get("X-Content-Type-Options"), "nosniff");
    assert.equal(res.headers.get("Cache-Control"), "no-store");

    // Dashboard HTML tightens frame-src to self only
    const dashRes = await handler(
      new Request(`${ORIGIN}/`, { headers: { Cookie: cookiePair } }),
      {},
      {}
    );
    const dashCsp = dashRes.headers.get("Content-Security-Policy") || "";
    assert.ok(dashCsp.includes("frame-src 'self';"));
    assert.ok(!dashCsp.includes("about:"));

    // Strips meta-refresh and base tags
    const wrapped = wrapWidgetSrcdoc(`<!doctype html><html><head><meta http-equiv="refresh" content="0;url=https://evil.example"><base href="https://evil.example"></head><body>ok</body></html>`);
    assert.ok(!/http-equiv\s*=\s*["']?refresh/i.test(wrapped));
    assert.ok(!/<base\b/i.test(wrapped));

    // Static warning scanner flags risky patterns
    const scan = validateWidgetHtml(`<script src="https://evil.example/a.js"></script><script>fetch("/api/tasks");localStorage.getItem("x");window.parent.document;eval("1");</script>`);
    assert.equal(scan.valid, true);
    const codes = scan.warnings.map((w) => w.code);
    assert.ok(codes.includes("external_resource"));
    assert.ok(codes.includes("network_api"));
    assert.ok(codes.includes("storage_access"));
    assert.ok(codes.includes("parent_access"));
    assert.ok(codes.includes("dynamic_eval"));

    // Infinite-loop limitation stays explicit
    assert.ok(/infinite/i.test(WIDGET_LIMITATIONS));
    assert.ok(/loop/i.test(WIDGET_LIMITATIONS));
  });

  it("enforces oversized widget HTML, text output truncation, and prompt bounds", async () => {
    const hugeHtml = "<!doctype html><html><body>" + "x".repeat(MAX_WIDGET_BYTES + 100) + "</body></html>";
    const hugeText = "A".repeat(QUOTA_LIMITS.maxOutputChars + 500);
    let mode = "huge-widget";

    const provider = {
      async status() {
        return { configured: true, available: true, model: "fake-size", provider: "fake" };
      },
      async generate() {
        if (mode === "huge-widget") {
          return { text: `\`\`\`html\n${hugeHtml}\n\`\`\``, model: "fake-size", provider: "fake", inputTokens: 10, outputTokens: 20, latencyMs: 1 };
        }
        return { text: hugeText, model: "fake-size", provider: "fake", inputTokens: 10, outputTokens: 20, latencyMs: 1 };
      },
    };
    const { handler } = makeTestApp({ provider });
    const { cookiePair } = await loginCookie(handler);

    // Manual oversized widget rejected with 400
    const badManual = await handler(new Request(`${ORIGIN}/api/widgets`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Too big", html: hugeHtml }),
    }), {}, {});
    assert.equal(badManual.status, 400);

    // AI oversized widget HTML rejected cleanly (no widget_html artifact persisted)
    const cWid = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Huge widget", role: "widget", prompt: "Build a huge widget" }),
    }), {}, {});
    const tWid = await cWid.json();
    const rWid = await handler(new Request(`${ORIGIN}/api/tasks/${tWid.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    const dWid = await rWid.json();
    assert.equal(rWid.status, 200);
    assert.equal(dWid.artifact, null);
    assert.ok(dWid.task.note.includes("Widget HTML rejected"));
    assert.ok(dWid.task.result.includes("[Output truncated to staging limit.]"));

    // Oversized text response truncated cleanly
    mode = "huge-text";
    const cTxt = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Huge text", role: "coordinator", prompt: "Write a huge essay" }),
    }), {}, {});
    const tTxt = await cTxt.json();
    const rTxt = await handler(new Request(`${ORIGIN}/api/tasks/${tTxt.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    const dTxt = await rTxt.json();
    assert.equal(rTxt.status, 200);
    assert.ok(dTxt.task.result.length < hugeText.length);
    assert.ok(dTxt.task.result.endsWith("[Output truncated to staging limit.]"));
    assert.ok(dTxt.task.note.includes("Output truncated to"));

    // Oversized prompt (> maxPromptChars) rejected with 400 and NOT stuck in running
    const cLong = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Long prompt", role: "coordinator", prompt: "p".repeat(QUOTA_LIMITS.maxPromptChars + 10) }),
    }), {}, {});
    const tLong = await cLong.json();
    const rLong = await handler(new Request(`${ORIGIN}/api/tasks/${tLong.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    assert.equal(rLong.status, 400);
    const listRes = await handler(new Request(`${ORIGIN}/api/tasks`, { headers: { Cookie: cookiePair } }), {}, {});
    const listData = await listRes.json();
    const savedLong = (Array.isArray(listData) ? listData : listData.tasks).find((t) => t.id === tLong.id);
    assert.equal(savedLong.status, "awaiting_execution");
  });

  it("prevents atomic quota last-unit race and rejects duplicate concurrent task runs with 409", async () => {
    let providerCalls = 0;
    const provider = {
      async status() {
        return { configured: true, available: true, model: "fake-race", provider: "fake" };
      },
      async generate() {
        providerCalls++;
        await new Promise((r) => setTimeout(r, 40));
        return { text: "ok", model: "fake-race", provider: "fake", inputTokens: 10, outputTokens: 10, latencyMs: 40 };
      },
    };
    const { handler, storage } = makeTestApp({ provider });
    const { cookiePair } = await loginCookie(handler);

    // 1. Duplicate concurrent run on SAME task -> 1 succeeds (200), 1 rejected (409), 1 provider call
    const cSame = await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Dup test", role: "coordinator", prompt: "Say ok" }),
    }), {}, {});
    const tSame = await cSame.json();
    const [r1, r2] = await Promise.all([
      handler(new Request(`${ORIGIN}/api/tasks/${tSame.id}/run`, { method: "POST", headers: { Origin: ORIGIN, Cookie: cookiePair } }), {}, {}),
      handler(new Request(`${ORIGIN}/api/tasks/${tSame.id}/run`, { method: "POST", headers: { Origin: ORIGIN, Cookie: cookiePair } }), {}, {}),
    ]);
    const statusesSame = [r1.status, r2.status].sort();
    assert.deepEqual(statusesSame, [200, 409]);
    assert.equal(providerCalls, 1);

    // 2. Last-unit quota race across TWO DIFFERENT tasks (runs_used = 11 / 12)
    storage.dailyQuota.set(utcDayKey(), {
      day: utcDayKey(),
      runs_used: QUOTA_LIMITS.dailyMaxRuns - 1,
      tokens_used: 100,
      updated_at: new Date().toISOString(),
    });
    const cA = await (await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Race A", role: "coordinator", prompt: "Say A" }),
    }), {}, {})).json();
    const cB = await (await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Race B", role: "coordinator", prompt: "Say B" }),
    }), {}, {})).json();

    const [ra, rb] = await Promise.all([
      handler(new Request(`${ORIGIN}/api/tasks/${cA.id}/run`, { method: "POST", headers: { Origin: ORIGIN, Cookie: cookiePair } }), {}, {}),
      handler(new Request(`${ORIGIN}/api/tasks/${cB.id}/run`, { method: "POST", headers: { Origin: ORIGIN, Cookie: cookiePair } }), {}, {}),
    ]);
    assert.deepEqual([ra.status, rb.status].sort(), [200, 429]);
    assert.equal(providerCalls, 2);
    const qRow = await storage.getQuotaRow(utcDayKey());
    assert.equal(qRow.runs_used, QUOTA_LIMITS.dailyMaxRuns);

    // Blocked task was restored to awaiting_execution (not stuck in running)
    const blockedId = ra.status === 429 ? cA.id : cB.id;
    const blockedTask = await storage.getTask(blockedId);
    assert.equal(blockedTask.status, "awaiting_execution");

    // 3. Verify D1StorageAdapter SQL uses single atomic guarded UPDATE for quota & task claim
    let capturedSql = [];
    const mockDb = {
      prepare(sql) {
        capturedSql.push(sql);
        return {
          bind() { return this; },
          async run() { return { meta: { changes: 0 } }; },
          async first() { return { day: utcDayKey(), runs_used: QUOTA_LIMITS.dailyMaxRuns, tokens_used: 0 }; },
          async all() { return { results: [] }; },
        };
      },
    };
    const d1 = new D1StorageAdapter(mockDb);
    const qRes = await d1.reserveQuota(100, utcDayKey());
    assert.equal(qRes.ok, false);
    assert.ok(capturedSql.some((q) => q.includes("runs_used < ?") && q.includes("(tokens_used + ?) <= ?")));
    const cRes = await d1.claimTaskRun("task-x");
    assert.equal(cRes, false);
    assert.ok(capturedSql.some((q) => q.includes("status = 'running'") && q.includes("status != 'running'")));
  });

  it("handles provider timeout, empty output, and malformed payloads cleanly without stuck state", async () => {
    // 1. Timeout handling in WorkersAIProvider
    const hangingAi = {
      run() {
        return new Promise(() => {});
      },
    };
    const timeoutProv = new WorkersAIProvider(hangingAi, { timeoutMs: 80 });
    await assert.rejects(
      () => timeoutProv.generate({ systemPrompt: "sys", userPrompt: "hi" }),
      /timed out/i
    );

    // 2. Malformed & empty payloads rejected in WorkersAIProvider
    for (const badPayload of [null, undefined, {}, { foo: "bar" }, "", "   \n\t  ", { response: "   " }]) {
      const badAi = { async run() { return badPayload; } };
      const badProv = new WorkersAIProvider(badAi);
      await assert.rejects(
        () => badProv.generate({ systemPrompt: "sys", userPrompt: "hi" }),
        /(malformed|empty)/i
      );
    }

    // 3. Non-finite token counts sanitized safely
    const weirdUsageProv = new WorkersAIProvider({
      async run() { return { response: "Hello world", usage: { prompt_tokens: NaN, completion_tokens: -5 } }; },
    });
    const okGen = await weirdUsageProv.generate({ systemPrompt: "sys", userPrompt: "hi" });
    assert.equal(okGen.text, "Hello world");
    assert.ok(Number.isFinite(okGen.inputTokens) && okGen.inputTokens > 0);
    assert.ok(Number.isFinite(okGen.outputTokens) && okGen.outputTokens > 0);

    // 4. Coordinator defense-in-depth on empty custom provider response refunds reserved output tokens
    const emptyCustomProv = {
      async status() { return { configured: true, available: true, model: "fake-empty", provider: "fake" }; },
      async generate() { return { text: "   ", model: "fake-empty", provider: "fake", inputTokens: 5, outputTokens: 0, latencyMs: 1 }; },
    };
    const { handler, storage } = makeTestApp({ provider: emptyCustomProv });
    const { cookiePair } = await loginCookie(handler);
    const cTask = await (await handler(new Request(`${ORIGIN}/api/tasks`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Empty reply", role: "coordinator", prompt: "Trigger empty" }),
    }), {}, {})).json();
    const rTask = await handler(new Request(`${ORIGIN}/api/tasks/${cTask.id}/run`, {
      method: "POST",
      headers: { Origin: ORIGIN, Cookie: cookiePair },
    }), {}, {});
    assert.equal(rTask.status, 502);
    const saved = await storage.getTask(cTask.id);
    assert.equal(saved.status, "error");
    assert.ok(saved.note.includes("empty or malformed"));
    const qRow = await storage.getQuotaRow(utcDayKey());
    assert.equal(qRow.runs_used, 1);
    assert.ok(qRow.tokens_used < QUOTA_LIMITS.maxOutputTokens); // output estimate refunded
  });

  it("stops cleanly at daily Free-tier quota with 429 and zero fallback calls", async () => {
    const provider = makeFakeProvider();
    const { handler } = makeTestApp({ provider });
    const { cookiePair } = await loginCookie(handler);

    for (let i = 0; i < QUOTA_LIMITS.dailyMaxRuns; i++) {
      const c = await handler(
        new Request(`${ORIGIN}/api/tasks`, {
          method: "POST",
          headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
          body: JSON.stringify({ title: `Run ${i}`, prompt: `Explain step ${i}` }),
        }),
        {},
        {}
      );
      const t = await c.json();
      const r = await handler(
        new Request(`${ORIGIN}/api/tasks/${t.id}/run`, {
          method: "POST",
          headers: { Origin: ORIGIN, Cookie: cookiePair },
        }),
        {},
        {}
      );
      assert.equal(r.status, 200);
    }

    assert.equal(provider.calls, QUOTA_LIMITS.dailyMaxRuns);

    // Next AI run MUST fail closed with 429 and NOT invoke provider
    const cOver = await handler(
      new Request(`${ORIGIN}/api/tasks`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: cookiePair, "Content-Type": "application/json" },
        body: JSON.stringify({ title: "Over quota", prompt: "Should be blocked" }),
      }),
      {},
      {}
    );
    const tOver = await cOver.json();
    const rOver = await handler(
      new Request(`${ORIGIN}/api/tasks/${tOver.id}/run`, {
        method: "POST",
        headers: { Origin: ORIGIN, Cookie: cookiePair },
      }),
      {},
      {}
    );
    assert.equal(rOver.status, 429);
    assert.equal(provider.calls, QUOTA_LIMITS.dailyMaxRuns);
  });
});
