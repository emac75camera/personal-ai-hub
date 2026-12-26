// Platform-independent Coordinator service.
// Zero Cloudflare/Node-specific imports: accepts any storageAdapter + aiProvider.
import { resolveExecutionRoute } from "./router.js";
import { buildQuotaStatus, estimateTokens, QUOTA_LIMITS, utcDayKey } from "./quota.js";
import { buildSystemPrompt, normalizeRole, ROLE_IDS } from "./roles.js";
import {
  extractWidgetHtml,
  SANDBOX_ATTRIBUTE,
  STARTER_HOURGLASS_ID,
  validateWidgetHtml,
  WIDGET_CSP,
  WIDGET_LIMITATIONS,
  wrapWidgetSrcdoc,
} from "./widgets.js";

function makeId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

export class Coordinator {
  constructor(storage, provider, { appVersion = "0.5.0-staging" } = {}) {
    this.storage = storage;
    this.provider = provider;
    this.appVersion = appVersion;
  }

  async init() {
    await this.storage.ensureStarterWidget();
  }

  async getHealth() {
    const providerStatus = await this.provider.status();
    const quotaRow = await this.storage.getQuotaRow(utcDayKey());
    const quota = buildQuotaStatus(quotaRow);
    return {
      ok: true,
      status: "ok",
      version: this.appVersion,
      mode: "private-staging-cloudflare-free",
      roles: ROLE_IDS,
      provider: providerStatus,
      quota,
      widgets: {
        sandbox: SANDBOX_ATTRIBUTE,
        csp: WIDGET_CSP,
        limitations: WIDGET_LIMITATIONS,
      },
      internet_access: "explicit Cloudflare Workers AI Free tier only (no fallback, no paid upgrade)",
    };
  }

  async listTasks() {
    return await this.storage.listTasks();
  }

  async createTask({ title, prompt, role }) {
    const cleanPrompt = String(prompt || title || "").trim();
    if (!cleanPrompt) {
      throw Object.assign(new Error("Task prompt cannot be empty."), { status: 400 });
    }
    if (cleanPrompt.length > QUOTA_LIMITS.maxTaskChars) {
      throw Object.assign(
        new Error(`Task prompt exceeds ${QUOTA_LIMITS.maxTaskChars} characters.`),
        { status: 400 }
      );
    }
    const cleanTitle = String(title || cleanPrompt.slice(0, 80)).trim().slice(0, 120);
    const normRole = normalizeRole(role);
    const now = new Date().toISOString();
    const task = {
      id: makeId("task"),
      title: cleanTitle || "Untitled task",
      prompt: cleanPrompt,
      role: normRole,
      status: "awaiting_execution",
      result: null,
      model_used: null,
      provider_used: null,
      note: null,
      created_at: now,
      updated_at: now,
    };
    await this.storage.createTask(task);
    await this.storage.addActivity({
      id: makeId("act"),
      message: `Created ${normRole} task: ${task.title}`,
      kind: "task",
      created_at: now,
    });
    return task;
  }

  async updateTask(id, patch) {
    const allowed = {};
    if (typeof patch.title === "string") allowed.title = patch.title.trim().slice(0, 120);
    if (typeof patch.status === "string") {
      const valid = ["awaiting_execution", "completed", "error"];
      if (!valid.includes(patch.status)) {
        throw Object.assign(new Error("Invalid task status."), { status: 400 });
      }
      allowed.status = patch.status;
    }
    if (typeof patch.role === "string") allowed.role = normalizeRole(patch.role);
    const updated = await this.storage.updateTask(id, allowed);
    if (!updated) throw Object.assign(new Error("Task not found."), { status: 404 });
    return updated;
  }

  async deleteTask(id) {
    const ok = await this.storage.deleteTask(id);
    if (!ok) throw Object.assign(new Error("Task not found."), { status: 404 });
    await this.storage.addActivity({
      id: makeId("act"),
      message: `Deleted task ${id}`,
      kind: "task",
      created_at: new Date().toISOString(),
    });
    return { deleted: true, id };
  }

