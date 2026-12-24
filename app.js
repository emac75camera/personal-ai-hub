(() => {
  const STORAGE_KEY = "personal-ai-hub-v1";
  const state = loadState();
  const $ = (id) => document.getElementById(id);
  let apiOnline = false;
  let loading = false;

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return { tasks: Array.isArray(saved.tasks) ? saved.tasks : [], activity: Array.isArray(saved.activity) ? saved.activity : [] };
    } catch {
      return { tasks: [], activity: [] };
    }
  }
  function persistLocal() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
  }
  function localActivity(message) {
    state.activity.unshift({ message, at: new Date().toISOString() });
    state.activity = state.activity.slice(0, 100);
    persistLocal();
  }
  async function api(path, options = {}) {
    const response = await fetch("/api" + path, {
      ...options,
      headers: { "Content-Type": "application/json", ...(options.headers || {}) }
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      throw new Error(detail.detail || "Coordinator request failed (" + response.status + ").");
    }
    if (response.status === 204) return null;
    return response.json();
  }
  function updateConnectionUI() {
    const indicator = document.querySelector(".local-indicator");
    if (indicator) {
      indicator.querySelector("b").textContent = apiOnline ? "Local coordinator" : "Browser fallback";
      indicator.querySelector("small").textContent = apiOnline ? "SQLite connected" : "API unavailable · local storage";
    }
    const pill = document.querySelector(".prototype-pill");
    if (pill) {
      pill.lastChild.textContent = apiOnline ? " COORDINATOR ONLINE" : " LOCAL MODE";
      pill.style.borderColor = apiOnline ? "#526b4c" : "#786b43";
    }
    const coordinatorStatus = $("coordinator-status");
    if (coordinatorStatus) {
      coordinatorStatus.textContent = apiOnline ? "Connected" : "Unavailable";
      coordinatorStatus.className = apiOnline ? "good" : "muted";
    }
    const memoryStatus = $("memory-status");
    if (memoryStatus) memoryStatus.textContent = apiOnline ? "Local SQLite" : "Browser storage";
    const coordinatorStat = document.querySelector(".status-text");
    if (coordinatorStat) {
      coordinatorStat.textContent = apiOnline ? "Online" : "Offline";
      coordinatorStat.style.color = apiOnline ? "var(--green)" : "#d6b879";
    }
    const notice = document.querySelector("#view-overview .notice p");
    if (notice) notice.innerHTML = apiOnline
      ? "<b>Coordinator connected.</b> Tasks and activity are now stored in the local SQLite database. Task execution by AI providers is not enabled yet."
      : "<b>Local fallback mode.</b> The coordinator API is unavailable, so this browser is using local storage. No AI provider is connected.";
  }
  async function syncFromApi() {
    try {
      const health = await api("/health");
      if (!health.ok) throw new Error("Health check failed.");
      apiOnline = true;
      const [tasks, activity] = await Promise.all([api("/tasks"), api("/activity")]);
      if (tasks.length === 0 && state.tasks.length > 0) {
        // One-time migration of existing browser tasks into the local database.
        for (const oldTask of [...state.tasks].reverse()) {
          const created = await api("/tasks", { method: "POST", body: JSON.stringify({ title: oldTask.title }) });
          if (oldTask.done) await api("/tasks/" + encodeURIComponent(created.id), {
            method: "PATCH", body: JSON.stringify({ done: true })
          });
        }
      }
      state.tasks = await api("/tasks");
      state.activity = await api("/activity");
      persistLocal();
    } catch (error) {
      apiOnline = false;
      console.info("Coordinator API unavailable; using browser storage.", error.message);
    }
    updateConnectionUI();
    render();
  }
  function addTaskLocal(value) {
    const title = value.trim();
    if (!title) return;
    state.tasks.unshift({ id: (crypto.randomUUID ? crypto.randomUUID() : String(Date.now())), title, done: false, created: new Date().toISOString(), status: "local-only" });
    localActivity("Task added: " + title);
    render();
  }
  async function addTask(value) {
    const title = value.trim();
    if (!title) return;
    if (apiOnline) {
      try {
        await api("/tasks", { method: "POST", body: JSON.stringify({ title }) });
        state.tasks = await api("/tasks");
        state.activity = await api("/activity");
        persistLocal();
        render();
        return;
      } catch (error) {
        apiOnline = false;
        updateConnectionUI();
      }
    }
    addTaskLocal(title);
  }
  async function setTaskDone(task, done) {
    if (apiOnline && task.status !== "local-only") {
      try {
        await api("/tasks/" + encodeURIComponent(task.id), {
          method: "PATCH", body: JSON.stringify({ done })
        });
        state.tasks = await api("/tasks");
        state.activity = await api("/activity");
        persistLocal();
        render();
        return;
      } catch (error) {
        apiOnline = false;
        updateConnectionUI();
      }
    }
    task.done = done;
    localActivity((done ? "Completed: " : "Reopened: ") + task.title);
    render();
  }
  async function deleteTask(task) {
    if (apiOnline && task.status !== "local-only") {
      try {
        await api("/tasks/" + encodeURIComponent(task.id), { method: "DELETE" });
        state.tasks = await api("/tasks");
        state.activity = await api("/activity");
        persistLocal();
        render();
        return;
      } catch (error) {
        apiOnline = false;
        updateConnectionUI();
      }
    }
    state.tasks = state.tasks.filter(t => t.id !== task.id);
    localActivity("Deleted task: " + task.title);
    render();
  }
  function renderTask(task) {
    const item = document.createElement("div");
    item.className = "task-item";
    const check = document.createElement("input");
    check.type = "checkbox"; check.className = "task-check"; check.checked = !!task.done;
    check.setAttribute("aria-label", "Mark task complete");
    check.addEventListener("change", () => setTaskDone(task, check.checked));
    const title = document.createElement("span");
    title.className = "task-title" + (task.done ? " done" : "");
    title.textContent = task.title;
    const date = document.createElement("time");
    date.className = "task-date";
    date.textContent = new Date(task.created || task.created_at).toLocaleDateString();
    const remove = document.createElement("button");
    remove.className = "delete-task"; remove.type = "button"; remove.textContent = "×";
    remove.setAttribute("aria-label", "Delete task");
    remove.addEventListener("click", () => deleteTask(task));
    item.append(check, title, date, remove);
    return item;
  }
  function renderList(target, tasks, emptyText) {
    target.replaceChildren();
    if (!tasks.length) { target.classList.add("empty-state"); target.textContent = emptyText; return; }
    target.classList.remove("empty-state");
    tasks.forEach(task => target.appendChild(renderTask(task)));
  }
  function render() {
    const open = state.tasks.filter(t => !t.done).length;
    $("open-stat").textContent = open;
    $("task-count").textContent = open;
    $("task-total").textContent = state.tasks.length + (state.tasks.length === 1 ? " task" : " tasks");
    renderList($("recent-tasks"), state.tasks.slice(0, 5), "No tasks yet. Add one above to get started.");
    renderList($("all-tasks"), state.tasks, "No tasks yet.");
    const activity = $("activity-list");
    activity.replaceChildren();
    if (!state.activity.length) {
      const empty = document.createElement("div"); empty.className = "empty-state"; empty.textContent = "No activity recorded yet."; activity.appendChild(empty);
    } else state.activity.forEach(entry => {
      const row = document.createElement("div"); row.className = "activity-item";
      const msg = document.createElement("span"); msg.textContent = entry.message;
      const time = document.createElement("time"); time.textContent = new Date(entry.at).toLocaleString();
      row.append(msg, time); activity.appendChild(row);
    });
  }
  function showView(name) {
    document.querySelectorAll(".view").forEach(view => view.classList.toggle("active", view.id === "view-" + name));
    document.querySelectorAll(".nav-item").forEach(button => button.classList.toggle("active", button.dataset.view === name));
    const labels = { overview: "Overview", tasks: "Tasks", agents: "Agent roles", activity: "Activity", connections: "Connections", architecture: "Architecture" };
    $("page-title").textContent = labels[name] || "Overview";
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  document.querySelectorAll("[data-view]").forEach(button => button.addEventListener("click", () => showView(button.dataset.view)));
  [["task-form", "task-input"], ["task-form-secondary", "task-input-secondary"]].forEach(([formId, inputId]) => {
    $(formId).addEventListener("submit", async event => {
      event.preventDefault();
      const value = $(inputId).value;
      $(inputId).value = "";
      await addTask(value);
    });
  });
  $("clear-activity").addEventListener("click", async () => {
    if (apiOnline) {
      try {
        await api("/activity", { method: "DELETE" });
        state.activity = [];
        persistLocal();
        render();
        return;
      } catch (error) { apiOnline = false; updateConnectionUI(); }
    }
    state.activity = [];
    persistLocal();
    render();
  });
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
  }
  render();
  syncFromApi();
})();