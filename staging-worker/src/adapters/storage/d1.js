// Cloudflare D1 storage adapter (SQLite-compatible, replaceable).
import { QUOTA_LIMITS, utcDayKey } from "../../core/quota.js";
import {
  STARTER_HOURGLASS_HTML,
  STARTER_HOURGLASS_ID,
  STARTER_HOURGLASS_TITLE,
  validateWidgetHtml,
} from "../../core/widgets.js";

function parseArtifact(row) {
  if (!row) return null;
  let validation = null;
  if (row.validation_json) {
    try {
      validation = JSON.parse(row.validation_json);
    } catch {
      validation = null;
    }
  }
  return {
    id: row.id,
    task_id: row.task_id || null,
    title: row.title,
    kind: row.kind || "text",
    mime_type: row.mime_type || "text/plain",
    content: row.content,
    validation,
    source: row.source || "task",
    created_at: row.created_at,
  };
}

export class D1StorageAdapter {
  constructor(db) {
    if (!db) throw new Error("D1 database binding is required");
    this.db = db;
  }

  async ensureStarterWidget() {
    const val = validateWidgetHtml(STARTER_HOURGLASS_HTML);
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `INSERT OR IGNORE INTO artifacts (id, task_id, title, kind, mime_type, content, validation_json, source, created_at)
         VALUES (?, NULL, ?, 'widget_html', 'text/html', ?, ?, 'starter', ?)`
      )
      .bind(
        STARTER_HOURGLASS_ID,
        STARTER_HOURGLASS_TITLE,
        STARTER_HOURGLASS_HTML,
        JSON.stringify(val),
        now
      )
      .run();
  }

  async listTasks() {
    const res = await this.db
      .prepare("SELECT * FROM tasks ORDER BY created_at DESC LIMIT 200")
      .all();
    return res.results || [];
  }

  async getTask(id) {
    return await this.db.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();
  }

  async createTask(task) {
    await this.db
      .prepare(
        `INSERT INTO tasks (id, title, prompt, role, status, result, model_used, provider_used, note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        task.id,
        task.title,
        task.prompt,
        task.role,
        task.status,
        task.result ?? null,
        task.model_used ?? null,
        task.provider_used ?? null,
        task.note ?? null,
        task.created_at,
        task.updated_at
      )
      .run();
    return task;
  }

  async updateTask(id, patch) {
    const existing = await this.getTask(id);
    if (!existing) return null;
    const next = {
      ...existing,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    await this.db
      .prepare(
        `UPDATE tasks
         SET title = ?, prompt = ?, role = ?, status = ?, result = ?, model_used = ?, provider_used = ?, note = ?, updated_at = ?
         WHERE id = ?`
      )
      .bind(
        next.title,
        next.prompt,
        next.role,
        next.status,
        next.result ?? null,
        next.model_used ?? null,
        next.provider_used ?? null,
        next.note ?? null,
        next.updated_at,
        id
      )
      .run();
    return next;
  }

  async claimTaskRun(id) {
    const res = await this.db
      .prepare(
        `UPDATE tasks
         SET status = 'running', updated_at = ?
         WHERE id = ? AND status != 'running'`
      )
      .bind(new Date().toISOString(), id)
      .run();
    return Boolean(res.meta && res.meta.changes === 1);
  }

  async deleteTask(id) {
    const res = await this.db.prepare("DELETE FROM tasks WHERE id = ?").bind(id).run();
    return Boolean(res.meta && res.meta.changes > 0);
  }

  async listActivity() {
    const res = await this.db
      .prepare("SELECT * FROM activity ORDER BY created_at DESC LIMIT 200")
      .all();
    return res.results || [];
  }

  async addActivity(entry) {
    await this.db
      .prepare("INSERT INTO activity (id, message, kind, created_at) VALUES (?, ?, ?, ?)")
      .bind(entry.id, entry.message, entry.kind || "info", entry.created_at)
      .run();
    return entry;
  }

  async clearActivity() {
    await this.db.prepare("DELETE FROM activity").run();
  }

  async listArtifacts(kind = null) {
    if (kind) {
      const res = await this.db
        .prepare("SELECT * FROM artifacts WHERE kind = ? ORDER BY created_at DESC LIMIT 200")
        .bind(kind)
        .all();
      return (res.results || []).map(parseArtifact);
    }
    const res = await this.db
      .prepare("SELECT * FROM artifacts ORDER BY created_at DESC LIMIT 200")
      .all();
    return (res.results || []).map(parseArtifact);
  }

  async getArtifact(id) {
    const row = await this.db.prepare("SELECT * FROM artifacts WHERE id = ?").bind(id).first();
    return parseArtifact(row);
  }

  async createArtifact(artifact) {
    await this.db
      .prepare(
        `INSERT INTO artifacts (id, task_id, title, kind, mime_type, content, validation_json, source, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        artifact.id,
        artifact.task_id ?? null,
        artifact.title,
        artifact.kind,
        artifact.mime_type,
        artifact.content,
        artifact.validation ? JSON.stringify(artifact.validation) : null,
        artifact.source || "task",
        artifact.created_at
      )
      .run();
    return artifact;
  }

  async deleteArtifact(id) {
    const res = await this.db.prepare("DELETE FROM artifacts WHERE id = ?").bind(id).run();
    return Boolean(res.meta && res.meta.changes > 0);
  }

  async addMemory(entry) {
    await this.db
      .prepare("INSERT INTO memory (id, key, value, created_at) VALUES (?, ?, ?, ?)")
      .bind(entry.id, entry.key, entry.value, entry.created_at)
      .run();
    return entry;
  }

  async searchMemory(q) {
    const like = `%${String(q || "").trim()}%`;
    const res = await this.db
      .prepare("SELECT * FROM memory WHERE key LIKE ? OR value LIKE ? ORDER BY created_at DESC LIMIT 50")
      .bind(like, like)
      .all();
    return res.results || [];
  }

  // --- Atomic Daily Quota Ledger ---
  async getQuotaRow(day = utcDayKey()) {
    return await this.db.prepare("SELECT * FROM daily_quota WHERE day = ?").bind(day).first();
  }

  // Atomically reserves 1 run + estimated input/output tokens.
  // Returns { ok: true, row } if within bounds, or { ok: false, row } if exhausted (fails closed).
  async reserveQuota(estimatedTokens, day = utcDayKey()) {
    const now = new Date().toISOString();
    const reserveTok = Math.max(1, Math.ceil(Number(estimatedTokens) || 1));

    await this.db
      .prepare(
        `INSERT OR IGNORE INTO daily_quota (day, runs_used, tokens_used, updated_at)
         VALUES (?, 0, 0, ?)`
      )
      .bind(day, now)
      .run();

    const updateRes = await this.db
      .prepare(
        `UPDATE daily_quota
         SET runs_used = runs_used + 1,
             tokens_used = tokens_used + ?,
             updated_at = ?
         WHERE day = ?
           AND runs_used < ?
           AND (tokens_used + ?) <= ?`
      )
      .bind(
        reserveTok,
        now,
        day,
        QUOTA_LIMITS.dailyMaxRuns,
        reserveTok,
        QUOTA_LIMITS.dailyMaxTokens
      )
      .run();

    const row = await this.getQuotaRow(day);
    return { ok: Boolean(updateRes.meta && updateRes.meta.changes === 1), row, reservedTokens: reserveTok };
  }

  // Reconciles reserved estimate with actual token usage reported by provider.
  async adjustQuotaTokens(deltaTokens, day = utcDayKey()) {
    const delta = Math.round(Number(deltaTokens) || 0);
    if (delta === 0) return await this.getQuotaRow(day);
    const now = new Date().toISOString();
    await this.db
      .prepare(
        `UPDATE daily_quota
         SET tokens_used = MAX(0, tokens_used + ?),
             updated_at = ?
         WHERE day = ?`
      )
      .bind(delta, now, day)
      .run();
    return await this.getQuotaRow(day);
  }

  // --- Sessions (hashed tokens only) ---
  async createSession({ tokenHash, expiresAt, nowMs }) {
    await this.db
      .prepare(
        `INSERT INTO sessions (token_hash, created_at, expires_at, last_seen_at)
         VALUES (?, ?, ?, ?)`
      )
      .bind(tokenHash, new Date(nowMs).toISOString(), expiresAt, nowMs)
      .run();
  }

  async getSession(tokenHash) {
    return await this.db
      .prepare("SELECT * FROM sessions WHERE token_hash = ?")
      .bind(tokenHash)
      .first();
  }

  async touchSession(tokenHash, nowMs) {
    await this.db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
      .bind(nowMs, tokenHash)
      .run();
  }

  async deleteSession(tokenHash) {
    await this.db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }

  async pruneExpiredSessions(nowMs) {
    await this.db.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(nowMs).run();
  }

  // --- Rate Limits ---
  async getRateLimit(key) {
    return await this.db.prepare("SELECT * FROM rate_limits WHERE key = ?").bind(key).first();
  }

  async upsertRateLimit({ key, attempts, windowStart, lockedUntil }) {
    await this.db
      .prepare(
        `INSERT INTO rate_limits (key, attempts, window_start, locked_until)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           attempts = excluded.attempts,
           window_start = excluded.window_start,
           locked_until = excluded.locked_until`
      )
      .bind(key, attempts, windowStart, lockedUntil)
      .run();
  }

  async deleteRateLimit(key) {
    await this.db.prepare("DELETE FROM rate_limits WHERE key = ?").bind(key).run();
  }
}