  async runTask(id) {
    const task = await this.storage.getTask(id);
    if (!task) throw Object.assign(new Error("Task not found."), { status: 404 });

    // 0. Atomic duplicate-run / idempotency lock
    const prevStatus = task.status === "running" ? "awaiting_execution" : task.status;
    if (typeof this.storage.claimTaskRun === "function") {
      const claimed = await this.storage.claimTaskRun(id);
      if (!claimed) {
        throw Object.assign(
          new Error("Task is already running. Wait for it to finish before retrying."),
          { status: 409 }
        );
      }
    } else if (task.status === "running") {
      throw Object.assign(
        new Error("Task is already running. Wait for it to finish before retrying."),
        { status: 409 }
      );
    }

    // 1. Coordinator deterministic routing (0 extra AI tokens)
    const decision = resolveExecutionRoute(task);
    const calc = decision.calc;
    if (decision.route === "calculator" && calc) {
      const resultText = calc.error
        ? `Calculation error for \`${calc.expression}\`: ${calc.error}`
        : `${calc.expression} = ${calc.formatted}`;
      const status = calc.error ? "error" : "completed";
      const updated = await this.storage.updateTask(id, {
        status,
        result: resultText,
        model_used: "deterministic-calculator",
        provider_used: "local-core",
        note: "Evaluated by bounded arithmetic parser (0 AI tokens used).",
      });
      await this.storage.addActivity({
        id: makeId("act"),
        message: `Calculator evaluated task: ${task.title}`,
        kind: "calculator",
        created_at: new Date().toISOString(),
      });
      return { task: updated, artifact: null, route: { name: decision.route, effective_role: decision.effectiveRole, auto_routed: decision.autoRouted, reason: decision.reason }, quota: buildQuotaStatus(await this.storage.getQuotaRow()) };
    }

    // 2. Enforce strict input bound before AI inference
    if (task.prompt.length > QUOTA_LIMITS.maxPromptChars) {
      await this.storage.updateTask(id, { status: prevStatus });
      throw Object.assign(
        new Error(
          `AI inference prompt exceeds staging cap of ${QUOTA_LIMITS.maxPromptChars} characters.`
        ),
        { status: 400 }
      );
    }

    // 3. Atomic conservative quota reservation (fails closed, NO fallback, NO paid upgrade)
    const sysPrompt = buildSystemPrompt(decision.effectiveRole);
    const estInput = estimateTokens(sysPrompt + "\n" + task.prompt);
    const estTotal = estInput + QUOTA_LIMITS.maxOutputTokens;
    const day = utcDayKey();
    const reservation = await this.storage.reserveQuota(estTotal, day);
    if (!reservation.ok) {
      await this.storage.updateTask(id, { status: prevStatus });
      const quotaStatus = buildQuotaStatus(reservation.row);
      await this.storage.addActivity({
        id: makeId("act"),
        message: `Quota cap blocked AI run (${quotaStatus.runs_used}/${quotaStatus.runs_limit} runs, ${quotaStatus.tokens_used}/${quotaStatus.tokens_limit} est tokens). No fallback used.`,
        kind: "quota",
        created_at: new Date().toISOString(),
      });
      throw Object.assign(
        new Error(
          `Daily staging Free-tier quota reached (${quotaStatus.runs_used}/${quotaStatus.runs_limit} runs, ${quotaStatus.tokens_used}/${quotaStatus.tokens_limit} tokens). No fallback or paid upgrade is configured.`
        ),
        { status: 429, quota: quotaStatus }
      );
    }

    // 4. Execute inference through provider adapter
    let gen;
    try {
      gen = await this.provider.generate({
        systemPrompt: sysPrompt,
        userPrompt: task.prompt,
        maxTokens: QUOTA_LIMITS.maxOutputTokens,
      });
    } catch (err) {
      // Keep the run counted conservatively to prevent runaway error loops,
      // but refund unused estimated output tokens so a failed call doesn't wipe the day.
      await this.storage.adjustQuotaTokens(-QUOTA_LIMITS.maxOutputTokens, day);
      await this.storage.updateTask(id, {
        status: "error",
        note: `Inference failed (no fallback): ${err.message}`,
      });
      throw Object.assign(new Error(`Inference failed (no fallback): ${err.message}`), {
        status: 502,
      });
    }

    // Defense-in-depth: reject malformed or empty provider outputs
    if (!gen || typeof gen.text !== "string" || !gen.text.trim()) {
      await this.storage.adjustQuotaTokens(-QUOTA_LIMITS.maxOutputTokens, day);
      await this.storage.updateTask(id, {
        status: "error",
        note: "Inference failed (no fallback): provider returned empty or malformed output.",
      });
      throw Object.assign(
        new Error("Inference failed (no fallback): provider returned empty or malformed output."),
        { status: 502 }
      );
    }

    // Reconcile reserved estimate against actual tokens reported (clamped finite non-negative)
    const inTok = Number.isFinite(Number(gen.inputTokens)) && Number(gen.inputTokens) >= 0 ? Math.ceil(Number(gen.inputTokens)) : estInput;
    const outTok = Number.isFinite(Number(gen.outputTokens)) && Number(gen.outputTokens) >= 0 ? Math.ceil(Number(gen.outputTokens)) : estimateTokens(gen.text);
    const actualTotal = inTok + outTok;
    await this.storage.adjustQuotaTokens(actualTotal - reservation.reservedTokens, day);

    // Enforce bounded persisted text result size
    const rawText = gen.text;
    const isTruncated = rawText.length > QUOTA_LIMITS.maxOutputChars;
    const persistedText = isTruncated
      ? rawText.slice(0, QUOTA_LIMITS.maxOutputChars) + "\n\n[Output truncated to staging limit.]"
      : rawText;

    // 5. Extract & validate widget HTML when routed to widget builder
    let artifact = null;
    const routePrefix = decision.autoRouted
      ? `Routed by Coordinator → ${decision.effectiveRole}. `
      : "";
    let note = `${routePrefix}Processed via ${gen.provider} (${gen.model}) in ${gen.latencyMs}ms · ${actualTotal} tokens.`;
    const maybeHtml = decision.route === "widget" ? extractWidgetHtml(gen.text) : null;

    if (maybeHtml) {
      const validation = validateWidgetHtml(maybeHtml);
      if (validation.valid) {
        artifact = {
          id: makeId("widget"),
          task_id: task.id,
          title: task.title,
          kind: "widget_html",
          mime_type: "text/html",
          content: maybeHtml,
          validation,
          source: "ai_task",
          created_at: new Date().toISOString(),
        };
        await this.storage.createArtifact(artifact);
        if (decision.autoRouted) {
          await this.storage.addActivity({
            id: makeId("act"),
            message: `Coordinator routed task to widget builder: ${task.title}`,
            kind: "routing",
            created_at: new Date().toISOString(),
          });
        }
        note += validation.warning_count
          ? ` Saved widget with ${validation.warning_count} static warning(s).`
          : " Saved sandboxed widget cleanly.";
      } else {
        note += ` Widget HTML rejected: ${validation.error}`;
      }
    } else if (decision.route === "widget") {
      artifact = {
        id: makeId("artifact"),
        task_id: task.id,
        title: task.title,
        kind: "text",
        mime_type: "text/plain",
        content: persistedText,
        validation: null,
        source: "ai_task",
        created_at: new Date().toISOString(),
      };
      await this.storage.createArtifact(artifact);
      note += " Model returned prose without a valid HTML widget block; saved as text.";
    }

    if (isTruncated) {
      note += ` Output truncated to ${QUOTA_LIMITS.maxOutputChars} chars.`;
    }
    const updated = await this.storage.updateTask(id, {
      status: "completed",
      result: persistedText,
      model_used: gen.model,
      provider_used: gen.provider,
      note,
    });
    await this.storage.addActivity({
      id: makeId("act"),
      message: `Completed ${task.role} task (${actualTotal} tokens): ${task.title}`,
      kind: "run",
      created_at: new Date().toISOString(),
    });
    const quota = buildQuotaStatus(await this.storage.getQuotaRow(day));
    return { task: updated, artifact, route: { name: decision.route, effective_role: decision.effectiveRole, auto_routed: decision.autoRouted, reason: decision.reason }, quota };
  }

