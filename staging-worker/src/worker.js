// Thin Cloudflare Worker HTTP adapter.
// Wires D1StorageAdapter + WorkersAIProvider into the portable Coordinator core.
import { WorkersAIProvider, DEFAULT_WORKERS_AI_MODEL } from "./adapters/providers/workers_ai.js";
import { D1StorageAdapter } from "./adapters/storage/d1.js";
import { Coordinator } from "./core/coordinator.js";
import { renderLoginPage } from "./login_page.js";
import {
  checkRateLimit,
  clearLoginFailures,
  clearSessionCookieHeader,
  constantTimeSecretEqual,
  createAuthenticatedSession,
  getClientIp,
  makeSessionCookieHeader,
  parseCookie,
  recordLoginFailure,
  securityHeaders,
  SESSION_COOKIE_NAME,
  sha256Hex,
  verifyAuthenticatedSession,
  verifySameOrigin,
} from "./security/auth.js";

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = securityHeaders("application/json; charset=utf-8");
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(JSON.stringify(data), { status, headers });
}

function htmlResponse(html, status = 200, extraHeaders = {}) {
  const headers = securityHeaders("text/html; charset=utf-8");
  for (const [k, v] of Object.entries(extraHeaders)) headers.set(k, v);
  return new Response(html, { status, headers });
}

async function readJsonBody(request, maxBytes = 256 * 1024) {
  const text = await request.text();
  if (text.length > maxBytes) {
    throw Object.assign(new Error("Request body too large."), { status: 413 });
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON body."), { status: 400 });
  }
}

