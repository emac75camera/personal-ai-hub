(() => {
  const STORAGE_KEY = "personal-ai-hub-v1";
  const ROLE_LABELS = {
    coordinator: "Coordinator",
    research: "Research",
    development: "Development",
    review: "Review & security",
    dashboard: "Dashboard",
    widget: "Widget builder",
  };

  const state = loadState();
  const $ = (id) => document.getElementById(id);

  let apiOnline = false;
  let providerStatus = {
    provider: "ollama",
    reachable: false,
    base_url: "http://127.0.0.1:11434",
    configured_model: "",
    models: [],
    model_ready: false,
    error: "Checking Cloudflare Workers AI status...",
  };
  let providerSettings = {
    ollama_base_url: "http://127.0.0.1:11434",
    ollama_model: "",
    default_role: "coordinator",
  };
  const runningTaskIds = new Set();
  const expandedTaskIds = new Set();
  let widgets = [];
  let selectedWidgetId = null;
  let previewRunning = false;
  let sourceVisible = false;

  function loadState() {
    try {
      const saved = {};
      return {
        tasks: Array.isArray(saved.tasks) ? saved.tasks : [],
        activity: Array.isArray(saved.activity) ? saved.activity : [],
      };
    } catch {
      return { tasks: [], activity: [] };
    }
  }

  function persistLocal() {
    try {
      /* staging: private data stays in D1, never localStorage */
    } catch {}
  }

  function localActivity(message) {
    state.activity.unshift({ message, at: new Date().toISOString() });
    state.activity = state.activity.slice(0, 100);
    persistLocal();
  }

  async function api(path, options = {}) {
    const response = await fetch("/api" + path, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    });
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (response.status === 401) { window.location.assign("/login"); throw new Error("Authentication required."); }
    if (!response.ok) {
      const err = new Error((data && data.detail) || "Coordinator request failed (" + response.status + ").");
      err.status = response.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function updateProviderUI() {
    const ready = apiOnline && providerStatus.reachable && providerStatus.model_ready;
    const reachableOnly = apiOnline && providerStatus.reachable && !providerStatus.model_ready;

    const stat = $("provider-stat");
    const foot = $("provider-stat-foot");
    if (stat && foot) {
      if (!apiOnline) {
        stat.textContent = "Offline";
        stat.style.color = "#d6b879";
        foot.textContent = "Coordinator offline";
      } else if (ready) {
        stat.textContent = "Ready";
        stat.style.color = "var(--green)";
        foot.textContent = providerStatus.configured_model || "Workers AI Free ready";
      } else if (reachableOnly) {
        stat.textContent = "No model";
        stat.style.color = "#e6cb85";
        foot.textContent = "Pick a model in Connections";
      } else {
        stat.textContent = "Offline";
        stat.style.color = "#e89b8d";
        foot.textContent = "Workers AI unavailable";
      }
    }

    const glanceStatus = $("ollama-glance-status");
    if (glanceStatus) {
      if (!apiOnline) {
        glanceStatus.textContent = "Unavailable";
        glanceStatus.className = "muted";
      } else if (ready) {
        glanceStatus.textContent = "Connected";
        glanceStatus.className = "good";
      } else if (reachableOnly) {
        glanceStatus.textContent = "Needs model";
        glanceStatus.className = "muted";
      } else {
        glanceStatus.textContent = "Offline";
        glanceStatus.className = "muted";
      }
    }

    const glanceModel = $("ollama-glance-model");
    if (glanceModel) {
      const model = providerStatus.configured_model || providerSettings.ollama_model;
      glanceModel.textContent = model || "None selected";
      glanceModel.className = model && ready ? "good" : "muted";
    }

    const badge = $("ollama-badge");
    const msg = $("ollama-message");
    if (badge && msg) {
      if (!apiOnline) {
        badge.textContent = "API OFFLINE";
        badge.className = "connection-status offline";
        msg.textContent = "Hosted staging coordinator API is unavailable. Check your sign-in session or Cloudflare Workers status.";
        msg.className = "provider-message err";
      } else if (ready) {
        badge.textContent = "READY";
        badge.className = "connection-status ready";
        msg.textContent =
          "Cloudflare Workers AI Free tier is connected (" + (providerStatus.base_url || "cloudflare-workers-ai-free") +
          ") and model '" + providerStatus.configured_model + "' is ready for manual task runs.";
        msg.className = "provider-message ok";
      } else if (reachableOnly) {
        badge.textContent = "MODEL NEEDED";
        badge.className = "connection-status warn";
        msg.textContent = providerStatus.error || "Workers AI is reachable. Select an approved model below.";
        msg.className = "provider-message warn";
      } else {
        badge.textContent = "OFFLINE";
        badge.className = "connection-status offline";
        msg.textContent = providerStatus.error || "Cannot reach Cloudflare Workers AI.";
        msg.className = "provider-message err";
      }
    }

    const modelsList = $("ollama-models-list");
    if (modelsList) {
      modelsList.replaceChildren();
      (providerStatus.models || []).forEach((name) => {
        const option = document.createElement("option");
        option.value = name;
        modelsList.appendChild(option);
      });
    }

    const modelsCount = $("ollama-models-count");
    if (modelsCount) {
      if (!apiOnline || !providerStatus.reachable) {
        modelsCount.textContent = "";
      } else {
        const count = (providerStatus.models || []).length;
        modelsCount.textContent = count === 1 ? "1 approved model available" : count + " approved models available";
      }
    }

    const urlInput = $("ollama-url-input");
    const modelInput = $("ollama-model-input");
    const roleSelect = $("default-role-select");
    if (urlInput && document.activeElement !== urlInput && providerSettings.ollama_base_url) {
      urlInput.value = providerSettings.ollama_base_url;
    }
    if (modelInput && document.activeElement !== modelInput) {
      modelInput.value = providerSettings.ollama_model || "";
    }
    if (roleSelect && document.activeElement !== roleSelect && providerSettings.default_role) {
      roleSelect.value = providerSettings.default_role;
    }

    const rolesFoot = $("roles-stat-foot");
    if (rolesFoot) {
      rolesFoot.textContent = ready ? "Ready via Workers AI Free" : "Prompt profiles";
    }

    document.querySelectorAll("[data-role-state]").forEach((el) => {
      if (!apiOnline) {
        el.textContent = "○ Coordinator offline";
        el.style.color = "#b8a779";
      } else if (ready) {
        el.textContent = "● Ready · " + providerStatus.configured_model;
        el.style.color = "var(--green)";
      } else if (reachableOnly) {
        el.textContent = "○ Select a model in Connections";
        el.style.color = "#e6cb85";
      } else {
        el.textContent = "○ Workers AI offline";
        el.style.color = "#e89b8d";
      }
    });
  }

  function updateConnectionUI() {
    const indicator = document.querySelector(".local-indicator");
    if (indicator) {
      indicator.querySelector("b").textContent = apiOnline ? "Hosted coordinator" : "Browser fallback";
      indicator.querySelector("small").textContent = apiOnline ? "Cloudflare D1 connected" : "API unavailable · local storage";
    }
    const pill = document.querySelector(".prototype-pill");
    if (pill) {
      const ready = apiOnline && providerStatus.model_ready;
      pill.lastChild.textContent = ready
        ? " CLOUDFLARE AI READY"
        : apiOnline
          ? " COORDINATOR ONLINE"
          : " OFFLINE MODE";
      pill.style.borderColor = ready ? "#6d9d5f" : apiOnline ? "#526b4c" : "#786b43";
    }
    const coordinatorStatus = $("coordinator-status");
    if (coordinatorStatus) {
      coordinatorStatus.textContent = apiOnline ? "Connected" : "Unavailable";
      coordinatorStatus.className = apiOnline ? "good" : "muted";
    }
    const memoryStatus = $("memory-status");
    if (memoryStatus) memoryStatus.textContent = apiOnline ? "Cloudflare D1" : "Browser storage";

    const statCards = document.querySelectorAll(".stat-card");
    if (statCards[3]) {
      const statusVal = statCards[3].querySelector(".status-text");
      const statusFoot = statCards[3].querySelector(".stat-foot");
      if (statusVal) {
        statusVal.textContent = apiOnline ? "Online" : "Offline";
        statusVal.style.color = apiOnline ? "var(--green)" : "#d6b879";
      }
      if (statusFoot) {
        statusFoot.textContent = apiOnline ? "Cloudflare D1 connected" : "Awaiting staging coordinator";
      }
    }

    const notice = document.querySelector("#view-overview .notice p");
    if (notice) {
      if (!apiOnline) {
        notice.textContent =
          "Offline fallback mode: the hosted coordinator API is unavailable, so this browser is using local storage and cannot run Workers AI.";
      } else if (providerStatus.model_ready) {
        notice.textContent =
          "Private staging ready: click Run to send to Cloudflare Workers AI Free tier (" +
          providerStatus.configured_model +
          "). No paid APIs, shell commands, or autonomous external actions are enabled.";
      } else {
        notice.textContent =
          "Hosted coordinator connected with Cloudflare D1. " +
          (providerStatus.error || "Check Cloudflare Workers AI configuration in Connections.");
      }
    }
    updateProviderUI();
  }

  async function refreshProviderStatus() {
    try {
      const data = await api("/provider/status");
      providerSettings = data.settings || providerSettings;
      providerStatus = data.status || providerStatus;
      apiOnline = true;
    } catch (error) {
      if (!error.status) apiOnline = false;
      providerStatus = {
        ...providerStatus,
        reachable: false,
        model_ready: false,
        error: error.message,
      };
    }
    updateConnectionUI();
    render();
  }

  async function syncFromApi() {
    try {
      const health = await api("/health");
      if (!health || !health.ok) throw new Error("Health check failed.");
      apiOnline = true;
      if (health.provider) providerStatus = health.provider;

      const [tasks, activity, settings, widgetRows] = await Promise.all([
        api("/tasks"),
        api("/activity"),
        api("/provider/settings").catch(() => providerSettings),
        api("/artifacts?kind=widget_html").catch(() => []),
      ]);
      widgets = Array.isArray(widgetRows) ? widgetRows : [];
      if (!selectedWidgetId && widgets.length > 0) selectedWidgetId = widgets[0].id;
      if (selectedWidgetId && !widgets.some((w) => w.id === selectedWidgetId)) {
        selectedWidgetId = widgets.length > 0 ? widgets[0].id : null;
        previewRunning = false;
      }
      providerSettings = settings || providerSettings;

      if (tasks.length === 0 && state.tasks.length > 0) {
        for (const oldTask of [...state.tasks].reverse()) {
          const created = await api("/tasks", {
            method: "POST",
            body: JSON.stringify({ title: oldTask.title, role: oldTask.role || "coordinator" }),
          });
          if (oldTask.done) {
            await api("/tasks/" + encodeURIComponent(created.id), {
              method: "PATCH",
              body: JSON.stringify({ done: true }),
            });
          }
        }
      }
      state.tasks = await api("/tasks");
      state.activity = await api("/activity");
      persistLocal();

      // Sync role selectors to the saved default role once on load.
      if (providerSettings.default_role) {
        if ($("task-role")) $("task-role").value = providerSettings.default_role;
        if ($("task-role-secondary")) $("task-role-secondary").value = providerSettings.default_role;
      }
    } catch (error) {
      apiOnline = false;
      console.info("Coordinator API unavailable; using browser storage.", error.message);
    }
    updateConnectionUI();
    render();
  }

  function addTaskLocal(value, role) {
    const title = value.trim();
    if (!title) return;
    state.tasks.unshift({
      id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()),
      title,
      role: role || "coordinator",
      done: false,
      created: new Date().toISOString(),
      status: "local-only",
      run_count: 0,
    });
    localActivity("Task added: " + title);
    render();
  }

  async function addTask(value, role) {
    const title = value.trim();
    if (!title) return;
    if (apiOnline) {
      try {
        await api("/tasks", { method: "POST", body: JSON.stringify({ title, role }) });
        state.tasks = await api("/tasks");
        state.activity = await api("/activity");
        persistLocal();
        render();
        return;
      } catch (error) {
        if (!error.status) {
          apiOnline = false;
          updateConnectionUI();
        }
      }
    }
    addTaskLocal(title, role);
  }

  async function setTaskDone(task, done) {
    if (apiOnline && task.status !== "local-only") {
      try {
        await api("/tasks/" + encodeURIComponent(task.id), {
          method: "PATCH",
          body: JSON.stringify({ done }),
        });
        state.tasks = await api("/tasks");
        state.activity = await api("/activity");
        persistLocal();
        render();
        return;
      } catch (error) {
        if (!error.status) {
          apiOnline = false;
          updateConnectionUI();
        }
      }
    }
    task.done = done;
    localActivity((done ? "Completed: " : "Reopened: ") + task.title);
    render();
  }

  async function runTask(task) {
    if (!apiOnline || task.status === "local-only") return;
    if (runningTaskIds.has(task.id)) return;
    runningTaskIds.add(task.id);
    expandedTaskIds.add(task.id);
    render();
    try {
      await api("/tasks/" + encodeURIComponent(task.id) + "/run", {
        method: "POST",
        body: JSON.stringify({ role: task.role || providerSettings.default_role || "coordinator", use_memory: true }),
      });
    } catch (error) {
      if (!error.status) {
        apiOnline = false;
        updateConnectionUI();
      }
    } finally {
      runningTaskIds.delete(task.id);
      if (apiOnline) {
        try {
          const [tasks, activity, widgetRows] = await Promise.all([
            api("/tasks"),
            api("/activity"),
            api("/artifacts?kind=widget_html").catch(() => widgets),
          ]);
          state.tasks = tasks;
          state.activity = activity;
          if (Array.isArray(widgetRows)) widgets = widgetRows;
          persistLocal();
        } catch {}
      }
      render();
    }
  }

  async function deleteTask(task) {
    if (apiOnline && task.status !== "local-only") {
      try {
        await api("/tasks/" + encodeURIComponent(task.id), { method: "DELETE" });
        expandedTaskIds.delete(task.id);
        state.tasks = await api("/tasks");
        state.activity = await api("/activity");
        persistLocal();
        render();
        return;
      } catch (error) {
        if (!error.status) {
          apiOnline = false;
          updateConnectionUI();
        }
      }
    }
    state.tasks = state.tasks.filter((t) => t.id !== task.id);
    localActivity("Deleted task: " + task.title);
    render();
  }

  function statusLabel(task, isRunning) {
    if (isRunning) return { text: "running", cls: "running" };
    switch (task.status) {
      case "completed":
        return { text: "completed", cls: "completed" };
      case "failed":
        return { text: "failed", cls: "failed" };
      case "local-only":
        return { text: "local only", cls: "local-only" };
      default:
        return { text: "awaiting run", cls: "" };
    }
  }

  function renderTask(task) {
    const isRunning = runningTaskIds.has(task.id);
    const hasDetails = !!(task.output || task.error);
    const isExpanded = expandedTaskIds.has(task.id);

    const item = document.createElement("div");
    item.className = "task-item";

    const row = document.createElement("div");
    row.className = "task-row";

    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "task-check";
    check.checked = !!task.done;
    check.setAttribute("aria-label", "Mark task complete");
    check.addEventListener("change", () => setTaskDone(task, check.checked));

    const title = document.createElement("span");
    title.className = "task-title" + (task.done ? " done" : "");
    title.textContent = task.title;

    const runBtn = document.createElement("button");
    runBtn.type = "button";
    runBtn.className = "run-btn";
    runBtn.disabled = isRunning || !apiOnline || task.status === "local-only";
    runBtn.textContent = isRunning ? "Running…" : task.run_count > 0 ? "Re-run" : "Run";
    runBtn.title = !apiOnline
      ? "Coordinator API offline"
      : task.status === "local-only"
        ? "Reconnect coordinator to run this task"
        : "Run this task manually with Cloudflare Workers AI Free tier";
    runBtn.addEventListener("click", () => runTask(task));

    const remove = document.createElement("button");
    remove.className = "delete-task";
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", "Delete task");
    remove.addEventListener("click", () => deleteTask(task));

    row.append(check, title, runBtn, remove);
    item.append(row);

    const meta = document.createElement("div");
    meta.className = "task-meta";

    const st = statusLabel(task, isRunning);
    const badge = document.createElement("span");
    badge.className = "status-badge" + (st.cls ? " " + st.cls : "");
    badge.textContent = st.text;
    meta.append(badge);

    const rolePill = document.createElement("span");
    rolePill.className = "role-pill";
    rolePill.textContent = ROLE_LABELS[task.role] || "Coordinator";
    meta.append(rolePill);

    if (task.model) {
      const modelEl = document.createElement("span");
      modelEl.className = "task-date";
      modelEl.textContent = task.model;
      meta.append(modelEl);
    }

    const date = document.createElement("time");
    date.className = "task-date";
    date.textContent = new Date(task.created || task.created_at).toLocaleDateString();
    meta.append(date);

    if (hasDetails) {
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "toggle-output-btn";
      toggle.textContent = isExpanded ? "Hide result ▲" : task.error && !task.output ? "View error ▼" : "View result ▼";
      toggle.addEventListener("click", () => {
        if (expandedTaskIds.has(task.id)) expandedTaskIds.delete(task.id);
        else expandedTaskIds.add(task.id);
        render();
      });
      meta.append(toggle);
    }

    const linkedWidget = widgets.find((w) => w.task_id === task.id);
    if (linkedWidget) {
      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "widget-jump-btn";
      jumpBtn.textContent = "Preview widget ↗";
      jumpBtn.addEventListener("click", () => {
        selectedWidgetId = linkedWidget.id;
        showView("widgets");
        renderWidgets();
      });
      meta.append(jumpBtn);
    }

    item.append(meta);

    if (hasDetails && isExpanded) {
      const drawer = document.createElement("div");
      drawer.className = "task-drawer";
      if (task.error) {
        const err = document.createElement("p");
        err.className = "task-error";
        err.textContent = task.error;
        drawer.append(err);
      }
      if (task.output) {
        const out = document.createElement("pre");
        out.className = "task-output";
        out.textContent = task.output;
        drawer.append(out);
      }
      const foot = document.createElement("div");
      foot.className = "task-drawer-foot";
      const runs = document.createElement("span");
      runs.textContent = "Runs: " + (task.run_count || 0);
      const when = document.createElement("span");
      when.textContent = task.last_run_at
        ? "Last run: " + new Date(task.last_run_at).toLocaleString()
        : "";
      foot.append(runs, when);
      drawer.append(foot);
      item.append(drawer);
    }

    return item;
  }

  function renderList(target, tasks, emptyText) {
    target.replaceChildren();
    if (!tasks.length) {
      target.classList.add("empty-state");
      target.textContent = emptyText;
      return;
    }
    target.classList.remove("empty-state");
    tasks.forEach((task) => target.appendChild(renderTask(task)));
  }

  function render() {
    const open = state.tasks.filter((t) => !t.done).length;
    $("open-stat").textContent = open;
    $("task-count").textContent = open;
    $("task-total").textContent = state.tasks.length + (state.tasks.length === 1 ? " task" : " tasks");
    renderList($("recent-tasks"), state.tasks.slice(0, 5), "No tasks yet. Add one above to get started.");
    renderList($("all-tasks"), state.tasks, "No tasks yet.");
    renderWidgets();

    const activity = $("activity-list");
    activity.replaceChildren();
    if (!state.activity.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.textContent = "No activity recorded yet.";
      activity.appendChild(empty);
    } else {
      state.activity.forEach((entry) => {
        const row = document.createElement("div");
        row.className = "activity-item";
        const msg = document.createElement("span");
        msg.textContent = entry.message;
        const time = document.createElement("time");
        time.textContent = new Date(entry.at).toLocaleString();
        row.append(msg, time);
        activity.appendChild(row);
      });
    }
  }

  function showView(name) {
    document.querySelectorAll(".view").forEach((view) => view.classList.toggle("active", view.id === "view-" + name));
    document.querySelectorAll(".nav-item").forEach((button) => button.classList.toggle("active", button.dataset.view === name));
    const labels = {
      overview: "Overview",
      tasks: "Tasks",
      widgets: "Widgets",
      agents: "Agent roles",
      activity: "Activity",
      connections: "Connections",
      architecture: "Architecture",
    };
    $("page-title").textContent = labels[name] || "Overview";
    if (name === "connections" && apiOnline) refreshProviderStatus();
    if (name === "widgets" && apiOnline) loadWidgets();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  document.querySelectorAll("[data-view]").forEach((button) =>
    button.addEventListener("click", () => showView(button.dataset.view))
  );

  function updateCharCount(inputEl, counterEl) {
    if (!inputEl || !counterEl) return;
    const len = inputEl.value.length;
    counterEl.textContent = len.toLocaleString() + " / 8,000";
    counterEl.classList.toggle("near-limit", len >= 7200);
  }

  [
    ["task-form", "task-input", "task-role", "task-char-count"],
    ["task-form-secondary", "task-input-secondary", "task-role-secondary", "task-char-count-secondary"],
  ].forEach(([formId, inputId, roleId, countId]) => {
    const inputEl = $(inputId);
    const countEl = $(countId);
    if (inputEl && countEl) {
      updateCharCount(inputEl, countEl);
      inputEl.addEventListener("input", () => updateCharCount(inputEl, countEl));
    }
    $(formId).addEventListener("submit", async (event) => {
      event.preventDefault();
      const value = inputEl.value;
      const role = $(roleId) ? $(roleId).value : "coordinator";
      inputEl.value = "";
      updateCharCount(inputEl, countEl);
      await addTask(value, role);
    });
  });

  const calcForm = $("calc-form");
  if (calcForm) {
    calcForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const inputEl = $("calc-input");
      const outEl = $("calc-result");
      const expr = (inputEl.value || "").trim();
      if (!expr) return;
      outEl.className = "calc-result";
      if (!apiOnline) {
        outEl.className = "calc-result error";
        outEl.textContent = "Sign in to the hosted coordinator to use the calculator endpoint.";
        return;
      }
      outEl.textContent = "Calculating…";
      try {
        const res = await api("/calc", {
          method: "POST",
          body: JSON.stringify({ expression: expr }),
        });
        outEl.textContent = res.expression + " = " + res.result;
      } catch (error) {
        outEl.className = "calc-result error";
        outEl.textContent = error.message;
      }
    });
  }


  function clearPreviewStage(messageTitle, messageBody) {
    previewRunning = false;
    const stage = $("preview-stage");
    if (!stage) return;
    stage.replaceChildren();
    const ph = document.createElement("div");
    ph.className = "preview-placeholder";
    ph.id = "preview-placeholder";
    const icon = document.createElement("div");
    icon.className = "preview-placeholder-icon";
    icon.textContent = "◩";
    const p = document.createElement("p");
    p.textContent = messageTitle || "No widget is running.";
    const small = document.createElement("small");
    small.textContent = messageBody || "Pick a widget from the library and click Preview to load it in an isolated opaque-origin sandbox.";
    ph.append(icon, p, small);
    stage.append(ph);
    const stopBtn = $("preview-stop-btn");
    if (stopBtn) stopBtn.disabled = true;
  }

  function stopWidgetPreview() {
    clearPreviewStage(
      "Preview stopped.",
      "The sandboxed iframe has been removed from the page. Click Preview to run again."
    );
  }

  function renderSelectedWidgetHeader() {
    const widget = widgets.find((w) => w.id === selectedWidgetId) || null;
    const titleEl = $("preview-title");
    const runBtn = $("preview-run-btn");
    const stopBtn = $("preview-stop-btn");
    const srcBtn = $("preview-source-btn");
    const warnBox = $("preview-warnings");
    const srcWrap = $("preview-source");
    const srcCode = $("preview-source-code");

    if (!titleEl) return;

    if (!widget) {
      titleEl.textContent = "Select a widget to preview";
      if (runBtn) runBtn.disabled = true;
      if (stopBtn) stopBtn.disabled = true;
      if (srcBtn) srcBtn.disabled = true;
      if (warnBox) warnBox.hidden = true;
      if (srcWrap) srcWrap.hidden = true;
      if (!previewRunning) clearPreviewStage();
      return;
    }

    titleEl.textContent = widget.title;
    if (runBtn) runBtn.disabled = !apiOnline;
    if (stopBtn) stopBtn.disabled = !previewRunning;
    if (srcBtn) {
      srcBtn.disabled = false;
      srcBtn.textContent = sourceVisible ? "Hide source" : "View source";
    }

    const warnings = (widget.validation && Array.isArray(widget.validation.warnings))
      ? widget.validation.warnings
      : [];
    if (warnBox) {
      if (warnings.length > 0) {
        warnBox.replaceChildren();
        const heading = document.createElement("strong");
        heading.textContent = "Static validation warnings (" + warnings.length + "):";
        const ul = document.createElement("ul");
        warnings.forEach((w) => {
          const li = document.createElement("li");
          li.textContent = w.message || String(w);
          ul.append(li);
        });
        warnBox.append(heading, ul);
        warnBox.hidden = false;
      } else {
        warnBox.hidden = true;
      }
    }

    if (srcWrap && srcCode) {
      srcWrap.hidden = !sourceVisible;
      srcCode.textContent = widget.content || "";
    }
  }

  function renderWidgets() {
    const countBadge = $("widget-count");
    const totalEl = $("widget-total");
    const listEl = $("widget-list");
    if (countBadge) countBadge.textContent = widgets.length;
    if (totalEl) totalEl.textContent = widgets.length + (widgets.length === 1 ? " widget" : " widgets");
    if (!listEl) return;

    listEl.replaceChildren();
    if (!widgets.length) {
      listEl.classList.add("empty-state");
      listEl.textContent = apiOnline
        ? "No saved widgets yet. Paste HTML below or run a Widget builder task."
        : "Sign in to the hosted coordinator to load and preview sandboxed widgets.";
      renderSelectedWidgetHeader();
      return;
    }

    listEl.classList.remove("empty-state");
    widgets.forEach((widget) => {
      const card = document.createElement("div");
      card.className = "widget-card" + (widget.id === selectedWidgetId ? " selected" : "");
      card.setAttribute("role", "button");
      card.setAttribute("tabindex", "0");

      const head = document.createElement("div");
      head.className = "widget-card-head";
      const title = document.createElement("div");
      title.className = "widget-card-title";
      title.textContent = widget.title;
      head.append(title);

      const meta = document.createElement("div");
      meta.className = "widget-card-meta";
      const srcPill = document.createElement("span");
      srcPill.className = "role-pill";
      srcPill.textContent = widget.source === "starter" ? "starter" : widget.source === "manual" ? "manual" : "ai task";
      meta.append(srcPill);

      const byteSize = widget.validation && widget.validation.byte_size;
      if (typeof byteSize === "number") {
        const sizeEl = document.createElement("span");
        sizeEl.textContent = (byteSize / 1024).toFixed(1) + " KB";
        meta.append(sizeEl);
      }

      const warnCount = widget.validation && widget.validation.warning_count;
      if (warnCount > 0) {
        const warnPill = document.createElement("span");
        warnPill.className = "warn-pill";
        warnPill.textContent = warnCount + (warnCount === 1 ? " warning" : " warnings");
        meta.append(warnPill);
      }

      const actions = document.createElement("div");
      actions.className = "widget-card-actions";
      const pBtn = document.createElement("button");
      pBtn.type = "button";
      pBtn.className = "run-btn";
      pBtn.textContent = "Preview";
      pBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectedWidgetId = widget.id;
        renderWidgets();
        runWidgetPreview(widget.id);
      });
      actions.append(pBtn);

      if (widget.source !== "starter") {
        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "widget-delete-btn";
        delBtn.textContent = "×";
        delBtn.setAttribute("aria-label", "Delete widget");
        delBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          deleteWidget(widget);
        });
        actions.append(delBtn);
      }

      card.addEventListener("click", () => {
        if (selectedWidgetId !== widget.id) {
          selectedWidgetId = widget.id;
          stopWidgetPreview();
          renderWidgets();
        }
      });
      card.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          card.click();
        }
      });

      card.append(head, meta, actions);
      listEl.append(card);
    });

    renderSelectedWidgetHeader();
  }

  async function loadWidgets() {
    if (!apiOnline) {
      renderWidgets();
      return;
    }
    try {
      const rows = await api("/artifacts?kind=widget_html");
      widgets = Array.isArray(rows) ? rows : [];
      if (!selectedWidgetId && widgets.length > 0) selectedWidgetId = widgets[0].id;
      if (selectedWidgetId && !widgets.some((w) => w.id === selectedWidgetId)) {
        selectedWidgetId = widgets.length > 0 ? widgets[0].id : null;
        stopWidgetPreview();
      }
    } catch (error) {
      console.warn("Could not load widgets:", error.message);
    }
    renderWidgets();
  }

  async function runWidgetPreview(widgetId) {
    if (!apiOnline || !widgetId) return;
    try {
      const data = await api("/artifacts/" + encodeURIComponent(widgetId) + "/preview", {
        method: "POST",
      });
      const stage = $("preview-stage");
      if (!stage) return;
      stage.replaceChildren();
      const iframe = document.createElement("iframe");
      iframe.className = "preview-iframe";
      iframe.setAttribute("title", data.title || "Sandboxed widget preview");
      iframe.setAttribute("sandbox", "allow-scripts");
      iframe.setAttribute("referrerpolicy", "no-referrer");
      iframe.src = "/sandbox/widget/" + encodeURIComponent(widgetId) + "?v=" + Date.now();
      stage.append(iframe);
      previewRunning = true;
      renderSelectedWidgetHeader();
    } catch (error) {
      clearPreviewStage("Could not preview widget.", error.message);
    }
  }

  async function deleteWidget(widget) {
    if (!apiOnline || !widget) return;
    try {
      await api("/artifacts/" + encodeURIComponent(widget.id), { method: "DELETE" });
      if (selectedWidgetId === widget.id) {
        selectedWidgetId = null;
        stopWidgetPreview();
      }
      await loadWidgets();
    } catch (error) {
      console.warn("Delete widget failed:", error.message);
    }
  }

  const refreshWidgetsBtn = $("refresh-widgets-btn");
  if (refreshWidgetsBtn) refreshWidgetsBtn.addEventListener("click", () => loadWidgets());

  const previewRunBtn = $("preview-run-btn");
  if (previewRunBtn) previewRunBtn.addEventListener("click", () => runWidgetPreview(selectedWidgetId));

  const previewStopBtn = $("preview-stop-btn");
  if (previewStopBtn) previewStopBtn.addEventListener("click", () => stopWidgetPreview());

  const previewSourceBtn = $("preview-source-btn");
  if (previewSourceBtn) {
    previewSourceBtn.addEventListener("click", () => {
      sourceVisible = !sourceVisible;
      renderSelectedWidgetHeader();
    });
  }

  const manualWidgetForm = $("manual-widget-form");
  if (manualWidgetForm) {
    manualWidgetForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const titleInput = $("manual-widget-title");
      const htmlInput = $("manual-widget-html");
      const msgEl = $("manual-widget-msg");
      if (!apiOnline) {
        if (msgEl) msgEl.textContent = "Sign in to the hosted coordinator first.";
        return;
      }
      if (msgEl) msgEl.textContent = "Validating…";
      try {
        const created = await api("/widgets", {
          method: "POST",
          body: JSON.stringify({ title: titleInput.value, html: htmlInput.value }),
        });
        titleInput.value = "";
        htmlInput.value = "";
        selectedWidgetId = created.id;
        stopWidgetPreview();
        await loadWidgets();
        const warnCount = created.validation && created.validation.warning_count;
        if (msgEl) {
          msgEl.textContent = warnCount > 0
            ? "Saved with " + warnCount + " warning(s). Click Preview to run."
            : "Saved cleanly. Click Preview to run.";
        }
      } catch (error) {
        if (msgEl) msgEl.textContent = error.message;
      }
    });
  }

  $("clear-activity").addEventListener("click", async () => {
    if (apiOnline) {
      try {
        await api("/activity", { method: "DELETE" });
        state.activity = [];
        persistLocal();
        render();
        return;
      } catch (error) {
        if (!error.status) {
          apiOnline = false;
          updateConnectionUI();
        }
      }
    }
    state.activity = [];
    persistLocal();
    render();
  });

  const settingsForm = $("ollama-settings-form");
  if (settingsForm) {
    settingsForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const msg = $("ollama-message");
      if (!apiOnline) {
        if (msg) {
          msg.textContent = "Cannot save settings while the hosted coordinator API is offline.";
          msg.className = "provider-message err";
        }
        return;
      }
      const payload = {
        ollama_base_url: $("ollama-url-input").value.trim(),
        ollama_model: $("ollama-model-input").value.trim(),
        default_role: $("default-role-select").value,
      };
      try {
        const data = await api("/provider/settings", {
          method: "PUT",
          body: JSON.stringify(payload),
        });
        providerSettings = data.settings;
        providerStatus = data.status;
        if ($("task-role")) $("task-role").value = providerSettings.default_role;
        if ($("task-role-secondary")) $("task-role-secondary").value = providerSettings.default_role;
        state.activity = await api("/activity");
        persistLocal();
        updateConnectionUI();
        render();
      } catch (error) {
        if (msg) {
          msg.textContent = error.message;
          msg.className = "provider-message err";
        }
      }
    });
  }

  const refreshBtn = $("ollama-refresh-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => refreshProviderStatus());
  }

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
  }

  render();
  syncFromApi();
})();

(function stagingQuotaHook() {
  const pill = document.getElementById("staging-quota-pill");
  if (!pill) return;
  async function refreshQuota() {
    try {
      const r = await fetch("/api/health", { credentials: "same-origin" });
      if (r.status === 401) { window.location.assign("/login"); return; }
      if (!r.ok) return;
      const d = await r.json();
      if (d && d.quota) {
        pill.textContent = "Quota: " + d.quota.runs_used + "/" + d.quota.runs_limit + " runs · " + d.quota.tokens_used + "/" + d.quota.tokens_limit + " tok";
      }
    } catch {}
  }
  refreshQuota();
  setInterval(refreshQuota, 15000);
})();
