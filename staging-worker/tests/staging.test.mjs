import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MemoryStorageAdapter } from "../src/adapters/storage/memory.js";
import { tryCalculate } from "../src/core/calculator.js";
import { QUOTA_LIMITS } from "../src/core/quota.js";
import { SANDBOX_ATTRIBUTE, STARTER_HOURGLASS_ID, validateWidgetHtml } from "../src/core/widgets.js";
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
