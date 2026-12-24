(() => {
  const STORAGE_KEY = "personal-ai-hub-v1";
  const state = loadState();
  const $ = (id) => document.getElementById(id);

  function loadState() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
      return { tasks: Array.isArray(saved.tasks) ? saved.tasks : [], activity: Array.isArray(saved.activity) ? saved.activity : [] };
    } catch {
      return { tasks: [], activity: [] };
    }
  }
  function persist() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); }
    catch { addActivity("Storage unavailable. Changes may not persist."); }
    render();
  }
  function addActivity(message) {
    state.activity.unshift({ message, at: new Date().toISOString() });
    state.activity = state.activity.slice(0, 100);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)); } catch {}
  }
  function addTask(value) {
    const title = value.trim();
    if (!title) return;
    state.tasks.unshift({ id: crypto.randomUUID ? crypto.randomUUID() : String(Date.now()), title, done: false, created: new Date().toISOString() });
    addActivity("Task added: " + title);
    persist();
  }
  function renderTask(task) {
    const item = document.createElement("div");
    item.className = "task-item";
    const check = document.createElement("input");
    check.type = "checkbox"; check.className = "task-check"; check.checked = task.done;
    check.setAttribute("aria-label", "Mark task complete");
    check.addEventListener("change", () => {
      task.done = check.checked;
      addActivity((task.done ? "Completed: " : "Reopened: ") + task.title);
      persist();
    });
    const title = document.createElement("span");
    title.className = "task-title" + (task.done ? " done" : "");
    title.textContent = task.title;
    const date = document.createElement("time");
    date.className = "task-date";
    date.textContent = new Date(task.created).toLocaleDateString();
    const remove = document.createElement("button");
    remove.className = "delete-task"; remove.type = "button"; remove.textContent = "×";
    remove.setAttribute("aria-label", "Delete task");
    remove.addEventListener("click", () => {
      state.tasks = state.tasks.filter(t => t.id !== task.id);
      addActivity("Deleted task: " + task.title);
      persist();
    });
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
    $(formId).addEventListener("submit", event => {
      event.preventDefault();
      addTask($(inputId).value);
      $(inputId).value = "";
    });
  });
  $("clear-activity").addEventListener("click", () => {
    state.activity = [];
    persist();
  });
  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
  }
  render();
})();
