// In-memory storage adapter implementing the same contract as D1StorageAdapter.
// Used for automated unit/integration tests and demonstrating storage portability.
import { QUOTA_LIMITS, utcDayKey } from "../../core/quota.js";
import {
  STARTER_HOURGLASS_HTML,
  STARTER_HOURGLASS_ID,
  STARTER_HOURGLASS_TITLE,
  validateWidgetHtml,
} from "../../core/widgets.js";

export class MemoryStorageAdapter {
  constructor() {
    this.tasks = new Map();
    this.activity = [];
    this.artifacts = new Map();
    this.memory = [];
    this.sessions = new Map();
    this.rateLimits = new Map();
    this.dailyQuota = new Map();
  }

  async ensureStarterWidget() {
    if (this.artifacts.has(STARTER_HOURGLASS_ID)) return;
    this.artifacts.set(STARTER_HOURGLASS_ID, {
      id: STARTER_HOURGLASS_ID,
      task_id: null,
      title: STARTER_HOURGLASS_TITLE,
      kind: "widget_html",
      mime_type: "text/html",
      content: STARTER_HOURGLASS_HTML,
      validation: validateWidgetHtml(STARTER_HOURGLASS_HTML),
      source: "starter",
      created_at: new Date().toISOString(),
    });
  }

  async listTasks() {
    return [...this.tasks.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  async getTask(id) {
    return this.tasks.get(id) || null;
  }
  async createTask(task) {
    this.tasks.set(task.id, { ...task });
    return { ...task };
  }
  async updateTask(id, patch) {
    const existing = this.tasks.get(id);
    if (!existing) return null;
    const next = { ...existing, ...patch, updated_at: new Date().toISOString() };
    this.tasks.set(id, next);
    return { ...next };
  }
  async claimTaskRun(id) {
    const existing = this.tasks.get(id);
    if (!existing || existing.status === "running") return false;
    this.tasks.set(id, { ...existing, status: "running", updated_at: new Date().toISOString() });
    return true;
  }
  async deleteTask(id) {
    return this.tasks.delete(id);
  }
  async listActivity() {
    return [...this.activity].sort((a, b) => b.created_at.localeCompare(a.created_at));
  }
  async addActivity(entry) {
    this.activity.push({ ...entry });
    return { ...entry };
  }
  async clearActivity() {
    this.activity = [];
  }
  async listArtifacts(kind = null) {
    const items = [...this.artifacts.values()].sort((a, b) =>
      b.created_at.localeCompare(a.created_at)
    );
    return kind ? items.filter((a) => a.kind === kind) : items;
  }
  async getArtifact(id) {
    return this.artifacts.get(id) || null;
  }
  async createArtifact(artifact) {
    this.artifacts.set(artifact.id, { ...artifact });
    return { ...artifact };
  }
  async deleteArtifact(id) {
    return this.artifacts.delete(id);
  }
  async addMemory(entry) {
    this.memory.push({ ...entry });
    return { ...entry };
  }
  async searchMemory(q) {
    const needle = String(q || "").trim().toLowerCase();
    return this.memory.filter(
      (m) => m.key.toLowerCase().includes(needle) || m.value.toLowerCase().includes(needle)
    );
  }

  async getQuotaRow(day = utcDayKey()) {
    return this.dailyQuota.get(day) || null;
  }
  async reserveQuota(estimatedTokens, day = utcDayKey()) {
    const reserveTok = Math.max(1, Math.ceil(Number(estimatedTokens) || 1));
    const cur = this.dailyQuota.get(day) || {
      day,
      runs_used: 0,
      tokens_used: 0,
      updated_at: new Date().toISOString(),
    };
    if (
      cur.runs_used >= QUOTA_LIMITS.dailyMaxRuns ||
      cur.tokens_used + reserveTok > QUOTA_LIMITS.dailyMaxTokens
    ) {
      this.dailyQuota.set(day, cur);
      return { ok: false, row: { ...cur }, reservedTokens: reserveTok };
    }
    const next = {
      day,
      runs_used: cur.runs_used + 1,
      tokens_used: cur.tokens_used + reserveTok,
      updated_at: new Date().toISOString(),
    };
    this.dailyQuota.set(day, next);
    return { ok: true, row: { ...next }, reservedTokens: reserveTok };
  }
  async adjustQuotaTokens(deltaTokens, day = utcDayKey()) {
    const cur = this.dailyQuota.get(day);
    if (!cur) return null;
    const next = {
      ...cur,
      tokens_used: Math.max(0, cur.tokens_used + Math.round(Number(deltaTokens) || 0)),
      updated_at: new Date().toISOString(),
    };
    this.dailyQuota.set(day, next);
    return { ...next };
  }

  async createSession({ tokenHash, expiresAt, nowMs }) {
    this.sessions.set(tokenHash, {
      token_hash: tokenHash,
      created_at: new Date(nowMs).toISOString(),
      expires_at: expiresAt,
      last_seen_at: nowMs,
    });
  }
  async getSession(tokenHash) {
    return this.sessions.get(tokenHash) || null;
  }
  async touchSession(tokenHash, nowMs) {
    const s = this.sessions.get(tokenHash);
    if (s) s.last_seen_at = nowMs;
  }
  async deleteSession(tokenHash) {
    this.sessions.delete(tokenHash);
  }
  async pruneExpiredSessions(nowMs) {
    for (const [k, v] of this.sessions.entries()) {
      if (v.expires_at <= nowMs) this.sessions.delete(k);
    }
  }

  async getRateLimit(key) {
    return this.rateLimits.get(key) || null;
  }
  async upsertRateLimit({ key, attempts, windowStart, lockedUntil }) {
    this.rateLimits.set(key, {
      key,
      attempts,
      window_start: windowStart,
      locked_until: lockedUntil,
    });
  }
  async deleteRateLimit(key) {
    this.rateLimits.delete(key);
  }
}