  async listActivity() {
    return await this.storage.listActivity();
  }

  async clearActivity() {
    await this.storage.clearActivity();
    return { cleared: true };
  }

  async listArtifacts(kind = null) {
    return await this.storage.listArtifacts(kind);
  }

  async getArtifact(id) {
    const a = await this.storage.getArtifact(id);
    if (!a) throw Object.assign(new Error("Artifact not found."), { status: 404 });
    return a;
  }

  async createWidget({ title, html }) {
    const validation = validateWidgetHtml(html);
    if (!validation.valid) {
      throw Object.assign(new Error(validation.error), { status: 400 });
    }
    const widget = {
      id: makeId("widget"),
      task_id: null,
      title: String(title || "Manual widget").trim().slice(0, 120) || "Manual widget",
      kind: "widget_html",
      mime_type: "text/html",
      content: String(html),
      validation,
      source: "manual",
      created_at: new Date().toISOString(),
    };
    await this.storage.createArtifact(widget);
    await this.storage.addActivity({
      id: makeId("act"),
      message: `Saved manual widget: ${widget.title}`,
      kind: "widget",
      created_at: widget.created_at,
    });
    return widget;
  }

  async previewArtifact(id) {
    const artifact = await this.getArtifact(id);
    if (artifact.kind !== "widget_html") {
      throw Object.assign(new Error("Artifact is not a previewable HTML widget."), { status: 400 });
    }
    const validation = validateWidgetHtml(artifact.content);
    if (!validation.valid) {
      throw Object.assign(new Error(validation.error), { status: 400 });
    }
    return {
      id: artifact.id,
      title: artifact.title,
      sandbox: SANDBOX_ATTRIBUTE,
      csp: WIDGET_CSP,
      limitations: WIDGET_LIMITATIONS,
      validation,
      srcdoc: wrapWidgetSrcdoc(artifact.content),
    };
  }

  async deleteArtifact(id) {
    if (id === STARTER_HOURGLASS_ID) {
      throw Object.assign(new Error("Starter hourglass widget cannot be deleted."), { status: 400 });
    }
    const ok = await this.storage.deleteArtifact(id);
    if (!ok) throw Object.assign(new Error("Artifact not found."), { status: 404 });
    return { deleted: true, id };
  }

  async addMemory({ key, value }) {
    const cleanKey = String(key || "").trim().slice(0, 120);
    const cleanVal = String(value || "").trim().slice(0, 4000);
    if (!cleanKey || !cleanVal) {
      throw Object.assign(new Error("Memory key and value are required."), { status: 400 });
    }
    const entry = {
      id: makeId("mem"),
      key: cleanKey,
      value: cleanVal,
      created_at: new Date().toISOString(),
    };
    return await this.storage.addMemory(entry);
  }

  async searchMemory(q) {
    return await this.storage.searchMemory(q);
  }
}