export function createAppHandler({ storageFactory, providerFactory, secretGetter, assetFetcher }) {
  return async function handleRequest(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method.toUpperCase();

    // Minimal unauthenticated liveness ping (reveals zero user/model/quota data)
    if (path === "/api/ping" && method === "GET") {
      return jsonResponse({ status: "ok", auth_required: true });
    }

    // Strict CSRF / Origin verification on all state-changing requests
    if (!verifySameOrigin(request)) {
      return jsonResponse(
        { error: "Cross-origin or unverified state-changing request rejected." },
        403
      );
    }

    const storage = storageFactory(env);
    const provider = providerFactory(env);
    const coordinator = new Coordinator(storage, provider);

    // --- Authentication Routes ---
    if (path === "/login" && method === "GET") {
      const existing = await verifyAuthenticatedSession(storage, request);
      if (existing) {
        return new Response(null, { status: 302, headers: { Location: "/" } });
      }
      const errParam = url.searchParams.get("error");
      const msg =
        errParam === "invalid"
          ? "Incorrect password. Please try again."
          : errParam === "rate"
          ? "Too many failed attempts. Please wait 15 minutes before trying again."
          : errParam === "config"
          ? "Staging login secret is not configured on the server."
          : "";
      return htmlResponse(renderLoginPage(msg), 200);
    }

    if (path === "/auth/login" && method === "POST") {
      const ip = getClientIp(request);
      const rlKey = `login:${ip}`;
      const rl = await checkRateLimit(storage, rlKey);
      if (!rl.allowed) {
        const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
        if (wantsJson) {
          return jsonResponse(
            { error: "Too many failed login attempts. Try again later.", retry_after_seconds: rl.retryAfterSeconds },
            429
          );
        }
        return new Response(null, {
          status: 303,
          headers: { Location: "/login?error=rate" },
        });
      }

      const secret = secretGetter(env);
      if (!secret || secret.length < 16) {
        const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
        if (wantsJson) return jsonResponse({ error: "Server secret not configured." }, 500);
        return new Response(null, { status: 303, headers: { Location: "/login?error=config" } });
      }

      let password = "";
      const ct = (request.headers.get("Content-Type") || "").toLowerCase();
      if (ct.includes("application/json")) {
        const body = await readJsonBody(request, 8192);
        password = String(body.password || "");
      } else {
        const form = await request.formData();
        password = String(form.get("password") || "");
      }

      const ok = await constantTimeSecretEqual(password, secret);
      if (!ok) {
        await recordLoginFailure(storage, rlKey);
        const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
        if (wantsJson) return jsonResponse({ error: "Invalid password." }, 401);
        return new Response(null, { status: 303, headers: { Location: "/login?error=invalid" } });
      }

      await clearLoginFailures(storage, rlKey);
      const token = await createAuthenticatedSession(storage);
      const cookie = makeSessionCookieHeader(token);
      const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
      if (wantsJson) {
        return jsonResponse({ authenticated: true }, 200, { "Set-Cookie": cookie });
      }
      return new Response(null, {
        status: 303,
        headers: {
          Location: "/",
          "Set-Cookie": cookie,
          "Cache-Control": "no-store",
        },
      });
    }

    if (path === "/auth/logout" && method === "POST") {
      const rawToken = parseCookie(request.headers.get("Cookie"), SESSION_COOKIE_NAME);
      if (rawToken) {
        await storage.deleteSession(await sha256Hex(rawToken));
      }
      const wantsJson = (request.headers.get("Accept") || "").includes("application/json");
      const clear = clearSessionCookieHeader();
      if (wantsJson) {
        return jsonResponse({ authenticated: false }, 200, { "Set-Cookie": clear });
      }
      return new Response(null, {
        status: 303,
        headers: { Location: "/login", "Set-Cookie": clear, "Cache-Control": "no-store" },
      });
    }

    // --- Public minimal icon/manifest/cleanup sw.js ---
    if (method === "GET" && (path === "/icon.svg" || path === "/manifest.webmanifest" || path === "/sw.js")) {
      if (assetFetcher) return assetFetcher(request, env);
    }

    // --- Require Authenticated Session for ALL /api/* and Dashboard Shell ---
    const auth = await verifyAuthenticatedSession(storage, request);
    if (!auth) {
      if (path.startsWith("/api/") || path.startsWith("/sandbox/")) {
        return jsonResponse({ error: "Authentication required." }, 401);
      }
      return new Response(null, { status: 302, headers: { Location: "/login", "Cache-Control": "no-store" } });
    }

    // --- Dedicated opaque-origin sandboxed widget preview endpoint ---
    const sandboxMatch = path.match(/^\/sandbox\/widget\/([^/]+)$/);
    if (sandboxMatch && method === "GET") {
      try {
        await coordinator.init();
        const widgetId = decodeURIComponent(sandboxMatch[1]);
        const data = await coordinator.previewArtifact(widgetId);
        return new Response(data.srcdoc, {
          status: 200,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy": "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self';",
            "Referrer-Policy": "no-referrer",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
          },
        });
      } catch (err) {
        const status = err.status || 404;
        return new Response(err.message || "Widget not found", {
          status,
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
    }

    // --- Authenticated API Routes ---
    if (path.startsWith("/api/")) {
      try {
        await coordinator.init();

        if (path === "/api/health" && method === "GET") {
          return jsonResponse(await coordinator.getHealth());
        }
        if (path === "/api/provider/status" && method === "GET") {
          return jsonResponse(await provider.status());
        }
        if (path === "/api/provider/settings" && method === "GET") {
          return jsonResponse({
            provider: provider.name,
            ollama_model: provider.defaultModel,
            ollama_base_url: "cloudflare-workers-ai-free",
            default_role: "coordinator",
            locked_in_staging: true,
          });
        }

        // Tasks
        if (path === "/api/tasks" && method === "GET") {
          return jsonResponse(await coordinator.listTasks());
        }
        if (path === "/api/tasks" && method === "POST") {
          const body = await readJsonBody(request, 32 * 1024);
          return jsonResponse(await coordinator.createTask(body), 201);
        }
        const taskRunMatch = path.match(/^\/api\/tasks\/([^/]+)\/run$/);
        if (taskRunMatch && method === "POST") {
          const id = decodeURIComponent(taskRunMatch[1]);
          return jsonResponse(await coordinator.runTask(id));
        }
        const taskMatch = path.match(/^\/api\/tasks\/([^/]+)$/);
        if (taskMatch) {
          const id = decodeURIComponent(taskMatch[1]);
          if (method === "PATCH") {
            const body = await readJsonBody(request, 16 * 1024);
            return jsonResponse(await coordinator.updateTask(id, body));
          }
          if (method === "DELETE") {
            return jsonResponse(await coordinator.deleteTask(id));
          }
        }

        // Activity
        if (path === "/api/activity" && method === "GET") {
          return jsonResponse(await coordinator.listActivity());
        }
        if (path === "/api/activity" && method === "DELETE") {
          return jsonResponse(await coordinator.clearActivity());
        }

        // Artifacts & Sandboxed Widgets
        if (path === "/api/artifacts" && method === "GET") {
          const kind = url.searchParams.get("kind") || null;
          return jsonResponse(await coordinator.listArtifacts(kind));
        }
        const artPreviewMatch = path.match(/^\/api\/artifacts\/([^/]+)\/preview$/);
        if (artPreviewMatch && method === "POST") {
          return jsonResponse(await coordinator.previewArtifact(decodeURIComponent(artPreviewMatch[1])));
        }
        const artMatch = path.match(/^\/api\/artifacts\/([^/]+)$/);
        if (artMatch) {
          const id = decodeURIComponent(artMatch[1]);
          if (method === "GET") return jsonResponse(await coordinator.getArtifact(id));
          if (method === "DELETE") return jsonResponse(await coordinator.deleteArtifact(id));
        }
        if (path === "/api/widgets" && method === "POST") {
          const body = await readJsonBody(request, 192 * 1024);
          return jsonResponse(await coordinator.createWidget(body), 201);
        }

        // Memory
        if (path === "/api/memory" && method === "POST") {
          const body = await readJsonBody(request, 16 * 1024);
          return jsonResponse(await coordinator.addMemory(body), 201);
        }
        if (path === "/api/memory/search" && method === "GET") {
          return jsonResponse(await coordinator.searchMemory(url.searchParams.get("q") || ""));
        }

        return jsonResponse({ error: "API route not found." }, 404);
      } catch (err) {
        const status = err && Number.isInteger(err.status) ? err.status : 500;
        const payload = { error: err?.message || "Internal error." };
        if (err && err.quota) payload.quota = err.quota;
        return jsonResponse(payload, status);
      }
    }

    // --- Authenticated Static Dashboard Assets ---
    if (assetFetcher) {
      const assetRes = await assetFetcher(request, env);
      const headers = new Headers(assetRes.headers);
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("X-Frame-Options", "DENY");
      headers.set("Referrer-Policy", "no-referrer");
      headers.set("Cache-Control", "no-store");
      if ((headers.get("Content-Type") || "").includes("text/html")) {
        headers.set(
          "Content-Security-Policy",
          "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self' about: data: blob:; form-action 'self'; base-uri 'self'; frame-ancestors 'none';"
        );
      }
      return new Response(assetRes.body, { status: assetRes.status, headers });
    }

    return new Response("Not found", { status: 404, headers: securityHeaders("text/plain") });
  };
}

const handler = createAppHandler({
  storageFactory: (env) => new D1StorageAdapter(env.DB),
  providerFactory: (env) =>
    new WorkersAIProvider(env.AI, {
      model: env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL,
    }),
  secretGetter: (env) => env.HUB_ADMIN_SECRET || "",
  assetFetcher: (request, env) => env.ASSETS.fetch(request),
});

export default {
  fetch: handler,
};
