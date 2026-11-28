import { taskListsDiffer } from "./task-fingerprint";
import type { Label, Project, TodoistMetadata, TodoistTask } from "./types";

export interface PollingPluginAdapter {
  settings: { apiKey: string };
  fetchFilteredTasksFromREST(apiKey: string, filter: string): Promise<{
    results?: TodoistTask[];
    source?: "remote" | "cache" | "empty";
    error?: unknown;
  }>;
  fetchMetadataFromSync(apiKey: string): Promise<TodoistMetadata>;
  getViewTasks(filter: string): TodoistTask[];
  upsertTasks(filter: string, tasks: TodoistTask[]): void;
  renderTodoistBoard(
    container: HTMLElement,
    source: string,
    ctx: Record<string, unknown>,
    apiKey: string,
    initialData?: { tasks: TodoistTask[]; projects: Project[]; labels: Label[] },
  ): void;
  refreshAllInlineBoards(): void;
  projectCache: Project[];
  labelCache: Label[];
  projectCacheTimestamp: number;
  labelCacheTimestamp: number;
}

const RESUME_MIN_GAP_MS = 3000;

export function startTaskPolling(plugin: PollingPluginAdapter, interval = 10000): () => void {
  let lastActivity = Date.now();
  let lastPollAt = 0;
  let inFlight = false;
  const cleanups: Array<() => void> = [];
  const updateActivity = () => {
    lastActivity = Date.now();
  };

  // Touch/pointer events cover mobile (no mousemove there). Capture phase makes
  // scrolling inside panes count too: element scroll events don't bubble.
  const activityEvents = ["pointerdown", "touchstart", "keydown", "wheel", "scroll", "mousemove"];
  for (const event of activityEvents) {
    window.addEventListener(event, updateActivity, { passive: true, capture: true });
    cleanups.push(() => window.removeEventListener(event, updateActivity, { capture: true }));
  }

  const poll = async () => {
    if (inFlight) return;
    if (!plugin.settings.apiKey) return;
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    if (activeDocument.visibilityState !== "visible") return;
    if (Date.now() - lastActivity >= interval * 2) return;

    inFlight = true;
    lastPollAt = Date.now();
    try {
      const filters = Array.from(
        new Set(
          Array.from(activeDocument.querySelectorAll(".todoist-board"))
            .map((el) => el.getAttribute("data-current-filter") || "today"),
        ),
      );
      let changedAny = false;

      for (const filter of filters) {
        const response = await plugin.fetchFilteredTasksFromREST(plugin.settings.apiKey, filter);
        if (response.source && response.source !== "remote") continue;
        const tasks = Array.isArray(response?.results) ? response.results : [];
        const existing = plugin.getViewTasks(filter);
        if (hasTaskChanges(existing, tasks)) {
          changedAny = true;
          plugin.upsertTasks(filter, tasks);
        }
      }

      if (!changedAny) return;

      const boards = Array.from(activeDocument.querySelectorAll<HTMLElement>(".todoist-board.plugin-view"));
      const metadataFresh = Array.isArray(plugin.projectCache)
        && plugin.projectCache.length > 0
        && Date.now() - plugin.projectCacheTimestamp < 5 * 60 * 1000;
      if (!metadataFresh) {
        const metadata = await plugin.fetchMetadataFromSync(plugin.settings.apiKey);
        if (Array.isArray(metadata.projects) && metadata.projects.length) plugin.projectCache = metadata.projects;
        plugin.labelCache = metadata.labels || plugin.labelCache;
        plugin.projectCacheTimestamp = Date.now();
        plugin.labelCacheTimestamp = Date.now();
      }

      for (const el of boards) {
        const filter = el.getAttribute("data-current-filter") || "today";
        plugin.renderTodoistBoard(el, `filter: ${filter}`, {}, plugin.settings.apiKey, {
          tasks: plugin.getViewTasks(filter),
          projects: plugin.projectCache,
          labels: plugin.labelCache,
        });
      }
      plugin.refreshAllInlineBoards();
    } catch {
      // Polling should never break the plugin UI.
    } finally {
      inFlight = false;
    }
  };

  // Coming back to the app (phone unlocked, window refocused) or reconnecting
  // is exactly when the board is most likely stale: refresh straight away.
  const resume = () => {
    lastActivity = Date.now();
    if (Date.now() - lastPollAt < RESUME_MIN_GAP_MS) return;
    void poll();
  };
  const onVisibility = () => {
    if (activeDocument.visibilityState === "visible") resume();
  };
  for (const event of ["online", "focus"]) {
    window.addEventListener(event, resume);
    cleanups.push(() => window.removeEventListener(event, resume));
  }
  const doc = activeDocument as Partial<Document>;
  if (typeof doc.addEventListener === "function") {
    doc.addEventListener("visibilitychange", onVisibility);
    cleanups.push(() => doc.removeEventListener?.("visibilitychange", onVisibility));
  }

  const timer = window.setInterval(() => {
    void poll();
  }, interval);

  return () => {
    window.clearInterval(timer);
    for (const cleanup of cleanups.splice(0)) cleanup();
  };
}

/** Any change to membership, order, or a displayed field (priority, section, description, deadline…). */
export function hasTaskChanges(previous: TodoistTask[], next: TodoistTask[]): boolean {
  return taskListsDiffer(previous, next);
}
