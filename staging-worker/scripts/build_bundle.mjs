// Builds a single self-contained ES module Worker bundle (dist/worker-bundle.mjs)
// embedding public/ static assets so staging can deploy with either Wrangler ASSETS or single-file upload.
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const pubDir = path.join(root, "public");
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

const assets = {};
for (const name of fs.readdirSync(pubDir)) {
  const full = path.join(pubDir, name);
  if (!fs.statSync(full).isFile()) continue;
  const ext = path.extname(name);
  assets["/" + name] = {
    type: mime[ext] || "application/octet-stream",
    body: fs.readFileSync(full, "utf8"),
  };
}
assets["/"] = assets["/index.html"];

const inlineAssetsCode = `// Generated embedded static assets for single-file deployment\nexport const EMBEDDED_ASSETS = ${JSON.stringify(assets)};\nexport function serveEmbeddedAsset(request) {\n  const url = new URL(request.url);\n  const entry = EMBEDDED_ASSETS[url.pathname];\n  if (!entry) return new Response("Not found", { status: 404 });\n  return new Response(entry.body, { status: 200, headers: { "Content-Type": entry.type } });\n}\n`;
fs.writeFileSync(path.join(root, "dist", "embedded_assets.mjs"), inlineAssetsCode, "utf8");

// Concatenate ES modules cleanly by stripping relative import/export statements
const orderedFiles = [
  "src/core/roles.js",
  "src/core/calculator.js",
  "src/core/router.js",
  "src/core/quota.js",
  "src/core/widgets.js",
  "src/adapters/providers/interface.js",
  "src/adapters/providers/workers_ai.js",
  "src/adapters/storage/d1.js",
  "src/core/coordinator.js",
  "src/security/auth.js",
  "src/login_page.js",
  "dist/embedded_assets.mjs",
  "src/worker.js",
];

let out = "// Personal AI Hub v0.5.0-staging — single-file Cloudflare Worker bundle\n";
for (const rel of orderedFiles) {
  let code = fs.readFileSync(path.join(root, rel), "utf8");
  // Remove relative import blocks
  code = code.replace(/^import\s+[\s\S]*?from\s+["']\.\/[^"']+["'];?\s*$/gm, "");
  code = code.replace(/^import\s+[\s\S]*?from\s+["']\.\.\/[^"']+["'];?\s*$/gm, "");
  // Strip `export default { ... }` from worker.js (we add our own at bottom)
  if (rel === "src/worker.js") {
    code = code.replace(/const handler = createAppHandler\([\s\S]*$/, "");
  }
  // Convert named exports to plain declarations
  code = code.replace(/^export\s+(?=(?:async\s+)?function|class|const|let|var)/gm, "");
  out += `\n// --- ${rel} ---\n` + code.trim() + "\n";
}

out += `
const handler = createAppHandler({
  storageFactory: (env) => new D1StorageAdapter(env.DB),
  providerFactory: (env) =>
    new WorkersAIProvider(env.AI, {
      model: env.WORKERS_AI_MODEL || DEFAULT_WORKERS_AI_MODEL,
    }),
  secretGetter: (env) => env.HUB_ADMIN_SECRET || "",
  assetFetcher: (request, env) =>
    env && env.ASSETS ? env.ASSETS.fetch(request) : serveEmbeddedAsset(request),
});

export default { fetch: handler };
`;

const bundlePath = path.join(root, "dist", "worker-bundle.mjs");
fs.writeFileSync(bundlePath, out, "utf8");
console.log("Built", bundlePath, "bytes:", fs.statSync(bundlePath).size);
