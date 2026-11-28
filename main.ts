// ======================= 🌟 Constants & Interfaces =======================
// --- Selected Filter Index State ---
let selectedFilterIndex: number = 0;

import {
  Component,
  Modal,
  Plugin,
  MarkdownPostProcessorContext,
  Notice,
} from "obsidian";


import { getLanguage, setIcon, Menu, MenuItem, Platform } from "obsidian";
import {
  TODOIST_BOARD_VIEW_TYPE as CORE_TODOIST_BOARD_VIEW_TYPE,
  TODOIST_COLORS,
} from "./src/constants";
import {
  COMMON_TIMEZONES,
  DEFAULT_SETTINGS as CORE_DEFAULT_SETTINGS,
  normalizeSettings,
} from "./src/settings";
import {
  TodoistBoardStorage,
} from "./src/storage";
import { StorageRepository } from "./src/storage-repository";
import { TaskStore } from "./src/task-store";
import { TodoistTokenStorage } from "./src/token-storage";
import { MAX_PAGE_SIZE, TodoistService, isTodoistRequestError, normalizeDue, type TodoistTaskFetchResult } from "./src/todoist-service";
import { TaskActions } from "./src/task-actions";
import { TaskModalFieldError, TaskSheetModal } from "./src/modals/task-sheet-modal";
import { getAddTaskDefaultsFromFilter } from "./src/add-task-defaults";
import { buildAddTaskDue, buildTaskDueUpdate, getTaskDateFields } from "./src/task-dates";
import { openFilterSettingsModal } from "./src/modals/filter-settings-modal";
import { buildRenderInput as buildRenderInputCore, normalizeSortMode, orderTasksForRender } from "./src/sort";
import { startTaskPolling } from "./src/polling";
import { TodoistBoardView } from "./src/view";
import { TodoistBoardSettingTab } from "./src/settings-tab";
import { markTaskHierarchyClasses, populateLabelPillText } from "./src/board-renderer";
import { GROUP_MODE_LABELS, GROUP_MODES, groupTasks, normalizeGroupMode, type GroupMode, type TaskGroup } from "./src/task-groups";
import { a11yButton, applyDimClass, clearEl } from "./src/dom";
import { resolveFilterFromSource, sourceOrDefault } from "./src/filters";
import { getZone } from "./src/time";
import { createTaskContent, getProjectHexColor } from "./src/task-rendering";
import { buildChildrenIndex, getTaskId, getTaskParentId, TaskHierarchy } from "./src/task-hierarchy";
import { isTaskDragStart, trackTaskDrag } from "./src/task-drag";
import { installTwoFingerContextMenu } from "./src/mobile-gestures";
import { isLinkableFile } from "./src/wikilink-suggestions";
import type {
	  GetSectionsResponse,
  Filter,
  SortMode,
	  Label,
	  Project,
	  Task,
	  TodoistBoardSettings as CoreTodoistBoardSettings,
} from "./src/types";

type TodoistBoardSettings = CoreTodoistBoardSettings;
type LogArg = unknown;

/** Languages Todoist can parse due strings in (its `due_lang` codes). */
const TODOIST_DUE_LANGS = new Set(["en", "da", "pl", "zh", "ko", "de", "pt", "ja", "it", "fr", "sv", "ru", "es", "nl", "fi", "nb", "tw"]);

/** Obsidian's UI language as a Todoist due_lang, when it is a supported non-English one. */
function obsidianDueLang(): string | null {
  let language = "";
  try {
    language = String(getLanguage() || "").toLowerCase();
  } catch {
    return null;
  }
  const [base, region] = language.split(/[-_]/);
  const code = base === "zh" && (region === "tw" || region === "hant") ? "tw"
    : base === "no" || base === "nn" ? "nb"
      : base;
  return code && code !== "en" && TODOIST_DUE_LANGS.has(code) ? code : null;
}

function isTodoistInputRejection(error: unknown): boolean {
  if (isTodoistRequestError(error)) return error.status === 400 || error.status === 422;
  return error instanceof Error && error.message.includes("Todoist sync item_update failed");
}
type RenderContext = MarkdownPostProcessorContext | Record<string, unknown>;
type RenderData = {
  tasks?: Task[];
  sections?: GetSectionsResponse[];
  projects?: Project[];
  labels?: Label[];
};
type MenuWithMouseEvent = Menu & { showAtMouseEvent?: (event: MouseEvent) => void };
type BusyHTMLElement = HTMLElement & { _busy?: boolean };
type RootWithContainer = { containerEl?: { hasClass?: (className: string) => boolean } };

const TODOIST_BOARD_VIEW_TYPE = CORE_TODOIST_BOARD_VIEW_TYPE;

const SORT_MODES: SortMode[] = ["Due Date", "Priority", "Alphabetical", "Manual"];
const SORT_MODE_LABELS: Record<SortMode, string> = {
  "Due Date": "Due date",
  Priority: "Priority",
  Alphabetical: "Alphabetical",
  Manual: "Manual",
};
const SORT_MODE_ICONS: Record<SortMode, string> = {
  "Due Date": "calendar",
  Priority: "arrow-up",
  Alphabetical: "list-ordered",
  Manual: "grip-vertical",
};

const GROUP_MODE_ICONS: Record<GroupMode, string> = {
  none: "list",
  date: "calendar-days",
  project: "folder",
  label: "tag",
  priority: "flag",
};

/** Todoist API priority (4 = P1) → checkbox colour. */
const PRIORITY_COLORS: Record<number, string> = {
  4: "#d1453b", // P1 - red
  3: "#eb8909", // P2 - orange
  2: "#246fe0", // P3 - blue
  1: "#808080", // P4 - grey
};

const DEFAULT_SETTINGS: TodoistBoardSettings = CORE_DEFAULT_SETTINGS;

export default class TodoistBoardPlugin extends Plugin {
  // Debug logger helpers (gated by settings.enableLogs)
  private log(...args: LogArg[]) {
    if (this.settings?.enableLogs) window.console?.log(...args);
  }
  private info(...args: LogArg[]) {
    if (this.settings?.enableLogs) window.console?.info(...args);
  }
  private warn(...args: LogArg[]) {
    if (this.settings?.enableLogs) window.console?.warn(...args);
  }
  private error(...args: LogArg[]) {
    if (this.settings?.enableLogs) window.console?.error(...args);
  }

  // Closes any Todoist Board modal (edit/add)
  private closeAnyModal() {
    const modal = activeDocument.querySelector('.todoist-modal');
    if (modal && modal.parentElement) modal.parentElement.removeChild(modal);
    this.closeModal();
  }

  // Back-compat
  private dbg(...args: LogArg[]) { this.log(...args); }

  // Centralized helper for sorting and metadata selection used by all views
  private buildRenderInput(base: Task[], container: HTMLElement, filterKey: string) {
    // Always the mode saved for this filter: the board container is reused when
    // switching tabs, so a cached dataset value would leak between tabs.
    const mode = this.getSortMode(filterKey);
    container.dataset.sortMode = mode;

    const projects = (Array.isArray(this.projectCache) && this.projectCache.length)
      ? this.projectCache
      : this.storage?.loadMetadata().projects || [];

    const labels = (Array.isArray(this.labelCache) && this.labelCache.length)
      ? this.labelCache
      : this.storage?.loadMetadata().labels || [];

    return buildRenderInputCore({
      base: Array.isArray(base) ? base : [],
      mode,
      timezone: getZone(this.settings),
      projects,
      labels,
    });
  }

  // Sort state helpers
  private getSortMode(filterKey: string) {
    this.ensureRefactoredRuntime();
    return this.storageRepository.getSortMode(String(filterKey));
  }
  private setSortMode(filterKey: string, mode: string) {
    this.ensureRefactoredRuntime();
    this.storageRepository.setSortMode(String(filterKey), mode);
  }

  // =========== Plugin ready state and ensurePluginReady ==============
  private _ready: boolean = false;

  private async ensurePluginReady(): Promise<void> {
    if (this._ready) return;

    this.ensureRefactoredRuntime(this.settings.apiKey);

    if (!this.projectCache || this.projectCache.length === 0) {
      const metadata = await this.fetchMetadataFromSync(this.settings.apiKey);
      this.projectCache = metadata.projects;
      this.labelCache = metadata.labels;
      this.projectCacheTimestamp = Date.now();
      this.labelCacheTimestamp = Date.now();
    }

    await this.preloadFilters();

    this._ready = true;
  }
  public currentFilter: string = "";

  public setCurrentFilter(filter: string) {
    this.currentFilter = filter;
  }
  // --- Cancellation token for filter rendering ---
  private currentRenderToken: string = "";
  private compactMode: boolean = false;
  private _globalClickListener = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    // Do nothing for clicks inside the left sidebar (file explorer)
    if (t && t.closest(".workspace-split.mod-left-split")) return;

    const openDropdown = activeDocument.querySelector(".menu-dropdown:not(.hidden)");
    if (openDropdown) openDropdown.classList.add("hidden");
  };
  // --- Timezone tracking for cache invalidation ---
  private lastKnownTimezone: string | null = null;
  private todoistApi!: ReturnType<TodoistService["getApi"]>;

  static commonTimezones = COMMON_TIMEZONES;
  // ======================= 🔌 Plugin Class =======================
  settings!: TodoistBoardSettings;
  public taskStore: Record<string, Task> = {};              // id → task (single source of truth)
  public filterIndex: Record<string, string[]> = {};       // filterKey → [taskId]
  public taskCache: Record<string, Task[]> = {};            // legacy (kept for compatibility)
  public projectCache: Project[] = [];
  public labelCache: Label[] = [];
  private loadingOverlay?: HTMLDivElement;
  private taskCacheTimestamps: Record<string, number> = {};
  public projectCacheTimestamp: number = 0;
  public labelCacheTimestamp: number = 0;
  private storage!: TodoistBoardStorage;
  private storageRepository!: StorageRepository;
  private taskStoreController!: TaskStore;
  private tokenStorage?: TodoistTokenStorage;
  private todoistService!: TodoistService;
  private taskActions!: TaskActions;
  private stopTaskPolling?: () => void;
  private settingsTab?: TodoistBoardSettingTab;
  private readonly taskPageSize = MAX_PAGE_SIZE;
  private metadataInflight: Promise<{ projects: Project[]; sections: GetSectionsResponse[]; labels: Label[] }> | null = null;
  private visibleRefreshInflight: Promise<void> | null = null;
  private static readonly METADATA_TTL_MS = 5 * 60 * 1000;
  private filterNextCursor: Record<string, string | null> = {};
  /** True when Todoist has more tasks than were fetched (cursor or not). */
  private filterHasMore: Record<string, boolean> = {};
  private taskHierarchy = new TaskHierarchy();
  private globalEventListenersRegistered = false;
  private activeTaskDragCancel: (() => void) | null = null;
  private lastTodoistErrorNotice = { key: "", at: 0 };
  /**
   * Markdown in task titles/descriptions is rendered with a Component owner.
   * One per task list, unloaded when the list is replaced or closed (owning
   * them on the plugin kept every render alive until the plugin unloaded).
   */
  private renderScopes = new Map<HTMLElement, { scope: Component; seenConnected: boolean }>();
  private currentRenderOwner: Component | null = null;
  /** parentId → children for the render in progress (built once, not per row). */
  private currentChildrenIndex: Map<string, Task[]> = new Map();

  private renderScopeFor(listWrapper: HTMLElement): Component {
    for (const [element, entry] of Array.from(this.renderScopes)) {
      if (element.isConnected) entry.seenConnected = true;
      // A list not yet attached (code blocks render before insertion) is kept.
      if (element === listWrapper || (!element.isConnected && entry.seenConnected)) {
        entry.scope.unload();
        this.renderScopes.delete(element);
      }
    }
    const scope = new Component();
    scope.load();
    this.renderScopes.set(listWrapper, { scope, seenConnected: listWrapper.isConnected });
    return scope;
  }

  private disposeRenderScopes() {
    for (const { scope } of this.renderScopes.values()) scope.unload();
    this.renderScopes.clear();
  }

  /** One body-level menu per board; disposed before that board's toolbar re-renders. */
  private toolbarMenus = new Map<HTMLElement, () => void>();

  private disposeToolbarMenus(container?: HTMLElement) {
    for (const [owner, dispose] of Array.from(this.toolbarMenus)) {
      if (owner === container || !owner.isConnected || container === undefined) {
        dispose();
        this.toolbarMenus.delete(owner);
      }
    }
  }

  private ensureRefactoredRuntime(apiKey: string = this.settings?.apiKey || "") {
    if (!this.storage) this.storage = new TodoistBoardStorage(this.app);
    if (!this.storageRepository) this.storageRepository = new StorageRepository(this.storage, this.app);
    if (!this.taskStoreController) {
      this.taskStoreController = new TaskStore(this.storage, { persistDelayMs: 400 });
      const filters = (this.settings?.filters || DEFAULT_SETTINGS.filters || [])
        .map((filter) => String(filter.filter));
      this.taskStoreController.hydrate(filters);
      this.syncTaskStoreRefs();
    }
    if (!this.todoistService) {
      this.todoistService = new TodoistService(apiKey, {
        getCachedTasks: (filterKey) => this.getViewTasks(filterKey),
        getObsidianLinkContext: () => ({
          vaultName: this.app.vault.getName(),
          resolveFile: (linkpath) => this.app.metadataCache.getFirstLinkpathDest(linkpath, "")?.path,
        }),
      });
      this.taskActions = new TaskActions(this.todoistService);
      // Not exposed on window: that handed an authenticated API to every plugin and the console.
      this.todoistApi = this.todoistService.getApi();
    } else {
      this.todoistService.setApiKey(apiKey);
      this.todoistApi = this.todoistService.getApi();
    }
  }

  private syncTaskStoreRefs() {
    if (!this.taskStoreController) return;
    this.taskStore = this.taskStoreController.tasksById;
    this.filterIndex = this.taskStoreController.filterIndex;
    this.taskCache = this.taskStoreController.taskCache;
    this.taskCacheTimestamps = this.taskStoreController.timestamps;
  }

  async validateTodoistApiKey(apiKey: string): Promise<boolean> {
    return (await this.checkTodoistApiKey(apiKey)) === "valid";
  }

  async checkTodoistApiKey(apiKey: string): Promise<"valid" | "invalid" | "unreachable"> {
    this.ensureRefactoredRuntime(apiKey);
    return this.todoistService.checkApiKey(apiKey);
  }


  // ---- Single-source helpers ----
  public upsertTasks(filterKey: string, tasks: Task[], opts?: { silentSidebar?: boolean; preferExisting?: boolean }) {
    this.ensureRefactoredRuntime();
    const { changed } = this.taskStoreController.upsert(String(filterKey), Array.isArray(tasks) ? tasks : [], {
      preferExisting: opts?.preferExisting,
    });
    this.syncTaskStoreRefs();

    // Re-render all visible sidebar boards immediately (event-driven, like inline)
    // Avoid echo loops when upsert is called from within render paths
    if (changed && !opts?.silentSidebar) {
      try {
        const boards = Array.from(activeDocument.querySelectorAll<HTMLElement>(".todoist-board.plugin-view"));
        boards.forEach((board) => {
          const f = board.getAttribute("data-current-filter") || "today";
          const tasksForView = this.getViewTasks(f);
          this.renderTodoistBoard(
            board,
            `filter: ${f}`,
            {},
            this.settings.apiKey,
            { tasks: tasksForView, projects: this.projectCache, labels: this.labelCache }
          );
          const badge = board.querySelector(`.filter-row[data-filter="${f}"] .filter-badge-count`);
          if (badge) badge.textContent = this.formatFilterCount(tasksForView.length, this.hasMoreTasks(f));
        });
      } catch {
        // Ignore sidebar refresh failures; the next render cycle will recover.
      }
    }
    // Redraw inline boards only when this changed something; renders call
    // upsertTasks themselves, and refreshing unconditionally caused render storms.
    if (changed) this.refreshAllInlineBoards();
  }

  public getViewTasks(filterKey: string): Task[] {
    this.ensureRefactoredRuntime();
    return this.taskStoreController.getViewTasks(String(filterKey));
  }
  // --- Project Map for id lookup ---
  projectMap: Map<string, Project> = new Map();

  async fetchFilteredTasksFromREST(
    apiKey: string,
    args: string,
    options: { cursor?: string | null } = {},
  ): Promise<TodoistTaskFetchResult> {
    const filterKey = args || "today";
    this.ensureRefactoredRuntime(apiKey);
    if (!String(apiKey || "").trim()) {
      // No token yet: never hit the API (it can only 401). Callers keep their cache.
      const cached = this.getViewTasks(filterKey);
      return { results: cached, nextCursor: null, hasMore: false, source: cached.length ? "cache" : "empty" };
    }
    try {
      const result = await this.todoistService.fetchFilteredTasks(filterKey, {
        cursor: options.cursor,
        limit: this.taskPageSize,
      });
      const hasMore = Boolean(result.hasMore || result.nextCursor);
      if (result.source === "remote") {
        this.filterNextCursor[filterKey] = result.nextCursor || null;
        this.filterHasMore[filterKey] = hasMore;
      }
      return {
        results: Array.isArray(result.results) ? result.results : [],
        nextCursor: result.nextCursor || null,
        hasMore,
        source: result.source,
      };
    } catch (error) {
      if (!isTodoistRequestError(error)) throw error;
      this.showTodoistRequestNotice(error.status, filterKey);
      // Keep showing what we already have. A non-"remote" source tells callers
      // not to overwrite the cache with this response.
      const cached = this.getViewTasks(filterKey);
      return {
        results: cached,
        nextCursor: this.filterNextCursor[filterKey] ?? null,
        hasMore: this.hasMoreTasks(filterKey),
        source: cached.length ? "cache" : "empty",
        error,
      };
    }
  }

  private showTodoistRequestNotice(status: number, filterKey: string) {
    const key = `${status}:${filterKey}`;
    const now = Date.now();
    if (this.lastTodoistErrorNotice.key === key && now - this.lastTodoistErrorNotice.at < 5000) return;
    this.lastTodoistErrorNotice = { key, at: now };

    const detail = status === 401
      ? "Check your Todoist API token."
      : status === 400
        ? "Check the Todoist filter syntax."
        : status === 403
          ? "Todoist denied access to this resource."
          : status === 404
            ? "Todoist could not find the requested resource."
            : status === 429
              ? "Too many requests. Showing cached tasks; try again in a few minutes."
              : status >= 500
                ? "Todoist is having trouble. Showing cached tasks."
                : "Todoist returned an API error.";
    new Notice(`Todoist sync failed for "${filterKey}" (${status}). ${detail}`);
  }

  async fetchMetadataFromSync(apiKey: string): Promise<{
    projects: Project[];
    sections: GetSectionsResponse[];
    labels: Label[];
  }> {
    this.ensureRefactoredRuntime(apiKey);
    if (!String(apiKey || "").trim()) return this.storage.loadMetadata();
    // Several boards render at once; share one round of requests between them.
    if (this.metadataInflight) return this.metadataInflight;
    this.metadataInflight = (async () => {
      try {
        const metadata = await this.todoistService.fetchMetadata();
        this.storage.saveMetadata(metadata);
        return metadata;
      } catch {
        return this.storage.loadMetadata();
      } finally {
        this.metadataInflight = null;
      }
    })();
    return this.metadataInflight;
  }

  /** Refresh projects/labels only when the cache is older than the TTL. */
  private async refreshMetadataIfStale(apiKey = this.settings.apiKey): Promise<void> {
    const fresh = this.projectCache.length > 0
      && Date.now() - this.projectCacheTimestamp < TodoistBoardPlugin.METADATA_TTL_MS;
    if (fresh) return;
    const metadata = await this.fetchMetadataFromSync(apiKey);
    this.applyMetadata(metadata);
  }

  private applyMetadata(metadata: { projects: Project[]; labels: Label[] }) {
    if (Array.isArray(metadata.projects) && metadata.projects.length) this.projectCache = metadata.projects;
    if (Array.isArray(metadata.labels)) this.labelCache = metadata.labels;
    this.projectCacheTimestamp = Date.now();
    this.labelCacheTimestamp = Date.now();
    this.projectMap.clear();
    for (const project of this.projectCache) this.projectMap.set(String(project.id), project);
  }

  /**
   * Refetch only the filters that are on screen (sidebar and inline boards),
   * then redraw them. Used after the board changes a task, so membership
   * (e.g. a task moved to today) is correct without reloading every filter.
   */
  async refreshVisibleBoards(): Promise<void> {
    if (this.visibleRefreshInflight) return this.visibleRefreshInflight;
    this.visibleRefreshInflight = (async () => {
      try {
        const filters = Array.from(new Set(
          Array.from(activeDocument.querySelectorAll<HTMLElement>(".todoist-board[data-current-filter]"))
            .map((el) => el.getAttribute("data-current-filter") || "")
            .filter(Boolean),
        ));
        for (const filter of filters) {
          const response = await this.fetchFilteredTasksFromREST(this.settings.apiKey, filter);
          if (response.source === "remote") {
            this.upsertTasks(filter, response.results, { silentSidebar: true });
          }
        }
        this.rerenderTasks();
        this.refreshAllInlineBoards();
      } finally {
        this.visibleRefreshInflight = null;
      }
    })();
    return this.visibleRefreshInflight;
  }

  private getTokenStorage() {
    if (!this.tokenStorage) this.tokenStorage = new TodoistTokenStorage(this.app);
    return this.tokenStorage;
  }

  private async saveStoredSettings() {
    await this.saveData(this.getTokenStorage().prepareSettingsForSave(this.settings));
  }

  async loadSettings() {
    const saved: unknown = await this.loadData();
    const settings = normalizeSettings(
      saved && typeof saved === "object" ? saved : undefined
    );
    const tokenLoad = this.getTokenStorage().loadToken(settings.apiKey);
    this.settings = { ...settings, apiKey: tokenLoad.token };

    if (tokenLoad.shouldRewriteSettings) {
      await this.saveStoredSettings();
    }
  }
  async saveSettings() {
    await this.saveStoredSettings();
    this.updateVisibleFilterBadges(activeDocument);
    // refresh inline boards
    activeDocument.querySelectorAll(".todoist-inline-board").forEach((el) => {
      el.dispatchEvent(new CustomEvent("todoist-inline-refresh", { bubbles: true }));
    });
    // update sidebar boards right away
    activeDocument.querySelectorAll(".todoist-board.plugin-view").forEach((el) => {
      const on = !!this.settings.compactMode;
      const list = el.querySelector(".list-wrapper");
      if (list) (list as HTMLElement).classList.toggle("compact-mode", on);
    });
  }

  /** Synced order (data.json) first; falls back to the old per-device localStorage copy. */
  private getManualOrder(orderKey: string): string[] {
    const synced = this.settings.manualOrders?.[orderKey];
    if (Array.isArray(synced)) return synced.map(String);
    this.ensureRefactoredRuntime();
    return this.storage.getManualOrder(orderKey);
  }

  /** The caller saves settings (drag end already calls savePluginData). */
  private setManualOrder(orderKey: string, ids: string[]) {
    const orders = { ...(this.settings.manualOrders || {}) };
    delete orders[orderKey];
    orders[orderKey] = ids.map(String);
    // Keep data.json small: only the most recently reordered 50 filters.
    const keys = Object.keys(orders);
    for (const key of keys.slice(0, Math.max(0, keys.length - 50))) delete orders[key];
    this.settings.manualOrders = orders;
  }

  /** The sort mode of the board a list belongs to (set by buildRenderInput / the inline toolbar). */
  private sortModeForList(listWrapper: HTMLElement, filterKey: string): SortMode {
    const fromBoard = listWrapper.closest<HTMLElement>(".todoist-board")?.dataset.sortMode;
    return normalizeSortMode(fromBoard || this.getSortMode(filterKey));
  }

  /** The sidebar's sort menu, anchored under its sort button. */
  private openSortMenu(container: HTMLElement, anchor: HTMLElement) {
    const filterKey = container.getAttribute("data-current-filter") || "";
    const current = this.getSortMode(filterKey);
    const menu = new Menu();
    menu.addItem((item: MenuItem) => item.setTitle("Sort by").setIsLabel(true));
    for (const mode of SORT_MODES) {
      menu.addItem((item: MenuItem) => item
        .setTitle(SORT_MODE_LABELS[mode])
        .setIcon(SORT_MODE_ICONS[mode])
        .setChecked(mode === current)
        .onClick(() => this.applySidebarSortMode(container, filterKey, mode)));
    }
    this.addGroupByItems(menu, filterKey, () => this.redrawSidebarBoard(container, filterKey));
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom });
  }

  /** Change a sidebar tab's sort and redraw it from the cache (no network). */
  private applySidebarSortMode(container: HTMLElement, filterKey: string, mode: SortMode) {
    this.setSortMode(filterKey, mode);
    container.dataset.sortMode = mode;
    this.redrawSidebarBoard(container, filterKey);
  }

  private redrawSidebarBoard(container: HTMLElement, filterKey: string) {
    this.renderTodoistBoard(container, `filter: ${filterKey}`, {}, this.settings.apiKey, {
      tasks: this.getViewTasks(filterKey),
      projects: this.projectCache,
      labels: this.labelCache,
    });
  }

  /** The "Group by" section shared by the sidebar and inline sort menus. */
  private addGroupByItems(menu: Menu, filterKey: string, redraw: () => void) {
    const current = this.getGroupMode(filterKey);
    menu.addSeparator();
    menu.addItem((item: MenuItem) => item.setTitle("Group by").setIsLabel(true));
    for (const mode of GROUP_MODES) {
      menu.addItem((item: MenuItem) => item
        .setTitle(GROUP_MODE_LABELS[mode])
        .setIcon(GROUP_MODE_ICONS[mode])
        .setChecked(mode === current)
        .onClick(() => {
          this.setGroupMode(filterKey, mode);
          redraw();
        }));
    }
  }

  /**
   * Dragging is a manual order. In any other sort mode the next refresh would
   * re-sort and undo it, so the board's filter switches to Manual.
   */
  private switchBoardToManualSort(listWrapper: HTMLElement) {
    const board = listWrapper.closest<HTMLElement>(".todoist-board");
    const filterKey = board?.getAttribute("data-current-filter") || "";
    if (!board || !filterKey || this.getSortMode(filterKey) === "Manual") return;
    this.setSortMode(filterKey, "Manual");
    board.dataset.sortMode = "Manual";
    board.querySelectorAll(".tb-toolbar-sort .tb-toolbar-button-label").forEach((label) => {
      label.textContent = "Sort: Manual";
    });
    new Notice("Sort set to manual so your order is kept. You can change it from the menu.");
  }

  private hasMoreTasks(filterKey: string): boolean {
    return Boolean(this.filterHasMore[filterKey] || this.filterNextCursor[filterKey]);
  }

  private formatFilterCount(count: number, hasMore = false): string {
    return hasMore ? `${count}+` : String(count);
  }

  private mergeTaskLists(existing: Task[], incoming: Task[]): Task[] {
    const byId = new Map<string, Task>();
    for (const task of Array.isArray(existing) ? existing : []) {
      const id = String(task?.id ?? "");
      if (id) byId.set(id, task);
    }
    for (const task of Array.isArray(incoming) ? incoming : []) {
      const id = String(task?.id ?? "");
      if (id) byId.set(id, task);
    }
    return Array.from(byId.values());
  }

  private getFilterRow(container: HTMLElement, filterKey: string): HTMLElement | null {
    return Array.from(container.querySelectorAll<HTMLElement>(".filter-row"))
      .find((row) => row.getAttribute("data-filter") === String(filterKey)) || null;
  }

  private updateFilterBadge(container: HTMLElement, filterKey: string, count: number, hasMore = false) {
    const row = this.getFilterRow(container, filterKey) || activeDocument.querySelector<HTMLElement>(`.filter-row[data-filter="${filterKey}"]`);
    const badge = row?.querySelector<HTMLElement>(".filter-badge-count");
    const badgeShell = row?.querySelector<HTMLElement>(".filter-badge");
    if (badgeShell) {
      badgeShell.style.display = this.settings.showTabBadges !== false && row?.classList.contains("selected")
        ? ""
        : "none";
    }
    if (badge) badge.textContent = this.formatFilterCount(count, hasMore);
  }

  private updateVisibleFilterBadges(container: ParentNode) {
    container.querySelectorAll<HTMLElement>(".filter-row").forEach((row) => {
      const badge = row.querySelector<HTMLElement>(".filter-badge");
      if (badge) {
        badge.style.display = this.settings.showTabBadges !== false && row.classList.contains("selected")
          ? ""
          : "none";
      }
    });
  }

  private showFilterLoading(container: HTMLElement, filterKey: string, visibleTaskCount = 0) {
    container.classList.add("is-loading-filter");
    const row = this.getFilterRow(container, filterKey);
    row?.classList.add("is-loading");

    const listWrapper = container.querySelector<HTMLElement>(".list-wrapper");
    if (!listWrapper) return;
    listWrapper.classList.add("is-loading-filter");

    const title = row?.querySelector<HTMLElement>(".filter-title")?.textContent || "tasks";
    if (visibleTaskCount <= 0) {
      clearEl(listWrapper);
      listWrapper.appendChild(this.createTaskLoadingState(`Loading ${title}...`));
      return;
    }

    if (!listWrapper.querySelector(".task-loading-inline")) {
      const inline = this.createTaskLoadingState(`Refreshing ${title}...`);
      inline.classList.add("task-loading-inline");
      listWrapper.prepend(inline);
    }
  }

  private hideFilterLoading(container: HTMLElement, filterKey: string) {
    container.classList.remove("is-loading-filter");
    this.getFilterRow(container, filterKey)?.classList.remove("is-loading");
    const listWrapper = container.querySelector<HTMLElement>(".list-wrapper");
    listWrapper?.classList.remove("is-loading-filter");
    listWrapper?.querySelectorAll(".task-loading-state").forEach((el) => el.remove());
  }

  private createTaskLoadingState(message: string): HTMLElement {
    const state = activeDocument.adoptNode(createDiv());
    state.className = "task-loading-state";
    const spinner = state.createSpan({ cls: "task-loading-spinner" });
    spinner.setAttribute("aria-hidden", "true");
    state.createSpan({ cls: "task-loading-text", text: message });
    return state;
  }

  private appendLoadMoreButton(listWrapper: HTMLElement, filterKey: string, apiKey: string) {
    const key = String(filterKey || "");
    const cursor = this.filterNextCursor[key];
    if (!key || !cursor || listWrapper.querySelector(".todoist-load-more-wrapper")) return;

    const wrapper = activeDocument.adoptNode(createDiv());
    wrapper.className = "todoist-load-more-wrapper";
    const button = activeDocument.adoptNode(createEl("button"));
    button.className = "todoist-load-more";
    button.textContent = "Load more";
    button.onclick = async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const nextCursor = this.filterNextCursor[key];
      if (!nextCursor) return;

      button.disabled = true;
      button.textContent = "Loading...";
      try {
        const response = await this.fetchFilteredTasksFromREST(apiKey, key, { cursor: nextCursor });
        if (response.source !== "remote") throw response.error ?? new Error("Todoist unavailable");
        const incoming = Array.isArray(response.results) ? response.results : [];
        const combined = this.mergeTaskLists(this.getViewTasks(key), incoming);
        this.upsertTasks(key, combined, { silentSidebar: true });
        const boardRoot = listWrapper.closest<HTMLElement>(".todoist-board") ?? activeDocument.body;
        this.updateFilterBadge(boardRoot, key, combined.length, Boolean(response.nextCursor));

        const board = listWrapper.closest<HTMLElement>(".todoist-board");
        if (board) {
          this.renderTodoistBoard(board, `filter: ${key}`, {}, apiKey, {
            tasks: combined,
            sections: [],
            projects: this.projectCache || [],
            labels: this.labelCache || [],
          });
        }
      } catch {
        button.disabled = false;
        button.textContent = "Load more";
        new Notice("Could not load more tasks");
      }
    };

    wrapper.appendChild(button);
    listWrapper.appendChild(wrapper);
  }

  // ======================= 🔄 Refresh All Inline Boards =======================
  private inlineRefreshQueued = false;

  /** Batched: any number of calls in one tick redraw each inline board once. */
  refreshAllInlineBoards() {
    if (this.inlineRefreshQueued) return;
    this.inlineRefreshQueued = true;
    queueMicrotask(() => {
      this.inlineRefreshQueued = false;
      activeDocument.querySelectorAll(".todoist-inline-board").forEach((el) => {
        el.dispatchEvent(new CustomEvent("todoist-inline-refresh", { bubbles: true }));
      });
    });
  }
  async preloadFilters(): Promise<void> {
    const now = Date.now();
    const cacheTTL = 24 * 60 * 60 * 1000;
    const filters = this.settings.filters || DEFAULT_SETTINGS.filters!;

    // One filter at a time: a burst of parallel requests at startup is what
    // trips Todoist's rate limit, and this runs in the background anyway.
    for (const f of filters) {
      await (async () => {
      try {
        const key = f.filter;
        let localTasks = this.getViewTasks(key);
        let timestamp = this.taskCacheTimestamps[key] || 0;
        if (!localTasks.length) {
          localTasks = this.storageRepository.loadTaskCache(key);
          timestamp = this.storageRepository.getTaskCacheTimestamp(key);
          if (localTasks.length) {
            this.upsertTasks(key, localTasks, { silentSidebar: true, preferExisting: true });
          }
        }

        if (localTasks.length && now - timestamp < cacheTTL) {
          // Fully await fetchFilteredTasksFromREST and handle changes synchronously
          const tasksResponse = await this.fetchFilteredTasksFromREST(this.settings.apiKey, key);
          if (tasksResponse.source !== "remote") return;
          const tasks = tasksResponse.results;
          let oldTasks = this.getViewTasks(key);
          if (!Array.isArray(oldTasks)) oldTasks = [];
          const oldIds = new Set(oldTasks.map((t) => t.id));
          const newIds = new Set(Array.isArray(tasks) ? tasks.map((t) => t.id) : []);
          const hasChanges = oldTasks.length !== (Array.isArray(tasks) ? tasks.length : 0) ||
            (Array.isArray(tasks) && tasks.some((t) => !oldIds.has(t.id))) ||
            oldTasks.some((t) => !newIds.has(t.id));

          if (hasChanges) {
            this.upsertTasks(key, Array.isArray(tasks) ? tasks : []);
          }

          const currentFilter = activeDocument.querySelector(".todoist-board.plugin-view")?.getAttribute("data-current-filter");
          if (hasChanges && currentFilter === key) {
            const container = activeDocument.querySelector(".todoist-board.plugin-view") as HTMLElement;
            if (container) {
              clearEl(container);
              this.renderTodoistBoard(container, `filter: ${key}`, {}, this.settings.apiKey);
            }
          }
        } else {
          const tasksResponse = await this.fetchFilteredTasksFromREST(this.settings.apiKey, key);
          if (tasksResponse.source !== "remote") return;
          const tasks = tasksResponse.results;
          this.upsertTasks(key, Array.isArray(tasks) ? tasks : []);
        }
      } catch {
        // Ignore best-effort preload failures for optional filters.
      }
      })();
    }
  }

  async completeTask(taskId: string): Promise<void> {
    this.ensureRefactoredRuntime(this.settings.apiKey);
    const id = String(taskId);
    const task = this.taskStore[id];
    const recurring = Boolean(task?.due?.is_recurring ?? task?.due?.isRecurring);
    await this.taskActions.completeTask(id);

    // Todoist completes subtasks with their parent. A recurring task instead moves
    // to its next date; drop it now and let the refresh put it back where it belongs.
    const removed = recurring ? [id] : this.taskStoreController.collectWithDescendants(id);
    this.removeTasksEverywhere(removed);
    this.renderSidebarBoardsFromStore();
    this.refreshAllInlineBoards();

    if (recurring) {
      void this.refreshVisibleBoards();
    } else {
      this.showCompletedNotice(task?.content, id);
    }
  }

  private removeTasksEverywhere(taskIds: string[]) {
    this.ensureRefactoredRuntime();
    for (const id of taskIds) {
      this.taskStoreController.removeEverywhere(String(id));
      this.removeTaskRows(String(id));
    }
    this.syncTaskStoreRefs();
  }

  /** Remove a task's rows from every board (sidebar and inline). */
  private removeTaskRows(taskId: string) {
    const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(taskId) : taskId.replace(/"/g, '\\"');
    activeDocument.querySelectorAll<HTMLElement>(`[data-task-id="${escaped}"]`).forEach((row) => row.remove());
  }

  private renderSidebarBoardsFromStore() {
    activeDocument.querySelectorAll<HTMLElement>(".todoist-board.plugin-view").forEach((board) => {
      const f = board.getAttribute("data-current-filter") || "today";
      const tasks = this.getViewTasks(f);
      this.renderTodoistBoard(board, `filter: ${f}`, {}, this.settings.apiKey, {
        tasks,
        projects: this.projectCache,
        labels: this.labelCache,
      });
      board.querySelector(".todoist-card.selected")?.classList.remove("selected");
      const badge = board.querySelector(`.filter-row[data-filter="${f}"] .filter-badge-count`);
      if (badge) badge.textContent = this.formatFilterCount(tasks.length, this.hasMoreTasks(f));
    });
  }

  private showCompletedNotice(content: string | undefined, taskId: string) {
    const title = String(content || "Task").trim();
    const fragment = createFragment();
    fragment.createSpan({ text: `Completed “${title.length > 40 ? `${title.slice(0, 39)}…` : title}” ` });
    const undo = fragment.createEl("button", { text: "Undo", cls: "todoist-undo-button" });
    const notice = new Notice(fragment, 8000);
    undo.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      notice.hide();
      void this.undoCompleteTask(taskId);
    });
  }

  private async undoCompleteTask(taskId: string) {
    try {
      this.ensureRefactoredRuntime(this.settings.apiKey);
      await this.taskActions.reopenTask(taskId);
      await this.refreshVisibleBoards();
    } catch {
      new Notice("Could not restore the task");
    }
  }

  /**
   * Today/Tomorrow from the chin bar or context menu. Updates the task in place
   * (it should stay in views it still belongs to), then refetches visible
   * filters so it leaves the ones it no longer matches.
   */
  private async rescheduleTaskFromUi(taskId: string, when: "today" | "tomorrow"): Promise<boolean> {
    try {
      this.ensureRefactoredRuntime(this.settings.apiKey);
      const id = String(taskId);
      const current = this.taskStore[id];
      const zone = getZone(this.settings);
      const result = when === "today"
        ? await this.taskActions.scheduleTaskToday(id, current, zone)
        : await this.taskActions.deferTaskToTomorrow(id, current, zone);
      if (result.due) {
        this.taskStoreController.updateTask(id, { due: normalizeDue(result.due) });
        this.syncTaskStoreRefs();
      }
      this.renderSidebarBoardsFromStore();
      this.refreshAllInlineBoards();
      void this.refreshVisibleBoards();
      return true;
    } catch {
      new Notice("Could not reschedule task");
      return false;
    }
  }

  private async openTodoistBoardInRightSidebar() {
    const getRightTodoistLeaf = () => this.app.workspace
      .getLeavesOfType(TODOIST_BOARD_VIEW_TYPE)
      .find((leaf) => {
        const root = leaf.getRoot() as unknown as RootWithContainer;
        return root.containerEl?.hasClass?.("mod-right-split") === true;
      });

    const existingLeaf = getRightTodoistLeaf();
    const rightLeaf =
      existingLeaf ||
      this.app.workspace.getRightLeaf(false) ||
      this.app.workspace.getRightLeaf(true);

    if (!rightLeaf) return;

    if (rightLeaf.getViewState().type !== TODOIST_BOARD_VIEW_TYPE) {
      await rightLeaf.setViewState({
        type: TODOIST_BOARD_VIEW_TYPE,
        active: true,
      });
    }

    const leafToReveal = getRightTodoistLeaf() || rightLeaf;
    await leafToReveal.loadIfDeferred();
    await this.app.workspace.revealLeaf(leafToReveal);
  }

  private async openTodoistBoardInNewTab() {
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.setViewState({
      type: TODOIST_BOARD_VIEW_TYPE,
      active: true,
    });
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
  }

  // ======================= 🚀 Plugin Load Lifecycle =======================
  onload = async () => {
    await (async () => {
      // Register the custom view before any command registration
      this.registerView(
        TODOIST_BOARD_VIEW_TYPE,
        (leaf) => new TodoistBoardView(leaf, this)
      );
      // Register command to open Todoist Board in right sidebar (works on mobile and desktop)
      this.addCommand({
        id: "open-sidebar",
        name: "Open in right sidebar",
        callback: () => this.openTodoistBoardInRightSidebar(),
      });
      this.addCommand({
        id: "open-new-tab",
        name: "Open in new tab",
        callback: () => this.openTodoistBoardInNewTab(),
      });
      this.addCommand({
        id: "add-task",
        name: "Add Task",
        icon: "plus",
        callback: () => this.openAddTaskModal(),
      });
      this.addCommand({
        id: "add-task-from-active-note",
        name: "Add task linked to active note",
        icon: "file-plus",
        checkCallback: (checking) => {
          const file = this.app.workspace.getActiveFile();
          // Notes and canvases ([[Board.canvas]] keeps its extension).
          if (!isLinkableFile(file)) return false;
          if (!checking) {
            const linktext = this.app.metadataCache.fileToLinktext(file, "", true);
            void this.openAddTaskModal(undefined, `[[${linktext}]]`);
          }
          return true;
        },
      });
      await this.loadSettings();

      const initialToken = this.settings.apiKey;
      this.ensureRefactoredRuntime(initialToken);

      const cachedMetadata = this.storage.loadMetadata();
      if (Array.isArray(cachedMetadata.projects) && cachedMetadata.projects.length) {
        this.projectCache = cachedMetadata.projects;
        this.projectCacheTimestamp = this.storage.getMetadataTimestamp();
        this.projectMap.clear();
        for (const project of this.projectCache) {
          this.projectMap.set(String(project.id), project);
        }
      }
      if (Array.isArray(cachedMetadata.labels) && cachedMetadata.labels.length) {
        this.labelCache = cachedMetadata.labels;
        this.labelCacheTimestamp = this.storage.getMetadataTimestamp();
      }
      // Finish setup even without a token: code blocks and polling must already
      // be registered when the user pastes one in, or nothing works until a restart.
      // Network calls are skipped while the token is empty.
      this.settingsTab = new TodoistBoardSettingTab(this.app, this);
      this.addSettingTab(this.settingsTab);


      if (!this.settings.filters?.some(f => f.isDefault)) {
        if (this.settings.filters && this.settings.filters.length > 0) {
          this.settings.filters[0].isDefault = true;
        }
      }

      if (this.settings.filters && !this.settings.filters.some(f => f.isDefault)) {
        this.settings.filters.forEach((f, i) => f.isDefault = (i === 0));
      }

      // Set compactMode from settings or default to false
      this.compactMode = this.settings.compactMode ?? false;

      // --- Timezone cache invalidation logic (respects manual mode) ---
      const effectiveZone = getZone(this.settings);
      let storedTimezone = this.storage.getTimezone();
      if (!storedTimezone) {
        this.storage.setTimezone(effectiveZone);
        storedTimezone = effectiveZone;
      }
      this.lastKnownTimezone = storedTimezone;

      if (storedTimezone !== effectiveZone) {
        // Invalidate all cached task data if timezone changed
        this.storage.clearTaskAndMetadataCaches();
        // Store updated timezone
        this.storage.setTimezone(effectiveZone);

        // Re-fetch metadata and update caches
        const metadata = await this.fetchMetadataFromSync(this.settings.apiKey);
        this.projectCache = metadata.projects;
        this.labelCache = metadata.labels;
        this.projectCacheTimestamp = Date.now();
        this.labelCacheTimestamp = Date.now();

        // Force re-render of current board if any is active
        const boardEl = activeDocument.querySelector(".todoist-board") as HTMLElement;
        const currentFilter = boardEl?.getAttribute("data-current-filter") || "";
        if (boardEl && currentFilter) {
          const resp = await this.fetchFilteredTasksFromREST(this.settings.apiKey, currentFilter);
          const tasks = resp?.results ?? [];
          if (resp.source === "remote") this.upsertTasks(currentFilter, tasks, { silentSidebar: true });
          this.renderTodoistBoard(boardEl, `filter: ${currentFilter}`, {}, this.settings.apiKey, {
            tasks,
            projects: this.projectCache,
            labels: this.labelCache
          });
        }
      }

      this.loadingOverlay = activeDocument.adoptNode(createDiv());
      this.loadingOverlay.className = "loading-overlay";
      const spinner = activeDocument.adoptNode(createDiv());
      spinner.className = "spinner";
      this.loadingOverlay.appendChild(spinner);
      this.registerDomEvent(this.loadingOverlay, "click", (e) => e.stopPropagation());

      const processTodoistBlock = (source: string, el: HTMLElement, ctx: MarkdownPostProcessorContext) => {
          // Add classes for code block container
          el.classList.add("block-language-todoist-board", "todoist-board", "todoist-inline-board");
          if (!this.settings.apiKey) {
            clearEl(el);
            el.createDiv({ cls: "empty-filter", text: this.missingTokenMessage() });
            // Saving a token refreshes inline boards; render for real then.
            el.addEventListener("todoist-inline-refresh", () => processTodoistBlock(source, el, ctx), { once: true });
            return;
          }
          const sourcePath = ctx.sourcePath || "reading-mode-placeholder";
          const parsedFilter = resolveFilterFromSource(source || "", el.getAttribute("data-current-filter"), this.settings);
          const filterKey = parsedFilter;
          this.dbg("🎯 Final filter used:", filterKey);
          // Only update the attribute if it changed or was empty
          if (el.getAttribute("data-current-filter") !== filterKey) {
            el.setAttribute("data-current-filter", filterKey);
          }
          // Offline metadata hydration (so projects/labels resolve)
          const cachedMetadata = this.storage.loadMetadata();
          if (!Array.isArray(this.projectCache) || this.projectCache.length === 0) {
            const proj = cachedMetadata.projects;
            if (Array.isArray(proj) && proj.length) this.projectCache = proj;
          }
          if (!Array.isArray(this.labelCache) || this.labelCache.length === 0) {
            const labs = cachedMetadata.labels;
            if (Array.isArray(labs) && labs.length) this.labelCache = labs;
          }
          // Helper for rendering with sort toolbar
          const renderWithSortToolbar = (tasks: Task[]) => {
            // Per-inline-board compact mode persistence key
            const persistedCompactKeyPath = sourcePath;
            // Clear container
            clearEl(el);
            // Create a wrapper for the filter row and task list, as in createLayout
            const filterRowWrapper = activeDocument.adoptNode(createDiv());
            filterRowWrapper.className = "filter-row-wrapper";
            filterRowWrapper.classList.add("tb-hidden"); // Hide filter bar for inline boards
            el.appendChild(filterRowWrapper);
            // Insert sort toolbar immediately after filterRowWrapper
            // --- Begin Inline Sort Toolbar ---
            // Prevent duplicate toolbar if render() is called twice by parent
            const existing = el.querySelector(".inline-toolbar");
            if (existing) existing.remove();

            const toolbar = activeDocument.adoptNode(createDiv({ cls: "inline-toolbar" }));

            const sortButton = this.createToolbarButton(
              "arrow-up-down",
              "Sort tasks",
              ["tb-toolbar-button--wide", "tb-toolbar-sort"],
            );
            const sortLabel = activeDocument.adoptNode(createSpan());
            // Persist sort mode per filter key
            let currentSortMode = this.getSortMode(filterKey);
            el.dataset.sortMode = currentSortMode;
            this.setSortMode(filterKey, currentSortMode);
            sortLabel.textContent = `Sort: ${currentSortMode}`;
            sortLabel.classList.add("tb-toolbar-button-label");
            sortButton.appendChild(sortLabel);
            const render = () => {
              // Apply per-inline persisted compact mode (isolated from sidebar setting)
              const currentFilterKey = el.getAttribute("data-current-filter") || filterKey;
              const compactOn = this.storageRepository.getInlineCompact(persistedCompactKeyPath, currentFilterKey);
              el.classList.toggle("compact-mode", compactOn);

              // Remove previous list if any
              const prevList = el.querySelector(".list-wrapper");
              if (prevList) prevList.remove();

              // Build fresh base from cache or fetched "tasks"
              const base: Task[] = this.getViewTasks(currentFilterKey);

              const { mode, viewTasks, projects, labels } = this.buildRenderInput(base, el, currentFilterKey);

              // Render tasks
              const listWrapper = activeDocument.adoptNode(createDiv());
              listWrapper.className = "list-wrapper";
              el.appendChild(listWrapper);
              // Ensure the newly created list reflects the inline board's own compact mode
              if (compactOn) {
                listWrapper.classList.add("compact-mode");
              } else {
                listWrapper.classList.remove("compact-mode");
              }

              this.projectMap.clear();
              for (const p of (projects || [])) this.projectMap.set(String(p.id), p);

              void this.renderTaskList(
                listWrapper,
                // The board's own filter (was the note path, which made every
                // inline board share one default drag-order key).
                `filter: ${currentFilterKey}`,
                this.settings.apiKey,
                { tasks: viewTasks, projects, labels }
              );

              if (mode !== "Manual") {
                markTaskHierarchyClasses(listWrapper, viewTasks, this.taskStore);
              }
              populateLabelPillText(listWrapper, viewTasks, this.labelCache);
              // ——— Apply persisted dimming (inline board) ———
              try {
                const hidden = this.storageRepository.getHiddenSet();
                const nodes = Array.from(listWrapper.querySelectorAll<HTMLElement>("[data-task-id]"));
                nodes.forEach((node) => {
                  const id = String(node.dataset.taskId || "");
                  if (!id) return;
                  applyDimClass(node, hidden.has(id));
                });
              } catch {
                // Ignore dim-state failures; task rendering should still complete.
              }
            };

            render();


            // allow external refresh without destroying toolbar/sort state
            if (el.dataset.refreshBound !== "1") {
              el.addEventListener("todoist-inline-refresh", () => { render(); });
              el.dataset.refreshBound = "1";
            }

            // Use native Obsidian Menu instead of custom dropdown
            sortButton.onclick = (event) => {
              try {
                const menu = new Menu();
                menu.addItem((item: MenuItem) =>
                  item.setTitle("Due date").setIcon("calendar").onClick(() => {
                    // if (this.settings?.enableLogs) console.log("[Sort Click] → Due Date");
                    currentSortMode = "Due Date";
                    el.dataset.sortMode = currentSortMode;
                    this.setSortMode(filterKey, currentSortMode);
                    sortLabel.textContent = `Sort: ${currentSortMode}`;
                    // if (this.settings?.enableLogs) console.log("[Sort State] mode:", currentSortMode, "dataset:", el.dataset.sortMode);
                    render();
                  })
                );
                menu.addItem((item: MenuItem) =>
                  item.setTitle("Priority").setIcon("arrow-up").onClick(() => {
                    // if (this.settings?.enableLogs) console.log("[Sort Click] → Priority");
                    currentSortMode = "Priority";
                    el.dataset.sortMode = currentSortMode;
                    this.setSortMode(filterKey, currentSortMode);
                    sortLabel.textContent = `Sort: ${currentSortMode}`;
                    // if (this.settings?.enableLogs) console.log("[Sort State] mode:", currentSortMode, "dataset:", el.dataset.sortMode);
                    render();
                  })
                );
                menu.addItem((item: MenuItem) =>
                  item.setTitle("Alphabetical").setIcon("list-ordered").onClick(() => {
                    // if (this.settings?.enableLogs) console.log("[Sort Click] → Alphabetical");
                    currentSortMode = "Alphabetical";
                    el.dataset.sortMode = currentSortMode;
                    this.setSortMode(filterKey, currentSortMode);
                    sortLabel.textContent = `Sort: ${currentSortMode}`;
                    // if (this.settings?.enableLogs) console.log("[Sort State] mode:", currentSortMode, "dataset:", el.dataset.sortMode);
                    render();
                  })
                );
                menu.addItem((item: MenuItem) =>
                  item.setTitle("Manual").setIcon("grip-vertical").onClick(() => {
                    // if (this.settings?.enableLogs) console.log("[Sort Click] → Manual");
                    currentSortMode = "Manual";
                    el.dataset.sortMode = currentSortMode;
                    this.setSortMode(filterKey, currentSortMode);
                    sortLabel.textContent = `Sort: ${currentSortMode}`;
                    // if (this.settings?.enableLogs) console.log("[Sort State] mode:", currentSortMode, "dataset:", el.dataset.sortMode);
                    render();
                  })
                );
                menu.addSeparator();
                menu.addItem((item: MenuItem) =>
                  item.setTitle("Clear sort").setIcon("x-circle").onClick(() => {
                    // if (this.settings?.enableLogs) console.log("[Sort Click] → Clear Sort (Manual)");
                    currentSortMode = "Manual";
                    el.dataset.sortMode = currentSortMode;
                    this.setSortMode(filterKey, currentSortMode);
                    sortLabel.textContent = `Sort: ${currentSortMode}`;
                    // if (this.settings?.enableLogs) console.log("[Sort State] mode:", currentSortMode, "dataset:", el.dataset.sortMode);
                    render();
                  })
                );
                this.addGroupByItems(menu, el.getAttribute("data-current-filter") || filterKey, () => render());
                const menuWithMouse = menu as MenuWithMouseEvent;
                if (event.instanceOf(MouseEvent) && typeof menuWithMouse.showAtMouseEvent === "function") {
                  menuWithMouse.showAtMouseEvent(event);
                } else {
                  const r = sortButton.getBoundingClientRect();
                  menu.showAtPosition({ x: r.left, y: r.bottom });
                }
              } catch (err) {
                this.error("[Sort Button Error]", err);
              }
            };
            toolbar.appendChild(sortButton);

            // --- Capture (+) Button for inline board ---
            const captureBtn = this.createToolbarButton(
              "plus-circle",
              "Add task",
              ["todoist-add-task-btn"],
            );
            captureBtn.onclick = () => {
              const activeFilter = el.getAttribute("data-current-filter") || filterKey;
              void this.openAddTaskModal(activeFilter);
            };
            toolbar.appendChild(captureBtn);
            // --- End Capture (+) Button ---
            // --- Manual Sync Button ---
            const syncButton = this.createToolbarButton("refresh-cw", "Manual sync");
            syncButton.onclick = async () => {
              const currentFilter = el.getAttribute("data-current-filter") || "today";

              // If offline, keep cache and just re-render from it
              if (!navigator.onLine) {
                // if (this.settings?.enableLogs) console.warn("[Manual Sync] Offline, using cached tasks.");
                render();
                return;
              }

              // Online: refresh from server. Replace the cache only once Todoist
              // has answered, so a failed sync never empties the board.
              const resp = await this.fetchFilteredTasksFromREST(this.settings.apiKey, currentFilter);
              if (resp.source === "remote") this.upsertTasks(currentFilter, resp.results ?? []);
              render();
            };
            toolbar.appendChild(syncButton);
            // --- Queue Toggle Button ---
            const queueButton = this.createToolbarButton("focus", "Toggle queue mode");
            let queueActive = false;
            queueButton.setAttribute("aria-pressed", "false");
            queueButton.onclick = () => {
              queueActive = !queueActive;
              queueButton.setAttribute("aria-pressed", String(queueActive));
              this.updateQueueView(queueActive, el.querySelector(".list-wrapper")!);
            };
            toolbar.appendChild(queueButton);

            // --- Compact Mode Toggle Button ---
            const compactButton = this.createToolbarButton("list", "Toggle compact mode");
            compactButton.setAttribute("aria-pressed", String(el.classList.contains("compact-mode")));
            compactButton.onclick = () => {
              const currentFilterKey = el.getAttribute("data-current-filter") || filterKey;
              const next = !el.classList.contains("compact-mode");
              el.classList.toggle("compact-mode", next);
              compactButton.setAttribute("aria-pressed", String(next));
              const lw = el.querySelector(".list-wrapper");
              if (lw) (lw as HTMLElement).classList.toggle("compact-mode", next);
              this.storageRepository.setInlineCompact(persistedCompactKeyPath, currentFilterKey, next);
            };
            toolbar.appendChild(compactButton);

            // Place toolbar at the top; inline boards hide it via CSS when needed
            el.prepend(toolbar);
            // --- End Inline Sort Toolbar ---
          };
          // Use improved cache logic for loading and rendering tasks ---
          let storedTasks = this.getViewTasks(filterKey);
          if (!storedTasks.length) {
            storedTasks = this.storageRepository.loadTaskCache(filterKey);
          }
          let cachedTasks: Task[] = [];
          if (!storedTasks.length && !navigator.onLine) {
            const fallback = this.getViewTasks(filterKey);
            if (Array.isArray(fallback) && fallback.length) {
              cachedTasks = fallback;
              this.upsertTasks(filterKey, cachedTasks, { silentSidebar: true, preferExisting: true });
              renderWithSortToolbar(cachedTasks);
            }
          }


          if (storedTasks.length) {
            try {
              cachedTasks = storedTasks;
              this.dbg("📦 Cached tasks for", filterKey, ":", cachedTasks);
              if (Array.isArray(cachedTasks)) {
                this.upsertTasks(filterKey, cachedTasks, { silentSidebar: true, preferExisting: true });
                if (
                  el.classList.contains("block-language-todoist-board") ||
                  el.classList.contains("todoist-inline-board")
                ) {
                  renderWithSortToolbar(cachedTasks);
                } else {
                  this.renderTodoistBoard(
                    el,
                    `filter: ${filterKey}`,
                    { sourcePath },
                    this.settings.apiKey,
                    {
                      tasks: cachedTasks,
                      projects: this.projectCache || [],
                      labels: this.labelCache || [],
                    }
                  );
                }
              }
            } catch {
              // Ignore offline cache fallback failures and continue with live loading.
            }
          }

          if (navigator.onLine) {
            this.fetchFilteredTasksFromREST(
              this.settings.apiKey,
              parsedFilter
            )
              .then((resp) => {
                const tasks = resp?.results ?? [];
                this.dbg("🛰️ Live fetch results for", filterKey, ":", tasks);
                if (resp?.source === "remote" && Array.isArray(tasks)) {
                  this.upsertTasks(filterKey, tasks);
                  if (el.isConnected) {
                    // Always use renderWithSortToolbar for inline boards (block-language-todoist-board or todoist-inline-board)
                    if (
                      el.classList.contains("block-language-todoist-board") ||
                      el.classList.contains("todoist-inline-board")
                    ) {
                      renderWithSortToolbar(tasks);
                    } else {
                      this.renderTodoistBoard(
                        el,
                        `filter: ${filterKey}`,
                        { sourcePath },
                        this.settings.apiKey,
                        {
                          tasks,
                          projects: this.projectCache || [],
                          labels: this.labelCache || [],
                        }
                      );
                    }
                  }
                }
              })
              .catch(() => {
                // Fetch failed; the cached render above stays in place.
              });
          }
        };
      this.registerMarkdownCodeBlockProcessor("todoist-board", processTodoistBlock);

      // Skip preloadFilters and initial metadata fetch

      // this.setupDoubleTapPrevention();

      // Ensure onLayoutReady is called with the correct `this` context (fixes TS/Rollup warning):
      window.setTimeout(() => {
        void this.onLayoutReady();
      }, 1);

      // (Removed polling-based initial render block; handled in TodoistBoardView.onOpen)

      this.registerDomEvent(activeDocument, "click", this._globalClickListener);
      // Mobile: a two-finger tap opens a task's menu; a long press no longer does.
      if (Platform.isMobile) {
        installTwoFingerContextMenu({
          listen: (type, handler, options) => this.registerDomEvent(
            activeDocument,
            type as keyof DocumentEventMap,
            handler as (event: DocumentEventMap[keyof DocumentEventMap]) => void,
            options,
          ),
          findRow: (target) => (target as HTMLElement | null)?.closest?.<HTMLElement>(
            ".todoist-board .task[data-task-id]:not(.non-task-note)",
          ) ?? null,
          createMenuEvent: (x, y) => new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
          // After the gesture's trailing touch/pointer events, so none of them closes the menu.
          schedule: (callback) => {
            window.setTimeout(callback, 30);
          },
        });
      }
      // Mobile can kill a backgrounded app without unloading plugins: write batched cache changes first.
      this.registerDomEvent(activeDocument, "visibilitychange", () => {
        if (activeDocument.visibilityState === "hidden") this.taskStoreController?.flush();
      });

      // Start polling for task changes after initial rendering and setup
      this.stopTaskPolling?.();
      this.stopTaskPolling = startTaskPolling(this);
    })();
  }

  // ======================= 🏁 Auto-render Default Filter on Startup =======================
  // This block ensures the default filter's board is rendered immediately after UI is ready.
  // Inserted at the end of onload().
  // It waits for DOM elements to be present, then triggers the default filter render.
  async onLayoutReady() {
    // Wait for DOM to be ready (filter bar and board container rendered)
    // We'll use a short interval to check for elements.
    const tryRenderDefault = () => {
      const container = activeDocument.querySelector(".todoist-board.plugin-view");
      // The view already drew itself (from cache, then live): don't draw it again.
      if (container?.getAttribute("data-board-ready") === "1") return true;
      const defaultFilterRow = container?.querySelector(".filter-row[data-filter]");
      if (defaultFilterRow && container) {
        const source = defaultFilterRow.getAttribute("data-filter") || "today";
        const prev = container.getAttribute("data-current-filter");
        if (prev !== String(source)) container.setAttribute("data-current-filter", String(source));
        clearEl(container);
        (this as TodoistBoardPlugin).renderTodoistBoard(
          container as HTMLElement,
          `filter: ${String(source)}`,
          {},
          this.settings.apiKey,
          {
            tasks: this.getViewTasks(String(source)),
            sections: [],
            projects: this.projectCache,
            labels: this.labelCache
          }
        );
        activeDocument.querySelectorAll(".filter-row").forEach((el) => {
          el.classList.remove("selected");
          el.setAttribute("aria-pressed", "false");
        });
        defaultFilterRow.classList.add("selected");
        defaultFilterRow.setAttribute("aria-pressed", "true");
        return true;
      }
      return false;
    };
    // Try immediately, then poll for up to 1s.
    if (tryRenderDefault()) return;
    let tries = 0;
    // (Removed recursive setTimeout to prevent runaway retries)
    const interval = window.setInterval(() => {
      if (tryRenderDefault() || ++tries > 20) window.clearInterval(interval);
    }, 50);
  }

  private missingTokenMessage(): string {
    return "Add your Todoist API token in Settings → Todoist Board to see your tasks.";
  }

  /** Called by the settings tab after a new token is validated and saved. */
  async onApiTokenSaved(): Promise<void> {
    this.ensureRefactoredRuntime(this.settings.apiKey);
    this._ready = false;
    const metadata = await this.fetchMetadataFromSync(this.settings.apiKey);
    this.projectCache = metadata.projects || [];
    this.labelCache = metadata.labels || [];
    this.projectCacheTimestamp = Date.now();
    this.labelCacheTimestamp = Date.now();
    await this.preloadFilters();
    this.rerenderTasks();
    this.refreshAllInlineBoards();
  }

  // ======================= 🧹 Persistence & Cleanup =======================
  async savePluginData() {
    await this.saveStoredSettings();
    this.refreshAllInlineBoards();
  }

  onunload() {
    this.taskStoreController?.flush();
    this.disposeRenderScopes();
    this.activeTaskDragCancel?.();
    this.activeTaskDragCancel = null;
    this.stopTaskPolling?.();
    this.stopTaskPolling = undefined;
    this.globalEventListenersRegistered = false;
    // Remove global event listener
    activeDocument.removeEventListener("click", this._globalClickListener);
    // Failsafe: always clear drag/body locks
    activeDocument.body.classList.remove("drag-disable", "tb-scroll-lock", "tb-has-selected-task");

    // Clear dropdowns
    this.disposeToolbarMenus();
    const allDropdowns = activeDocument.querySelectorAll(".menu-dropdown-wrapper");
    allDropdowns.forEach(dropdown => dropdown.remove());

    // Remove any floating toolbars
    const toolbars = activeDocument.querySelectorAll("#mini-toolbar-wrapper");
    toolbars.forEach(toolbar => toolbar.remove());

    // Remove loading overlay
    if (this.loadingOverlay?.parentElement) {
      this.loadingOverlay.remove();
    }

    // Remove UI injected elements (e.g., .todoist-board, .todoist-plugin-ui if any)
    activeDocument.querySelectorAll('.todoist-plugin-ui').forEach(el => el.remove());

    this.closeModal();
  }

  // ======================= 🧱 Board Renderer =======================
  async render(
    container?: HTMLElement,
    source = "",
    ctx: RenderContext = {},
    apiKey = this.settings.apiKey,
    initialData?: RenderData,
  ) {
    if (!container) return;
    // --- Ensure projectMap is rebuilt from projectCache at the beginning ---
    this.projectMap.clear();
    this.projectCache.forEach((p) => this.projectMap.set(p.id, p));
    // Ensure due time is included in fetched tasks by passing as_time: true
    // no-op fetch removed to avoid extra network calls per render
    this.renderTodoistBoard(container, source, ctx, apiKey, initialData);
  }



  /**
   * Forces re-sorting and re-rendering of the task list according to the current sort option.
   */
  rerenderTasks() {
    const boards = Array.from(activeDocument.querySelectorAll<HTMLElement>(".todoist-board.plugin-view"));
    boards.forEach((container) => {
      const currentFilter = container.getAttribute("data-current-filter") || "";
      const tasks = this.getViewTasks(currentFilter);
      this.renderTodoistBoard(
        container,
        `filter: ${currentFilter}`,
        {},
        this.settings.apiKey,
        {
          tasks,
          projects: this.projectCache,
          labels: this.labelCache,
          sections: []
        }
      );
    });
  }

  renderTodoistBoard(
    container: HTMLElement,
    source = "",
    ctx: RenderContext = {},
    apiKey = this.settings.apiKey,
    initialData: RenderData = { tasks: [], sections: [], projects: [], labels: [] },
  ) {
    // If a render is in progress, queue one more pass and bail
    if (container.getAttribute("data-rendering") === "true") {
      container.setAttribute("data-render-pending", "1");
      return;
    }
    const renderToken = String(Date.now()) + ":" + Math.random().toString(36).slice(2);
    container.setAttribute("data-rendering", "true");
    container.setAttribute("data-render-token", renderToken);
    try {
      // --- Always proceed with rendering, even if same filter and task count ---
      const currentFilter = container.getAttribute("data-current-filter") || "";
      let tasks: Task[] = [];
      let projects: Project[] = [];
      // If initialData provided, prefer its projects; else use this.projectCache
      if (initialData && Array.isArray(initialData.projects)) {
        projects = initialData.projects;
      } else if (Array.isArray(this.projectCache)) {
        projects = this.projectCache;
      }
      // If projectMap is empty, try to load from cached metadata as fallback ---
      if (this.projectMap.size === 0) {
        const cachedProjects = this.storage.loadMetadata().projects;
        if (Array.isArray(cachedProjects) && cachedProjects.length) {
          this.projectCache = cachedProjects;
          this.projectMap.clear();
          for (const project of cachedProjects) {
            this.projectMap.set(String(project.id), project);
          }
        }
      }
      // Update projectMap before rendering ---
      this.projectMap.clear();
      for (const project of projects) {
        this.projectMap.set(String(project.id), project);
      }
      // Use tasks from initialData, not from persisted cache ---
      // Do NOT sort the tasks, preserve the order as passed in
      const taskList = initialData.tasks || [];
      // Fallback to persisted task cache if needed ---
      if ((!Array.isArray(taskList) || taskList.length === 0) && currentFilter) {
        let fallback = this.getViewTasks(currentFilter);
        if (!fallback.length) {
          fallback = this.storageRepository.loadTaskCache(currentFilter);
        }
        // merge cache non-destructively into the store
        this.upsertTasks(currentFilter, Array.isArray(fallback) ? fallback : [], { silentSidebar: true, preferExisting: true });
        // always render from the authoritative store
        tasks = this.getViewTasks(currentFilter);
      } else {
        tasks = [...taskList];
      }
      clearEl(container);
      const currentKey = `${currentFilter}:${tasks?.length || 0}`;
      container.setAttribute("data-prev-render-key", currentKey);

      // Sync in-memory cache with current tasks
      this.upsertTasks(currentFilter, tasks, { silentSidebar: true });
      // If no tasks or not an array, skip render and warn
      if (!tasks || !Array.isArray(tasks)) {
        return;
      }

      if (this.loadingOverlay) {
        this.loadingOverlay.classList.add("is-visible");
      }

      try {
        container.dataset.sortMode = this.getSortMode(currentFilter);
        this.setupContainer(container);
        if (container.classList.contains("plugin-view")) {
          container.classList.toggle("compact-mode", this.compactMode);
        }
        // 🧪 Log compact mode application
        // // if (this.settings?.enableLogs) console.log("🧪 Compact mode applied?", this.compactMode, "→ container:", container, "→ has class?", container.classList.contains("compact-mode"));
        const filterOptions = this.getFilterOptions();
        const rawSource = source;
        const hideToolbar = /\btoolbar:\s*false\b/i.test(rawSource);
        source = this.getSourceOrDefault(rawSource, filterOptions);

        // Insert reading mode class logic after root .todoist-board element is created
        const todoistBoardEl = container;
        // Add class to handle reading mode layout
        if (container.closest(".markdown-reading-view")) {
          todoistBoardEl.classList.add("reading-mode");
        }

        const { toolbar, listWrapper } = this.createLayout(container);
        // Only apply compact to the sidebar's list wrapper
        {
          const isSidebar = container.classList.contains("plugin-view");
          if (isSidebar) listWrapper.classList.toggle("compact-mode", this.compactMode);
        }
        // Hide the entire toolbar for inline boards (markdown blocks / reading mode)
        const inlineBoard = container.classList.contains("block-language-todoist-board") || !!container.closest(".markdown-reading-view");
        if (inlineBoard) {
          window.requestAnimationFrame(() => {
            toolbar.classList.add("tb-hidden");
          });
        }
        const skipToolbar = hideToolbar || inlineBoard;
        if (skipToolbar) {
          toolbar.classList.add("hide-toolbar", "tb-hidden");
        } else {
          this.renderToolbar(toolbar, filterOptions, source, container, ctx, apiKey, listWrapper);
        }

        // --- sort for plugin view and render via centralized helper ---
        const filterKey = currentFilter;
        container.dataset.sortMode = this.getSortMode(filterKey);
        const baseForView = Array.isArray(tasks) ? tasks.slice() : [];
        const { mode, viewTasks, projects: projectsForRender, labels: labelsForRender } = this.buildRenderInput(baseForView, container, filterKey);

        void this.renderTaskList(listWrapper, source, apiKey, { tasks: viewTasks, projects: projectsForRender, labels: labelsForRender });

        // Keep DOM order and task decorations in sync with the render input.
        try {
          if (mode !== "Manual") {
            markTaskHierarchyClasses(listWrapper, viewTasks, this.taskStore);
          }
          populateLabelPillText(listWrapper, viewTasks, this.labelCache);
          const hidden = this.storageRepository.getHiddenSet();
          const nodes = Array.from(listWrapper.querySelectorAll<HTMLElement>("[data-task-id]"));
          nodes.forEach((node) => {
            const id = String(node.dataset.taskId || "");
            if (!id) return;
            applyDimClass(node, hidden.has(id));
          });
        } catch {
          // Ignore dim-state failures; task rendering should still complete.
        }

        // Fetch metadata in background if stale, then re-render
        const now = Date.now();
        const metadataCacheTTL = 5 * 60 * 1000;
        const metadataFresh = this.projectCache && (now - this.projectCacheTimestamp < metadataCacheTTL);

        if (!metadataFresh) {
          void this.fetchMetadataFromSync(apiKey).then(metadata => {
            this.projectCache = metadata.projects;
            this.labelCache = metadata.labels;
            this.projectCacheTimestamp = now;
            this.labelCacheTimestamp = now;

            // Inline boards keep their own sort & render
            if (container.classList.contains("todoist-inline-board")) {
              container.dispatchEvent(new CustomEvent("todoist-inline-refresh", { bubbles: true }));
            } else {
              this.renderTodoistBoard(container, source, ctx, apiKey);
            }
          });
        }

        this.setupGlobalEventListeners();

      } finally {
        if (this.loadingOverlay) {
          this.loadingOverlay.classList.remove("is-visible");
        }
      }
    } finally {
      const still = container.getAttribute("data-render-token");
      if (still === renderToken) {
        container.removeAttribute("data-rendering");
        container.removeAttribute("data-render-token");
        // If a rerender was requested while we were busy, run it now
        if (container.getAttribute("data-render-pending") === "1") {
          container.removeAttribute("data-render-pending");
          queueMicrotask(() => this.renderTodoistBoard(container, source, ctx, apiKey));
        }
      }
    }
  }

  private setupContainer(container: HTMLElement) {
    container.classList.add("todoist-board");
    container.onpointerup = () => {
      window.getSelection()?.removeAllRanges();
    };

    if (this.loadingOverlay && !container.contains(this.loadingOverlay)) {
      container.appendChild(this.loadingOverlay);
    }
    // Ensure compact mode class is toggled according to this.compactMode
    container.classList.toggle("compact-mode", this.compactMode);
  }

  private createLayout(container: HTMLElement) {
    container.empty();

    const listToolbar = activeDocument.adoptNode(createDiv());
    listToolbar.className = "list-toolbar";
    container.appendChild(listToolbar);
    if (container.classList.contains("block-language-todoist-board") || container.closest(".markdown-reading-view")) {
      listToolbar.classList.add("tb-hidden");
    }

    const listView = activeDocument.adoptNode(createDiv());
    listView.classList.add("list-view");

    const listWrapper = activeDocument.adoptNode(createDiv());
    listWrapper.className = "list-wrapper";
    listWrapper.classList.toggle("compact-mode", this.compactMode);
    listView.appendChild(listWrapper);
    container.appendChild(listView);

    return { toolbar: listToolbar, listWrapper };
  }

  private getFilterOptions(): Filter[] {
    // If you want to use the dynamically generated default filters, insert logic here.
    // However, this method is for returning the filter *list* for the toolbar, which is from settings.
    return (this.settings.filters && this.settings.filters.length > 0)
      ? this.settings.filters
      : DEFAULT_SETTINGS.filters!;
  }

  private getSourceOrDefault(source: string, filterOptions: Filter[]) {
    return sourceOrDefault(source, filterOptions);
  }

  // ======================= 🛠️ Toolbar Rendering =======================
  private renderToolbar(
    toolbar: HTMLElement,
    filterOptions: Filter[],
    source: string,
    container: HTMLElement,
    ctx: RenderContext,
    apiKey: string,
    listWrapper: HTMLElement
  ) {
    // Outer wrapper for the filter row
    const filterWrapper = activeDocument.adoptNode(createDiv({ cls: "filter-row-wrapper" }));

    // Ensure filterBar is created with the proper class
    const filterBar = activeDocument.adoptNode(createDiv({ cls: "filter-bar" }));
    filterBar.setAttribute("role", "group");
    filterBar.setAttribute("aria-label", "Todoist filters");

    // Find the current selected filter index (from state or from source)
    let initialIndex = 0;
    const matchIdx = filterOptions.findIndex(opt => source.trim() === `filter: ${opt.filter}`);
    if (matchIdx !== -1) {
      initialIndex = matchIdx;
    } else {
      const defaultIdx = filterOptions.findIndex((f) => f.isDefault);
      if (defaultIdx !== -1) initialIndex = defaultIdx;
    }
    selectedFilterIndex = initialIndex;

    // Render all .filter-row elements (buttons)
    filterOptions.forEach((opt, idx) => {
      const filterRow = activeDocument.adoptNode(createEl("button"));
      filterRow.type = "button";
      filterRow.className = "filter-row";
      filterRow.setAttribute("aria-label", String(opt.title || opt.filter));
      filterRow.setAttribute("aria-pressed", String(idx === selectedFilterIndex));
      clearEl(filterRow);

      const iconSpan = filterRow.createSpan({ cls: "filter-icon" });
      // If you have an icon name on the option, use it; else fall back.
      try {
        setIcon(iconSpan, String(opt.icon ?? "filter"));
      } catch {
        iconSpan.textContent = "";
      }

      filterRow.createSpan({ cls: "filter-title", text: String(opt.title ?? "") });
      filterRow.setAttribute("data-filter", opt.filter);
      const iconEl = filterRow.querySelector(".filter-icon") as HTMLElement;
      setIcon(iconEl, opt.icon || "star");
      // --- Begin updated badge code with background and count layering ---
      const badge = activeDocument.adoptNode(createSpan());
      badge.className = "filter-badge";

      const badgeBg = activeDocument.adoptNode(createSpan());
      badgeBg.className = "filter-badge-bg";

	      const badgeCount = activeDocument.adoptNode(createSpan());
	      badgeCount.className = "filter-badge-count";
		      const filterCount = this.taskStoreController.getCount(String(opt.filter));
	      badgeCount.textContent = this.formatFilterCount(filterCount, this.hasMoreTasks(String(opt.filter)));

      badge.appendChild(badgeBg);
      badge.appendChild(badgeCount);
      // Assign the background color to the icon container instead
      if (opt.color) {
        filterRow.setCssProps({ "--badge-bg": opt.color, "--filter-icon-color": opt.color });
        badge.setCssProps({ "--badge-color": "white" });
      }
      if (iconEl) iconEl.appendChild(badge);
      // --- End badge code ---
      badge.style.display = this.settings.showTabBadges !== false && idx === selectedFilterIndex ? "" : "none";
      if (idx === selectedFilterIndex) {
        filterRow.classList.add("selected");
      }
      // Use addEventListener for click, with event handling for reading/live preview ---
      filterRow.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();

        // Clear selected class from all
        container.querySelectorAll(".filter-row").forEach((el) => {
          el.classList.remove("selected");
          el.setAttribute("aria-pressed", "false");
        });

        // Mark this one selected
        filterRow.classList.add("selected");
        filterRow.setAttribute("aria-pressed", "true");
        this.updateVisibleFilterBadges(container);

        // Update data-current-filter attribute and always force a re-render, even if the same filter is clicked again
        const todoistBoardEl = container.closest<HTMLElement>(".todoist-board.plugin-view");
        if (todoistBoardEl) {
          todoistBoardEl.setAttribute("data-current-filter", String(opt.filter));
          this.showFilterLoading(todoistBoardEl, String(opt.filter), this.taskStoreController.getCount(String(opt.filter)));
          void this.handleFilterClick(opt, todoistBoardEl, ctx, this.settings.apiKey);
        }
      });
      filterBar.appendChild(filterRow);
    });

    // Queue mode lives in the menu, so the toolbar fits narrow phone sidebars.
    const settingsRefreshWrapper = this.createSettingsRefreshButtons(container, source, ctx, apiKey, listWrapper);

    // --- Wrap the filterBar with filterWrapper ---
    filterWrapper.appendChild(filterBar);

    // Sort button (adding a task is the floating + at the bottom-right of the pane).
    const currentFilterKey = container.getAttribute("data-current-filter") || "";
    const sortBtn = this.createToolbarButton(
      "arrow-up-down",
      `Sort and group tasks (${SORT_MODE_LABELS[this.getSortMode(currentFilterKey)].toLowerCase()})`,
      ["sort-btn"],
    );
    sortBtn.setAttribute("aria-haspopup", "menu");
    sortBtn.onclick = (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.openSortMenu(container, sortBtn);
    };

    const actionsWrapper = activeDocument.adoptNode(createDiv({ cls: "toolbar-actions" }));
    actionsWrapper.appendChild(sortBtn);
    actionsWrapper.appendChild(settingsRefreshWrapper);

    toolbar.appendChild(filterWrapper);
    toolbar.appendChild(actionsWrapper);
  }
  // ======================= ✏️ Async Edit Modal (instant open, lazy hydrate) =======================
  /**
   * Move a task to a new project/section/parent using the official REST endpoint.
   * Used as a fallback if SDK moveTasks is unavailable or fails.
   */
  private async moveTaskREST(taskId: string, payload: { project_id?: string | null; section_id?: string | null; parent_id?: string | null; }) {
    this.ensureRefactoredRuntime(this.settings.apiKey);
    return this.taskActions.moveTaskREST(taskId, payload);
  }
  private activeTaskModal: TaskSheetModal | null = null;

  private closeModal() {
    if (this.activeTaskModal) {
      this.activeTaskModal.close();
      this.activeTaskModal = null;
    }
  }

  private openAddTaskModalPreferences() {
    this.closeModal();
    this.settingsTab?.openPreferencesAddTaskModalSection();

    const appWithSettings = this.app as typeof this.app & {
      setting?: {
        open?: () => void;
        openTabById?: (id: string) => void;
      };
    };
    appWithSettings.setting?.open?.();
    appWithSettings.setting?.openTabById?.(this.manifest.id);

    window.setTimeout(() => {
      this.settingsTab?.openPreferencesAddTaskModalSection();
    }, 80);
  }

  private confirmDeleteTask(): Promise<boolean> {
    return new Promise((resolve) => {
      const modal = new Modal(this.app);
      let settled = false;
      const closeWith = (value: boolean) => {
        settled = true;
        resolve(value);
        modal.close();
      };

      modal.containerEl.classList.add("todoist-confirm-modal");
      modal.setTitle("Delete task?");
      modal.contentEl.createEl("p", {
        text: "This action cannot be undone.",
        cls: "todoist-confirm-message",
      });

      const actions = modal.contentEl.createDiv({ cls: "todoist-confirm-actions" });
      const cancelButton = actions.createEl("button", { text: "Cancel", cls: "todoist-confirm-cancel" });
      const deleteButton = actions.createEl("button", { text: "Delete", cls: "todoist-confirm-delete" });
      cancelButton.onclick = () => closeWith(false);
      deleteButton.onclick = () => closeWith(true);

      modal.onClose = () => {
        clearEl(modal.contentEl);
        if (!settled) resolve(false);
      };
      modal.open();
    });
  }

  public async openEditTaskModalAsync(taskOrId: string | { id: string }, row?: HTMLElement, filters?: string[]) {
    this.ensureRefactoredRuntime(this.settings.apiKey);
    const taskId = typeof taskOrId === "string" ? taskOrId : String(taskOrId?.id);

    const modal = new TaskSheetModal(this.app, {
      title: "Edit task",
      fields: {},
      submitLabel: "Save",
      projects: [],
      labels: [],
      submitInBackground: true,
      onSubmit: async () => { },
    });
    this.activeTaskModal = modal;
    modal.open();
    modal.setLoading("Edit task");

    // Phase 2: hydrate without blocking first paint
    queueMicrotask(() => {
      void (async () => {
      let task = this.taskStore[String(taskId)];

      // background refresh (don’t await)
      const refresh = (async () => {
        try {
          const live = await this.taskActions.getTask(taskId);
          if (live && live.id) {
            // Use live copy for modal fields, but do not overwrite store here to avoid clobbering edits
            task = live;
          }
        } catch {
          // Ignore live-refresh failures and keep the cached task in the modal.
        }
      })();

      if (!task) {
        await refresh;
        if (!task) {
          new Notice("Could not load task");
          modal.close();
          return;
        }
      }

      // The snapshot the form was built from: every diff below is against it,
      // even if the live copy arrives later.
      const baseTask = task;
      const fields = {
        title: String(baseTask?.content ?? ""),
        description: String(baseTask?.description ?? ""),
        ...getTaskDateFields(baseTask, getZone(this.settings)),
        deadline: String(baseTask?.deadline?.date ?? ""),
        priority: Number(baseTask?.priority ?? 1) || 1,
        projectId: String(baseTask?.projectId ?? ""),
        sectionId: String(baseTask?.sectionId ?? ""),
        // Normalize labels to names; the API expects label NAMES (not ids)
        labels: (() => {
          const raw = baseTask?.labels;
          if (!Array.isArray(raw)) return [] as string[];
          return raw.map((lab) => {
            if (typeof lab === "string") return lab; // already a name
            const hit = (this.labelCache || []).find((l) => String(l.id) === String(lab) || String(l.name) === String(lab));
            return String(hit?.name ?? lab);
          });
        })()
      };

      modal.setForm({
        fields,
        submitLabel: "Save",
        projects: this.projectCache,
        sections: this.loadSections(),
        labels: this.labelCache,
        onSubmit: async (data) => {
          const id = String(taskId);
          let saved = false;

          try {
            // 1) Move first if the user picked another project or section (server truth).
            //    Todoist moves to a section by section_id, or to a project's top level by project_id.
            const targetProjectId = String(data.projectId || "").trim();
            const targetSectionId = String(data.sectionId || "").trim();
            const projectChanged = Boolean(targetProjectId) && targetProjectId !== fields.projectId.trim();
            const sectionChanged = targetSectionId !== fields.sectionId.trim();
            if (projectChanged || sectionChanged) {
              const moved = await this.taskActions.moveTaskREST(id, targetSectionId
                ? { section_id: targetSectionId }
                : { project_id: targetProjectId || fields.projectId });
              if (this.taskStore[id] ?? baseTask) {
                this.taskStoreController.updateTask(id, {
                  projectId: String(moved?.projectId ?? (targetProjectId || fields.projectId)),
                  sectionId: moved ? moved.sectionId ?? null : targetSectionId || null,
                  ...(moved ? { parentId: moved.parentId ?? null } : {}),
                });
                this.syncTaskStoreRefs();
              }
              if (targetProjectId) await this.ensureProjectCached(targetProjectId);
            }

            // 2) Send only the fields the user changed, so edits made elsewhere
            //    (e.g. in the Todoist app while this was open) are not overwritten.
            const update: Record<string, unknown> = {
              ...buildTaskDueUpdate(baseTask, fields, data, getZone(this.settings)),
            };
            const ruleChanged = data.repeats.trim() !== fields.repeats.trim() && Boolean(data.repeats.trim());
            // The modal trims what it submits; compare against the trimmed originals.
            if (data.title !== fields.title.trim()) update.content = data.title;
            if (data.description !== fields.description.trim()) update.description = data.description;
            if ((data.deadline || "") !== (fields.deadline || "")) update.deadlineDate = data.deadline || null;
            const priority = Number(data.priority) || 1;
            if (priority !== fields.priority) update.priority = priority;
            const nextLabels = Array.isArray(data.labels) ? data.labels : [];
            if ([...nextLabels].sort().join("\n") !== [...fields.labels].sort().join("\n")) update.labels = nextLabels;
            if (Object.keys(update).length) {
              try {
                await this.taskActions.updateTask(id, update);
              } catch (error) {
                const lang = ruleChanged && isTodoistInputRejection(error) ? obsidianDueLang() : null;
                if (!lang) throw error;
                await this.taskActions.updateTask(id, {
                  ...update,
                  ...buildTaskDueUpdate(baseTask, fields, data, getZone(this.settings), lang),
                });
              }
            }
            saved = true;
          } catch (error) {
            const repeatChanged = Boolean(data.repeats.trim()) && data.repeats.trim() !== fields.repeats.trim();
            if (repeatChanged && isTodoistInputRejection(error)) {
              throw new TaskModalFieldError("repeats", "Todoist couldn’t understand that repeat.");
            }
            new Notice("Update failed");
            throw error;
          }

          // 3) The save succeeded. Refreshing the view is best-effort: a failure
          //    here must not reopen the modal and invite a duplicate save.
          if (saved) {
            try {
              const fresh = await this.taskActions.getTask(id);
              if (fresh?.id) {
                if (this.taskStore[id]) this.taskStoreController.updateTask(id, fresh);
                else this.taskStore[id] = fresh;
                this.syncTaskStoreRefs();
              }
            } catch {
              // Keep the local copy; the background refresh below catches up.
            }
            this.renderSidebarBoardsFromStore();
            this.refreshAllInlineBoards();
            void this.refreshVisibleBoards();
          }
        },
      });
      window.requestAnimationFrame(() => modal.focusTitle(true));

      await refresh;
      })();
    });
  }

  /** Sections of all projects, from the metadata cache (for the project picker). */
  private loadSections(): GetSectionsResponse[] {
    try {
      this.ensureRefactoredRuntime();
      const sections = this.storage?.loadMetadata().sections;
      return Array.isArray(sections) ? sections : [];
    } catch {
      return []; // no cache yet: the picker simply shows projects only
    }
  }

  /** Make sure a project is in the caches (prevents a blank project pill after a move). */
  private async ensureProjectCached(projectId: string) {
    if (!projectId || this.projectMap.has(projectId)) return;
    try {
      const dest = await this.taskActions.getProject(projectId);
      if (!dest) return;
      if (!Array.isArray(this.projectCache)) this.projectCache = [];
      const idx = this.projectCache.findIndex((p) => String(p.id) === String(dest.id));
      if (idx >= 0) this.projectCache[idx] = dest;
      else this.projectCache.push(dest);
      this.projectMap.set(String(dest.id), dest);
    } catch {
      // Ignore destination metadata failures; the task move can still succeed.
    }
  }

  // --- Add Task Modal ---
  async openAddTaskModal(filter?: string, description = "") {
    this.ensureRefactoredRuntime(this.settings.apiKey);
    // Todoist flags the inbox; its name is localised ("Eingang", "Boîte de réception"…).
    const inboxId = this.projectCache?.find((p) => p.isInboxProject === true)?.id
      ?? this.projectCache?.find((p) => p.name.trim().toLocaleLowerCase() === "inbox")?.id;
    const buildFields = (projects: Project[], labels: Label[]) => {
      const filterDefaults = filter
        ? getAddTaskDefaultsFromFilter(filter, projects, labels, getZone(this.settings))
        : {};
      const defaultInboxId = projects.find((project) =>
        project.isInboxProject === true || project.name.trim().toLocaleLowerCase() === "inbox",
      )?.id || inboxId;
      return {
        title: "",
        description,
        due: filterDefaults.due || "",
        repeats: "",
        deadline: "",
        priority: filterDefaults.priority ?? 1,
        projectId: filterDefaults.projectId || defaultInboxId || undefined,
        labels: filterDefaults.labels || [],
      };
    };

    const modal = new TaskSheetModal(this.app, {
      title: "Add task",
      fields: buildFields(this.projectCache, this.labelCache),
      submitLabel: "Add task",
      projects: this.projectCache,
      sections: this.loadSections(),
      labels: this.labelCache,
      submitInBackground: true,
      visibleFields: this.settings.addTaskModal,
      onOpenSettings: () => this.openAddTaskModalPreferences(),
      onSubmit: async ({ title, description, due, repeats, deadline, priority, projectId, sectionId, labels }) => {
        const send = (lang?: string) => this.taskActions.addTask({
          content: title,
          description,
          projectId: projectId || inboxId,
          ...(sectionId ? { sectionId } : {}),
          ...buildAddTaskDue(due, repeats, lang),
          ...(deadline ? { deadlineDate: deadline } : {}),
          priority: Number(priority) || 1,
          ...(labels && labels.length > 0 ? { labels } : {})
        });
        try {
          try {
            await send();
          } catch (error) {
            // Todoist reads repeat rules as English by default. If that was
            // rejected, try once in Obsidian's language (e.g. "jeden Montag").
            const lang = repeats.trim() && isTodoistInputRejection(error) ? obsidianDueLang() : null;
            if (!lang) throw error;
            await send(lang);
          }
        } catch (error) {
          if (repeats.trim() && isTodoistInputRejection(error)) {
            throw new TaskModalFieldError("repeats", "Todoist couldn’t understand that repeat.");
          }
          new Notice("Could not add task");
          throw error;
        }
        try {
          await this.refreshVisibleBoards();
        } catch {
          new Notice("Task added. Refresh the board to see it.");
        }
      },
    });
    this.activeTaskModal = modal;
    modal.open();
    window.setTimeout(() => modal.focusTitle(), 10);

    // Defer dropdown/label population for async data after modal is visible
    if (!Array.isArray(this.projectCache) || !this.projectCache.length || !Array.isArray(this.labelCache) || !this.labelCache.length) {
      window.setTimeout(() => {
        void this.fetchMetadataFromSync(this.settings.apiKey).then(metadata => {
          const rawProjects = metadata.projects;
          this.projectCache = Array.isArray(rawProjects) ? rawProjects : [];
          if (!Array.isArray(this.projectCache)) this.projectCache = [];

          const rawLabels = metadata.labels;
          this.labelCache = Array.isArray(rawLabels) ? rawLabels : [];

          this.projectCacheTimestamp = Date.now();
          this.labelCacheTimestamp = Date.now();

          modal.setForm({
            projects: this.projectCache,
            sections: this.loadSections(),
            labels: this.labelCache,
            visibleFields: this.settings.addTaskModal,
            fields: buildFields(this.projectCache, this.labelCache),
          }, { preserveInput: true });
        }).catch(() => {
          new Notice("Could not load projects and labels");
        });
      }, 10);
    }
  }



  // The createFilterGroup function is now unused in the new filter bar implementation.

  // ======================= 🔄 Filter Click Handling =======================
  private async handleFilterClick(opt: Filter, container: HTMLElement, ctx: RenderContext, apiKey: string) {
    // --- Render token logic to ensure only latest filter click is processed ---
    const renderToken = Date.now().toString();
    this.currentRenderToken = renderToken;
    const confirmedFilter = String(opt.filter);
    container.setAttribute("data-current-filter", confirmedFilter);
    // --- Always trigger a full re-render, even if filter unchanged and task count same ---
    let localTasks = this.getViewTasks(confirmedFilter);
    if (!localTasks.length) {
      localTasks = this.storageRepository.loadTaskCache(confirmedFilter);
      if (localTasks.length) {
        this.upsertTasks(confirmedFilter, localTasks, { silentSidebar: true, preferExisting: true });
      }
    }
    if (Array.isArray(localTasks) && localTasks.length > 0) {
      this.renderTodoistBoard(container, `filter: ${confirmedFilter}`, ctx, apiKey, {
        tasks: localTasks,
        sections: [],
        projects: this.projectCache || [],
        labels: this.labelCache || []
      });
      this.showFilterLoading(container, confirmedFilter, localTasks.length);
    } else {
      this.showFilterLoading(container, confirmedFilter, 0);
    }

    // Immediately call the manual sync logic (force refresh)
    // --- Use parser for string filters, with timezone support ---
    const tasksResponse = await this.fetchFilteredTasksFromREST(apiKey, confirmedFilter);
    const isRemote = tasksResponse.source === "remote";
    const tasks = tasksResponse.results;
    // --- Guarded block: check for stale render or filter switch ---
    if (
      this.currentRenderToken !== renderToken ||
      container.getAttribute("data-current-filter") !== confirmedFilter
    ) {
      return;
    }

    const freshTasks = Array.isArray(tasks) ? tasks : [];
    if (isRemote) this.upsertTasks(confirmedFilter, freshTasks, { silentSidebar: true });
    this.updateFilterBadge(container, confirmedFilter, freshTasks.length, Boolean(tasksResponse?.nextCursor));

    this.renderTodoistBoard(container, `filter: ${confirmedFilter}`, ctx, apiKey, {
      tasks: freshTasks.length > 0 ? freshTasks : this.getViewTasks(confirmedFilter),
      sections: [],
      projects: this.projectCache || [],
      labels: this.labelCache || []
    });
    this.hideFilterLoading(container, confirmedFilter);

    // Switching tabs must not refetch every project/section/label each time.
    await this.refreshMetadataIfStale(apiKey);
  }

  private createToolbarButton(icon: string, label: string, classNames: string[] = []): HTMLButtonElement {
    const button = activeDocument.adoptNode(createEl("button"));
    button.type = "button";
    button.classList.add("tb-toolbar-button", ...classNames);
    button.setAttribute("aria-label", label);
    setIcon(button, icon);
    return button;
  }

  private createSettingsRefreshButtons(
    container: HTMLElement,
    source: string,
    ctx: RenderContext,
    apiKey: string,
    listWrapper: HTMLElement,
  ) {
    // The dropdown lives on <body> to escape clipping, so it outlives the board's
    // DOM. Drop the previous one for this board (and any for closed boards).
    this.disposeToolbarMenus(container);
    // Create a hamburger menu button
    const menuBtn = this.createToolbarButton("menu", "Menu");
    menuBtn.setAttribute("aria-haspopup", "menu");
    menuBtn.setAttribute("aria-expanded", "false");

    // Create dropdown
    const menuDropdown = activeDocument.adoptNode(createDiv());
    menuDropdown.className = "todoist-board-menu menu-dropdown hidden";
    const closeMenu = () => {
      menuDropdown.classList.add("hidden");
      menuBtn.setAttribute("aria-expanded", "false");
    };

    // Settings option
    const settingsOption = activeDocument.adoptNode(createDiv());
    // Insert icon span before text
    const settingsIcon = activeDocument.adoptNode(createSpan());
    setIcon(settingsIcon, "settings");
    settingsIcon.addClass("toolbar-icon");
    settingsOption.appendChild(settingsIcon);
    settingsOption.className = "menu-dropdown-item";
    settingsOption.onclick = () => {
      closeMenu();
      this.openSettingsModal();
    };
    // Use append() instead of textContent to avoid overwriting icon
    settingsOption.append("Settings");

    // Manual Sync option
    const syncOption = activeDocument.adoptNode(createDiv());
    // Insert icon span before text
    const syncIcon = activeDocument.adoptNode(createSpan());
    setIcon(syncIcon, "refresh-cw");
    syncIcon.addClass("toolbar-icon");
    syncOption.appendChild(syncIcon);
    syncOption.className = "menu-dropdown-item";
    syncOption.onclick = async () => {
      closeMenu();
      // Manual Sync: Clear cache for the current filter, clear list view, trigger fresh render from API
      const currentFilter = container.getAttribute("data-current-filter") || "";
      // Keep the cache until Todoist answers; a failed sync must not empty the board.
      // Find the list wrapper inside the container
      const listWrapper = container.querySelector(".list-wrapper") as HTMLElement;
      if (listWrapper) {
        const tasksResponse = await this.fetchFilteredTasksFromREST(this.settings.apiKey, currentFilter);
        const isRemote = tasksResponse.source === "remote";
        const tasks = tasksResponse.results;
        // --- Fetch and update project/label metadata as part of manual sync ---
        const metadata = await this.fetchMetadataFromSync(this.settings.apiKey);
        this.projectCache = metadata.projects;
        this.labelCache = metadata.labels;
        this.projectCacheTimestamp = Date.now();
        this.labelCacheTimestamp = Date.now();
        // ---
        const freshTasks = Array.isArray(tasks) ? tasks : [];
        if (isRemote) this.upsertTasks(currentFilter, freshTasks, { silentSidebar: true });
        clearEl(listWrapper);
        const badge = activeDocument.querySelector(`.filter-row[data-filter="${currentFilter}"] .filter-badge-count`);
        if (badge) {
          badge.textContent = this.formatFilterCount(
            freshTasks.length,
            Boolean(tasksResponse?.nextCursor),
          );
        }

        const projects = this.projectCache || [];
        const labels = this.labelCache || [];

        void this.renderTaskList(listWrapper, `filter: ${currentFilter}`, this.settings.apiKey, {
          tasks: freshTasks,
          projects,
          labels
        });
      } else {
        // Also refresh metadata if not using a listWrapper
        const metadata = await this.fetchMetadataFromSync(this.settings.apiKey);
        this.projectCache = metadata.projects;
        this.labelCache = metadata.labels;
        this.projectCacheTimestamp = Date.now();
        this.labelCacheTimestamp = Date.now();
        const currentFilterStr = `filter: ${currentFilter}`;
        this.renderTodoistBoard(container, currentFilterStr, { source: currentFilterStr }, this.settings.apiKey);
      }
    };
    // Use append() instead of textContent to avoid overwriting icon
    syncOption.append("Manual sync");

    menuDropdown.appendChild(settingsOption);
    menuDropdown.appendChild(syncOption);

    const divider = activeDocument.adoptNode(createDiv());
    divider.className = "menu-divider";
    menuDropdown.appendChild(divider);

    const compactOption = activeDocument.adoptNode(createDiv());
    compactOption.className = "menu-dropdown-item";
    const compactIcon = activeDocument.adoptNode(createSpan());
    setIcon(compactIcon, "align-justify");
    compactIcon.addClass("toolbar-icon");
    compactOption.appendChild(compactIcon);
    // Set the initial label based on this.compactMode
    compactOption.textContent = this.compactMode ? "Show Details" : "Compact Mode";
    compactOption.prepend(compactIcon);

    compactOption.onclick = () => {
      this.compactMode = !this.compactMode;
      this.settings.compactMode = this.compactMode;
      void this.savePluginData();

      // Sidebar compact mode only; inline boards keep their own per-note setting.
      const currentBoard = container.querySelector(".list-wrapper");
      if (currentBoard) {
        currentBoard.classList.toggle("compact-mode", this.compactMode);
        const currentFilter = container.getAttribute("data-current-filter") || "";
        let cachedTasks = this.getViewTasks(currentFilter);
        if (!cachedTasks.length) {
          cachedTasks = this.storageRepository.loadTaskCache(currentFilter);
        }
        clearEl(container);
        this.renderTodoistBoard(container, `filter: ${currentFilter}`, {}, this.settings.apiKey, {
          tasks: cachedTasks,
          projects: this.projectCache,
          labels: this.labelCache,
          sections: []
        });
      }

      compactOption.textContent = this.compactMode ? "Show Details" : "Compact Mode";
      compactOption.prepend(compactIcon);

      closeMenu();
    };

    menuDropdown.appendChild(compactOption);

    // Queue mode: dim every task but the first, to work through the list one at a time.
    let queueActive = false;
    const queueOption = activeDocument.adoptNode(createDiv());
    queueOption.className = "menu-dropdown-item";
    queueOption.setAttribute("role", "menuitemcheckbox");
    const queueIcon = activeDocument.adoptNode(createSpan());
    setIcon(queueIcon, "focus");
    queueIcon.addClass("toolbar-icon");
    const setQueueLabel = () => {
      queueOption.textContent = queueActive ? "Exit queue mode" : "Queue mode";
      queueOption.prepend(queueIcon);
      queueOption.setAttribute("aria-checked", String(queueActive));
    };
    setQueueLabel();
    queueOption.onclick = () => {
      queueActive = !queueActive;
      this.updateQueueView(queueActive, listWrapper);
      setQueueLabel();
      closeMenu();
    };
    menuDropdown.appendChild(queueOption);

    // Wrap menuDropdown in a menu-dropdown-wrapper to prevent clipping ---
    const menuDropdownWrapper = activeDocument.adoptNode(createDiv());
    menuDropdownWrapper.className = "todoist-board-menu-wrapper menu-dropdown-wrapper";
    menuDropdownWrapper.appendChild(menuDropdown);

    // --- Move menuDropdownWrapper outside settingsRefreshWrapper and append to body ---
    // We'll store a reference for event handling.
    activeDocument.body.appendChild(menuDropdownWrapper);

    // --- By default, hide the dropdown ---
    menuDropdown.classList.add("hidden");

    // Toggle dropdown on menu button click, position absolutely below the button
    menuBtn.onclick = (e) => {
      e.stopPropagation();
      const rect = menuBtn.getBoundingClientRect();
      menuDropdownWrapper.addClass("menu-dropdown-wrapper");
      menuDropdownWrapper.style.top = `${rect.bottom + window.scrollY}px`;
      menuDropdownWrapper.style.left = `${rect.left + window.scrollX}px`;
      menuDropdown.classList.toggle("hidden");
      menuBtn.setAttribute("aria-expanded", String(!menuDropdown.classList.contains("hidden")));
    };

    // Hide dropdown on outside click
    const ownerDocument = menuDropdownWrapper.ownerDocument;
    const onOutsideClick = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      // Ignore clicks in the file explorer area
      if (t && t.closest(".workspace-split.mod-left-split")) return;
      if (!menuDropdown.classList.contains("hidden")) {
        closeMenu();
      }
    };
    ownerDocument.addEventListener("click", onOutsideClick);
    this.toolbarMenus.set(container, () => {
      ownerDocument.removeEventListener("click", onOutsideClick);
      menuDropdownWrapper.remove();
    });

    // Prevent click inside dropdown from closing it
    menuDropdown.addEventListener("click", (e) => {
      e.stopPropagation();
    });

    // --- Only the menuBtn is inside the wrapper now ---
    const settingsRefreshWrapper = activeDocument.adoptNode(createDiv());
    settingsRefreshWrapper.className = "settings-refresh-wrapper";
    settingsRefreshWrapper.appendChild(menuBtn);
    // menuDropdownWrapper is now outside, not appended here

    // Use the container argument instead of querying for .todoist-board
    // Find and replace:
    // const board = activeDocument.querySelector(".todoist-board") as HTMLElement;
    // with:
    // const board = container;

    // (This block is in compactOption.onclick)
    // Find the currentBoard and update as before, but use container directly for re-render
    // (No changes needed to the rest of the logic, as container is already passed and used)

    return settingsRefreshWrapper;
  }

  private createRefreshButton(container: HTMLElement, source: string, ctx: RenderContext, apiKey: string) {
    const refreshBtn = this.createToolbarButton("refresh-cw", "Force refresh cache", ["refresh-btn"]);

    refreshBtn.onclick = () => {
      window.requestAnimationFrame(() => {
        refreshBtn.classList.add("syncing");
        const selectedRow = activeDocument.querySelector(".filter-row.selected") as HTMLElement;
        selectedRow?.classList.add("syncing");

        window.requestAnimationFrame(() => {
          void (async () => {
          await this.preloadFilters();
          window.setTimeout(() => {
            refreshBtn.classList.remove("syncing");
            selectedRow?.classList.remove("syncing");
            this.renderTodoistBoard(container, source, ctx, apiKey);
          }, 4000); // Delay to allow animation to register
          })();
        });
      });
    };

    return refreshBtn;
  }

  private createSettingsButton() {
    const settingsBtn = this.createToolbarButton("settings", "Edit toolbar filters");

    settingsBtn.onclick = () => this.openSettingsModal();

    return settingsBtn;
  }

  private openSettingsModal() {
    openFilterSettingsModal({
      app: this.app,
      settings: this.settings,
      onSave: () => this.savePluginData(),
      onResetFilterIndex: () => {
        selectedFilterIndex = 0;
      },
      onClearCache: () => {
        this.ensureRefactoredRuntime(this.settings.apiKey);
        this.storage.clearTaskAndMetadataCaches();
        this.taskStoreController.hydrate((this.settings.filters || []).map((filter) => String(filter.filter)));
        this.syncTaskStoreRefs();
      },
      onRerenderBoards: () => {
        activeDocument.querySelectorAll(".todoist-board.plugin-view").forEach((element) => {
          const container = element as HTMLElement;
          const source = container.getAttribute("data-current-filter") || "";
          clearEl(container);
          this.renderTodoistBoard(container, source, {}, this.settings.apiKey || "");
        });
      },
      onRerenderCodeBlocks: () => {
        const markdownElements = activeDocument.querySelectorAll("pre > code.language-todoist-board");
        markdownElements.forEach((element) => {
          const pre = element.parentElement;
          if (!pre) return;
          const container = activeDocument.adoptNode(createDiv());
          pre.replaceWith(container);
          const source = element.textContent?.trim() || "";
          this.renderTodoistBoard(container, source, {}, this.settings.apiKey);
        });
      },
    });
  }

  // ======================= 📋 Task List Rendering =======================
  private setTaskProjectData(row: HTMLElement, task: Task) {
    const project = this.projectMap.get(String(task.projectId || ""));
    const projectName = project ? project.name : "Unknown Project";
    let projectColor = "#808080";
    if (project && typeof project.color !== "undefined") {
      projectColor = TODOIST_COLORS[project.color as keyof typeof TODOIST_COLORS] || "#808080";
    }
    row.setAttribute("data-project-name", projectName);
    row.setAttribute("data-project-color", projectColor);
  }

  private trimSubtaskRowChrome(row: HTMLElement, task?: Task, filters: string[] = []) {
    row.classList.add("subtask-row", "is-child-task", "todoist-card");

    const meta = row.querySelector(".task-metadata");
    if (meta) meta.remove();

    const desc = row.querySelector(".task-description");
    if (desc) desc.remove();

    const chin = row.querySelector(".fixed-chin");
    if (chin) chin.remove();

    if (task && !row.querySelector(".subtask-inline-edit-btn")) {
      const editButton = activeDocument.adoptNode(createEl("button"));
      editButton.type = "button";
      editButton.className = "subtask-inline-edit-btn";
      editButton.setAttribute("aria-label", "Edit subtask");
      editButton.title = "Edit subtask";
      setIcon(editButton, "pencil");

      editButton.addEventListener("pointerdown", (event) => event.stopPropagation());
      editButton.addEventListener("pointerup", (event) => event.stopPropagation());
      editButton.addEventListener("mousedown", (event) => event.stopPropagation());
      editButton.addEventListener("mouseup", (event) => event.stopPropagation());
      editButton.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void this.openEditTaskModalAsync(task, row, filters);
      });

      row.appendChild(editButton);
    }
  }

  private setSubtaskToggleIcon(button: HTMLElement, collapsed: boolean) {
    clearEl(button);
    setIcon(button, collapsed ? "chevron-right" : "chevron-down");
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", collapsed ? "Show subtasks" : "Hide subtasks");
    button.title = collapsed ? "Show subtasks" : "Hide subtasks";
  }

  private createSubtaskToggle(parentRow: HTMLElement, subtaskWrapper: HTMLElement, subtaskCount: number): HTMLButtonElement {
    const parentId = String(parentRow.dataset.taskId || "");
    const collapsed = parentId ? this.taskHierarchy.isCollapsed(parentId) : false;

    parentRow.classList.toggle("subtasks-collapsed", collapsed);
    subtaskWrapper.classList.toggle("tb-hidden", collapsed);

    const button = activeDocument.adoptNode(createEl("button"));
    button.type = "button";
    button.className = "subtask-toggle";
    button.setAttribute("data-subtask-count", String(subtaskCount));
    this.setSubtaskToggleIcon(button, collapsed);

    button.addEventListener("pointerdown", (event) => event.stopPropagation());
    button.addEventListener("pointerup", (event) => event.stopPropagation());
    button.addEventListener("mousedown", (event) => event.stopPropagation());
    button.addEventListener("mouseup", (event) => event.stopPropagation());
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();

      const nextCollapsed = !parentRow.classList.contains("subtasks-collapsed");
      parentRow.classList.toggle("subtasks-collapsed", nextCollapsed);
      subtaskWrapper.classList.toggle("tb-hidden", nextCollapsed);

      this.taskHierarchy.setCollapsed(parentId, nextCollapsed);

      this.setSubtaskToggleIcon(button, nextCollapsed);
    });

    return button;
  }

  private appendSubtaskRows(
    parentRow: HTMLElement,
    subtasks: Task[],
    projectMap: Record<string, string>,
    labelMap: Record<string, string>,
    labelColorMap: Record<string, string>,
    projects: Project[],
    apiKey: string,
    listWrapper: HTMLElement,
    filters: string[],
  ) {
    if (!Array.isArray(subtasks) || subtasks.length === 0) return;

    parentRow.classList.add("has-children", "parent-task");
    parentRow.setAttribute("data-subtask-count", String(subtasks.length));

    const subtaskWrapper = activeDocument.adoptNode(createDiv());
    subtaskWrapper.className = "subtask-wrapper";

    for (const sub of subtasks) {
      const subRow = this.createTaskRow(sub, projectMap, labelMap, labelColorMap, projects, apiKey, listWrapper, filters);
      this.setTaskProjectData(subRow, sub);
      this.trimSubtaskRowChrome(subRow, sub, filters);
      subtaskWrapper.appendChild(subRow);
    }

    const contentWrapper = parentRow.querySelector(".task-content-wrapper");
    if (contentWrapper) {
      contentWrapper.appendChild(this.createSubtaskToggle(parentRow, subtaskWrapper, subtasks.length));
      contentWrapper.appendChild(subtaskWrapper);
    } else {
      parentRow.appendChild(this.createSubtaskToggle(parentRow, subtaskWrapper, subtasks.length));
      parentRow.appendChild(subtaskWrapper);
    }
  }

  private renderTaskRowsWithSubtasks(
    listWrapper: HTMLElement,
    taskList: Task[],
    projectMap: Record<string, string>,
    labelMap: Record<string, string>,
    labelColorMap: Record<string, string>,
    projects: Project[],
    apiKey: string,
    filters: string[],
    options: { target?: HTMLElement; visible?: Task[] } = {},
  ) {
    // `target` is where rows go (a group section's body when grouped);
    // `visible` is the whole list, so parents/children across groups resolve.
    const target = options.target ?? listWrapper;
    const visible = options.visible ?? taskList;
    const visibleIds = new Set(visible.map((task) => getTaskId(task)).filter(Boolean));
    this.currentChildrenIndex = buildChildrenIndex(visible, this.taskStore, this.taskCache);

    taskList.forEach((task: Task) => {
      const taskId = getTaskId(task);
      const parentId = getTaskParentId(task);
      const parentIsVisible = parentId && visibleIds.has(parentId);

      if (parentIsVisible) return;

      if (task.content?.trim().startsWith("* ")) {
        const clonedTask = { ...task, content: task.content.trim().substring(2) };
        const row = this.createTaskRow(clonedTask, projectMap, labelMap, labelColorMap, projects, apiKey, listWrapper, filters);
        row.classList.add("non-task-note");
        this.setupTaskDragAndDrop(row, listWrapper, filters);
        target.appendChild(row);
        return;
      }

      const row = this.createTaskRow(task, projectMap, labelMap, labelColorMap, projects, apiKey, listWrapper, filters);
      this.setTaskProjectData(row, task);

      if (parentId) {
        row.classList.add("is-child-task", "standalone-subtask-row");
      }

      this.setupTaskDragAndDrop(row, listWrapper, filters);
      target.appendChild(row);

      const subtasks = this.currentChildrenIndex.get(taskId) ?? [];
      this.appendSubtaskRows(
        row,
        subtasks,
        projectMap,
        labelMap,
        labelColorMap,
        projects,
        apiKey,
        listWrapper,
        filters,
      );
    });
  }

  private getGroupMode(filterKey: string): GroupMode {
    this.ensureRefactoredRuntime();
    return normalizeGroupMode(this.storage.getGroupMode(String(filterKey)));
  }

  private setGroupMode(filterKey: string, mode: GroupMode) {
    this.ensureRefactoredRuntime();
    this.storage.setGroupMode(String(filterKey), mode);
  }

  /**
   * Draw the list, in collapsible sections when the filter has a "Group by"
   * (date, project, label or priority). Tasks keep the chosen sort inside each
   * section; subtasks stay under their parent wherever it is grouped.
   */
  private renderTaskRowsGrouped(
    listWrapper: HTMLElement,
    taskList: Task[],
    filterKey: string,
    projectMap: Record<string, string>,
    labelMap: Record<string, string>,
    labelColorMap: Record<string, string>,
    projects: Project[],
    apiKey: string,
    filters: string[],
  ) {
    const mode = this.getGroupMode(filterKey);
    listWrapper.toggleClass("is-grouped", mode !== "none");
    listWrapper.dataset.groupMode = mode;
    if (mode === "none") {
      this.renderTaskRowsWithSubtasks(listWrapper, taskList, projectMap, labelMap, labelColorMap, projects, apiKey, filters);
      return;
    }

    const visibleIds = new Set(taskList.map((task) => getTaskId(task)).filter(Boolean));
    const topLevel = taskList.filter((task) => {
      const parentId = getTaskParentId(task);
      return !(parentId && visibleIds.has(parentId));
    });
    const groups = groupTasks(topLevel, mode, {
      timezone: getZone(this.settings),
      projects: projects.length ? projects : this.projectCache,
      labels: this.labelCache,
    });
    const collapsed = new Set(this.storage.getCollapsedGroups(filterKey, mode));

    for (const group of groups) {
      const section = listWrapper.createDiv({ cls: "tb-group" });
      section.dataset.groupKey = group.key;
      const isCollapsed = collapsed.has(group.key);
      section.toggleClass("is-collapsed", isCollapsed);

      const header = section.createDiv({
        cls: "tb-group-header",
        attr: { role: "button", tabindex: "0", "aria-expanded": String(!isCollapsed) },
      });
      const chevron = header.createSpan({ cls: "tb-group-chevron" });
      setIcon(chevron, "chevron-down");
      this.decorateGroupHeader(header, group);
      header.createSpan({ cls: "tb-group-title", text: group.title });
      header.createSpan({ cls: "tb-group-count", text: String(group.tasks.length) });

      const body = section.createDiv({ cls: "tb-group-body" });
      this.renderTaskRowsWithSubtasks(listWrapper, group.tasks, projectMap, labelMap, labelColorMap, projects, apiKey, filters, {
        target: body,
        visible: taskList,
      });

      const toggle = (event: Event) => {
        event.preventDefault();
        event.stopPropagation();
        const next = !section.hasClass("is-collapsed");
        section.toggleClass("is-collapsed", next);
        header.setAttribute("aria-expanded", String(!next));
        const keys = new Set(this.storage.getCollapsedGroups(filterKey, mode));
        if (next) keys.add(group.key);
        else keys.delete(group.key);
        this.storage.setCollapsedGroups(filterKey, mode, Array.from(keys));
      };
      header.addEventListener("click", toggle);
      header.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") toggle(event);
      });
    }
  }

  /** A colour dot (project/label) or flag (priority) before the section title. */
  private decorateGroupHeader(header: HTMLElement, group: TaskGroup) {
    if (group.kind === "overdue") header.addClass("is-overdue");
    if (group.kind === "project" || group.kind === "label") {
      const color = group.kind === "project" ? group.project?.color : group.label?.color;
      const dot = header.createSpan({ cls: `tb-group-dot tb-group-dot--${group.kind}` });
      dot.setCssProps({ "--tb-group-color": TODOIST_COLORS[String(color ?? "") as keyof typeof TODOIST_COLORS] || "#9ca3af" });
    } else if (group.kind === "priority") {
      const flag = header.createSpan({ cls: "tb-group-flag" });
      setIcon(flag, "flag");
      flag.setCssProps({ "--tb-group-color": PRIORITY_COLORS[group.priority ?? 1] || "#808080" });
    }
  }

  private async renderTaskList(
    listWrapper: HTMLElement,
    source: string,
    apiKey: string,
    preloadData?: { tasks: Task[]; projects: Project[]; labels: Label[] },
  ) {
    const match = source.match(/filter:\s*(.*)/);
    const filters = match
      ? match[1].split(",").map(f => f.trim())
      : ["today", "overdue", "next 7 days", "inbox"];
    // The cache and API use the whole filter string ("today, overdue"); the
    // service splits comma lists itself. `filters` stays the manual-order key.
    const filterKey = match ? match[1].trim() : filters[0];

    // preloadData block ---
    if (preloadData) {
      const { tasks, projects, labels } = preloadData;
      // Ensure tasks is an array before sorting
      if (!Array.isArray(tasks)) {
        console.error("cachedTasks is not an array", tasks);
        return;
      }
      // Ensure projects and labels are arrays
      const projectList: Project[] = Array.isArray(projects) ? projects : [];
      const labelList: Label[] = Array.isArray(labels) ? labels : [];
      const projectMap: Record<string, string> = Object.fromEntries(projectList.map((p) => [p.id, p.name]));
      const labelMap: Record<string, string> = Object.fromEntries((labelList ?? []).map((l) => [l.id, l.name]));
      const labelColorMap: Record<string, string> = Object.fromEntries((labelList ?? []).map((l) => [l.id, String(l.color ?? "")]));

      this.ensureRefactoredRuntime(this.settings.apiKey);
      const orderKey = filters.join(",");
      const savedOrder = this.getManualOrder(orderKey);

      // The drag order applies only in Manual mode. (This used to re-sort the
      // caller's array in place, so a saved drag order overrode Priority/Due date.)
      const taskList: Task[] = orderTasksForRender(tasks, this.sortModeForList(listWrapper, filterKey), getZone(this.settings), savedOrder);
      this.currentRenderOwner = this.renderScopeFor(listWrapper);
      this.renderTaskRowsGrouped(
        listWrapper,
        taskList,
        filterKey,
        projectMap,
        labelMap,
        labelColorMap,
        projectList,
        apiKey,
        filters,
      );
      // ——— Apply persisted dimming (preload path) ———
      try {
        const hidden = this.storageRepository.getHiddenSet();
        const nodes = Array.from(listWrapper.querySelectorAll<HTMLElement>("[data-task-id]"));
        nodes.forEach((node) => {
          const id = String(node.dataset.taskId || "");
          if (!id) return;
          applyDimClass(node, hidden.has(id));
        });
      } catch {
        // Ignore dim-state failures; task rendering should still complete.
      }
      // --- Insert empty quote if no tasks ---
	      if (taskList.length === 0) {
	        const quoteDiv = activeDocument.adoptNode(createDiv());
	        quoteDiv.className = "empty-filter";
	        quoteDiv.textContent = this.settings.apiKey ? "No tasks found for this filter." : this.missingTokenMessage();
	        listWrapper.appendChild(quoteDiv);
	      }
	      this.appendLoadMoreButton(listWrapper, filterKey, apiKey);
	      return;
	    }

    const now = Date.now();
    const cacheTTL = 24 * 60 * 60 * 1000;

    let projects: Project[] = [];
    let labels: Label[] = [];
    let metadata: { projects: Project[]; sections: GetSectionsResponse[]; labels: Label[] };

    const metadataCacheTTL = 24 * 60 * 60 * 1000;
    const metadataTimestamp = this.projectCacheTimestamp;
    const metadataFresh = this.projectCache && (now - metadataTimestamp < metadataCacheTTL);

    if (metadataFresh) {
      projects = Array.isArray(this.projectCache) ? this.projectCache : [];
      labels = Array.isArray(this.labelCache) ? this.labelCache : [];
      metadata = { projects, sections: [], labels };
    } else {
      metadata = await this.fetchMetadataFromSync(apiKey);
      projects = metadata.projects;
      labels = metadata.labels;
      this.projectCache = projects;
      this.labelCache = labels;
      this.projectCacheTimestamp = now;
      this.labelCacheTimestamp = now;
    }

    let tasks: Task[] = [];
    const filter = filterKey;
    const taskTimestamp = this.taskCacheTimestamps[filter] || 0;
    const cachedForFilter = this.getViewTasks(filter);
    const useCache = cachedForFilter.length > 0 && (now - taskTimestamp < cacheTTL);

    if (useCache) {
      tasks = cachedForFilter;
    } else {
      // check if filter is empty or invalid, fallback to all tasks if so
      const query = filter?.trim();
      let tasksResponse;
      if (query) {
        tasksResponse = await this.fetchFilteredTasksFromREST(apiKey, query);
      } else {
        // fallback to all tasks
        tasksResponse = await this.fetchFilteredTasksFromREST(apiKey, "today");
      }
      tasks = tasksResponse.results ?? [];
      if (tasksResponse.source === "remote") {
        this.upsertTasks(filter, Array.isArray(tasks) ? tasks : [], { silentSidebar: true });
      }
    }

    const projectMap: Record<string, string> = Array.isArray(projects)
      ? Object.fromEntries(projects.map((p) => [p.id, p.name]))
      : {};
    const labelMap: Record<string, string> = Array.isArray(labels)
      ? Object.fromEntries((labels ?? []).map((l) => [l.id, l.name]))
      : {};
    const labelColorMap: Record<string, string> = Array.isArray(labels)
      ? Object.fromEntries((labels ?? []).map((l) => [l.id, String(l.color ?? "")]))
      : {};

    this.ensureRefactoredRuntime(this.settings.apiKey);
    const orderKey = filters.join(",");
    const savedOrder = this.getManualOrder(orderKey);

    const taskList: Task[] = orderTasksForRender(
      Array.isArray(tasks) ? tasks : [],
      this.sortModeForList(listWrapper, filterKey),
      getZone(this.settings),
      savedOrder,
    );

    // Removed local date comparison due to timezone mismatch issues (see GitHub issue #timezone-bug)
    // If any previous logic filtered tasks based on local date (e.g., new Date(task.due.date)), it is now removed.

    this.currentRenderOwner = this.renderScopeFor(listWrapper);
    this.renderTaskRowsGrouped(
      listWrapper,
      taskList,
      filterKey,
      projectMap,
      labelMap,
      labelColorMap,
      projects,
      apiKey,
      filters,
    );
    // ——— Apply persisted dimming (non-preload path) ———
    try {
      const hidden = this.storageRepository.getHiddenSet();
      const nodes2 = Array.from(listWrapper.querySelectorAll<HTMLElement>("[data-task-id]"));
      nodes2.forEach((node) => {
        const id = String(node.dataset.taskId || "");
        if (!id) return;
        applyDimClass(node, hidden.has(id));
      });
    } catch {
      // Ignore dim-state failures; task rendering should still complete.
    }
    // --- Insert empty quote if no tasks ---
	    if (taskList.length === 0) {
	      const quoteDiv = activeDocument.adoptNode(createDiv());
	      quoteDiv.className = "empty-filter";
	      quoteDiv.textContent = this.settings.apiKey ? "No tasks found for this filter." : this.missingTokenMessage();
	      listWrapper.appendChild(quoteDiv);
	    }
	    this.appendLoadMoreButton(listWrapper, filter, apiKey);

	    try {
      if (source && source.trim().startsWith("filter:")) {
        this.storage.setLastFilter(source.trim());
      }
    } catch {
      // Ignore last-filter persistence failures.
    }
  }

  // ======================= 🧩 Task Row Creation =======================
  private createTaskRow(
    task: Task,
    projectMap: Record<string, string>,
    labelMap: Record<string, string>,
    labelColorMap: Record<string, string>,
    projects: Project[],
    apiKey: string,
    listWrapper: HTMLElement,
    filters: string[]
  ): HTMLElement {
    const row = activeDocument.adoptNode(createDiv());
    // Apply .non-task-note class if original content starts with "* " ---
    if (task.content?.trim().startsWith("* ")) {
      row.classList.add("non-task-note");
    }
    row.classList.add("task");
    row.dataset.id = task.id;
    // No element id: the same task can be on several boards at once, and ids must be unique.
    row.setAttribute("data-task-id", String(task.id));
    // Set project color CSS variable
    row.style.setProperty("--project-color", getProjectHexColor(task, projects));

    // Add "parent-task" class if task has children (by parentId) ---
    const hasChildren = this.currentChildrenIndex.has(String(task.id));
    if (hasChildren) {
      row.classList.add("parent-task");
    }

    // Context Menu ---
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      this.showTaskContextMenu(row, task, apiKey, filters, { x: event.pageX, y: event.pageY });
    });

    // Replace task-inner with scroll wrapper and fixed chin ---
    const scrollWrapper = activeDocument.adoptNode(createDiv());
    scrollWrapper.className = "task-scroll-wrapper";

    const taskInner = activeDocument.adoptNode(createDiv());
    taskInner.className = "task-inner";

    const fixedChin = activeDocument.adoptNode(createDiv());
    fixedChin.className = "fixed-chin";

    scrollWrapper.appendChild(taskInner);
    scrollWrapper.appendChild(fixedChin);

    // Determine if this is a non-task note (content starts with '* ')
    const isNote = task.content?.trim().startsWith("* ");

    if (isNote) {
      const noteContent = activeDocument.adoptNode(createDiv());
      noteContent.className = "task-content";
      const titleSpan = activeDocument.adoptNode(createSpan());
      titleSpan.className = "task-title";
      titleSpan.textContent = task.content.trim().substring(2);
      noteContent.appendChild(titleSpan);
      taskInner.appendChild(noteContent);
      row.appendChild(scrollWrapper);
    } else {
      this.setupTaskInteractions(row, task, taskInner, apiKey, listWrapper, filters);

      const rowCheckbox = this.createPriorityCheckbox(task.priority ?? 1, async () => {
        await this.completeTask(task.id);
        this.handleQueueCompletion(listWrapper);
      });
      rowCheckbox.classList.add(`priority-${task.priority}`);
      row.style.setProperty("--prio-color", PRIORITY_COLORS[Number(task.priority ?? 1)] || "#999");
      // Move checkbox out of .task-inner and into .task before scrollWrapper
      row.appendChild(rowCheckbox);

      row.appendChild(scrollWrapper);

      const left = createTaskContent({
        task,
        projectMap,
        labelMap,
        labelColorMap,
        projects,
        labels: this.labelCache,
        settings: this.settings,
        app: this.app,
        owner: this.currentRenderOwner ?? this,
      });
      taskInner.appendChild(left);
      // const deadline = this.createTaskDeadline(task);
      // row.appendChild(deadline);
      // this used to be the old right-hand side deadline, now will in the WHEN row
    }
    return row;
  }

  private showTaskContextMenu(row: HTMLElement, task: Task, apiKey: string, filters: string[], position: { x: number; y: number }) {
      this.prepareTaskContextMenu(row, task, apiKey);
      const menu = new Menu();

      const actions = this.settings.contextMenuActions;

      if (actions?.scheduleToday) {
        menu.addItem((item) =>
          item
            .setTitle("Schedule today")
            .setIcon("calendar")
            .onClick(() => {
              void this.rescheduleTaskFromUi(task.id, "today");
            })
        );
      }

      if (actions?.scheduleTomorrow) {
        menu.addItem((item) =>
          item
            .setTitle("Schedule tomorrow")
            .setIcon("calendar-clock")
            .onClick(() => {
              void this.rescheduleTaskFromUi(task.id, "tomorrow");
            })
        );
      }

      if (actions?.setPriority) {
        menu.addItem((item) =>
          item
            .setTitle("Set priority")
            .setIcon("flag")
            .onClick((e) => {
              // No submenu support in this API version, show a new menu or just cycle?
              // Let's just show a Notice for now or maybe use a flat list if possible?
              // Actually, let's just add the items directly to the main menu for now if submenu fails,
              // OR better: Create a new Menu for priority selection
              const pMenu = new Menu();
              pMenu.addItem((sub) => sub.setTitle("P1 (high)").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 4, apiKey)));
              pMenu.addItem((sub) => sub.setTitle("P2").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 3, apiKey)));
              pMenu.addItem((sub) => sub.setTitle("P3").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 2, apiKey)));
              pMenu.addItem((sub) => sub.setTitle("P4 (low)").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 1, apiKey)));
              pMenu.showAtPosition({ x: (e as MouseEvent).pageX, y: (e as MouseEvent).pageY });
            })
        );
      }

      if (actions?.editTask) {
        menu.addItem((item) =>
          item
            .setTitle("Edit task")
            .setIcon("pencil")
            .onClick(() => {
              this.openEditTaskModal(task, row, filters);
            })
        );
      }

      if (actions?.deleteTask) {
        menu.addItem((item) =>
          item
            .setTitle("Delete task")
            .setIcon("trash")
            // .setDestructive(true) // Not available in all API versions
            .onClick(async () => {
              // Use existing delete logic if available or direct API
              await this.deleteTask(task.id, apiKey, row);
            })
        );
      }

      if (actions?.openInTodoist) {
        menu.addItem((item) =>
          item
            .setTitle("Open in Todoist")
            .setIcon("external-link")
            .onClick(() => {
              window.open(task.url, "_blank");
            })
        );
      }

      menu.showAtPosition(position);
  }

  private setupTaskInteractions(
    row: HTMLElement,
    task: Task,
    taskInner: HTMLElement,
    apiKey: string,
    listWrapper: HTMLElement,
    filters: string[]
  ) {
    let tapStartX = 0;
    let tapStartY = 0;
    let pressedPointer: number | null = null;
    let contextMenuPointer: number | null = null;

    row.addEventListener("contextmenu", () => { contextMenuPointer = pressedPointer; });

    row.addEventListener("pointerdown", (e: PointerEvent) => {
      if (e.button !== 0 || (e.pointerType === "mouse" && e.ctrlKey)) return;
      pressedPointer = e.pointerId;
      contextMenuPointer = null;
      if ((e.target as HTMLElement).closest(".fixed-chin")) return;
      if (row.classList.contains("subtask-row")) return;
      tapStartX = e.clientX;
      tapStartY = e.clientY;
    });

    row.addEventListener("pointerup", (e: PointerEvent) => {
      if (e.pointerId === contextMenuPointer) { contextMenuPointer = null; return; }
      // Context-menu selection happens in contextmenu, whose order relative to
      // pointerup differs between desktop and mobile platforms.
      if (e.button !== 0 || (e.pointerType === "mouse" && e.ctrlKey)) return;
      if ((e.target as HTMLElement).closest(".fixed-chin")) return;
      const isCheckbox = (e.target as HTMLElement).closest('input[type="checkbox"]');
      if (isCheckbox) return;

      const dx = Math.abs(e.clientX - tapStartX);
      const dy = Math.abs(e.clientY - tapStartY);
      if (dx > 5 || dy > 5) return;

      e.stopPropagation();

      // --- Subtask expand/collapse logic ---
      if (row.classList.contains("subtask-row")) {
        const alreadyExpanded = row.classList.contains("expanded-subtask");

        activeDocument.querySelectorAll(".subtask-row.expanded-subtask").forEach(el => {
          el.classList.remove("expanded-subtask");
        });

        if (!alreadyExpanded) {
          row.classList.add("expanded-subtask");
        }

        return;
      }

      // Instead of handling subtask-row here, let handleTaskSelection handle it with event
      this.handleTaskSelection(row, task, apiKey, e);
    });

    this.setupTaskDragAndDrop(row, listWrapper, filters);
  }

  private prepareTaskContextMenu(row: HTMLElement, task: Task, apiKey: string) {
    this.activeTaskDragCancel?.();
    if (row.classList.contains("non-task-note")) return;
    if (row.classList.contains("subtask-row")) {
      row.ownerDocument.querySelectorAll(".subtask-row.expanded-subtask").forEach((other) => {
        if (other !== row) other.classList.remove("expanded-subtask");
      });
      row.classList.add("expanded-subtask");
    } else if (!row.classList.contains("selected-task")) {
      this.handleTaskSelection(row, task, apiKey);
    }
  }

  private handleTaskSelection(row: HTMLElement, task: Task, apiKey: string, event?: Event) {
    // If the event originated from within a subtask-row, skip parent selection/deselection
    if (event) {
      const target = event.target as HTMLElement;
      if (target.closest(".subtask-row")) return;
    }
    // If already selected, deselect on second click
    if (row.classList.contains("selected-task")) {
      this.deselectTask(row);
      return;
    }
    const titleSpan = row.querySelector(".task-title") as HTMLElement;
    const rowCheckbox = row.querySelector("input[type='checkbox']") as HTMLElement;
    const metaSpan = row.querySelector(".task-metadata") as HTMLElement;

    // Add no-transition and freeze-transition classes as per new logic
    activeDocument.querySelectorAll('.task').forEach(t => {
      t.classList.add('no-transition');
      if (!t.classList.contains('selected-task')) {
        t.classList.add('freeze-transition');
      }
    });

    // Updated deselection logic to allow simultaneous deselect and select transitions
    activeDocument.querySelectorAll(".selected-task").forEach(el => {
      if (el !== row) {
        el.classList.add("task-deselecting");
        el.classList.remove("selected-task", "has-fixed-chin");

        window.setTimeout(() => {
          el.classList.remove("task-deselecting");

          const titleSpan = el.querySelector(".task-title") as HTMLElement;
          const rowCheckbox = el.querySelector("input[type='checkbox']") as HTMLElement;
          const metaSpan = el.querySelector(".task-metadata") as HTMLElement;
          const desc = el.querySelector(".task-description");

          if (titleSpan) titleSpan.classList.remove("task-title-selected");
          if (rowCheckbox) rowCheckbox.classList.remove("task-checkbox-selected");
          if (metaSpan) metaSpan.classList.remove("task-meta-selected");
          if (desc) desc.classList.remove("show-description");

          const toolbar = activeDocument.getElementById("mini-toolbar");
          if (toolbar) toolbar.remove();
        }, 300);
      }
    });

    // Apply new selection immediately
    row.classList.add("selected-task");
    this.syncSelectedTaskState();

    if (row.classList.contains("selected-task")) {
      this.selectTask(row, task, titleSpan, rowCheckbox, metaSpan, apiKey);
      // Remove transition classes after selecting the new task
      window.requestAnimationFrame(() => {
        activeDocument.querySelectorAll('.task').forEach(t => {
          t.classList.remove('no-transition');
          t.classList.remove('freeze-transition');
        });
      });
    } else {
      this.deselectTask(row);
      // Remove transition classes after frame if deselecting
      window.requestAnimationFrame(() => {
        activeDocument.querySelectorAll('.task').forEach(t => {
          t.classList.remove('no-transition');
          t.classList.remove('freeze-transition');
        });
      });
    }
  }

  // ======================= ✴️ Task Selection Logic =======================
  private selectTask(
    row: HTMLElement,
    task: Task,
    titleSpan: HTMLElement,
    rowCheckbox: HTMLElement,
    metaSpan: HTMLElement,
    apiKey: string
  ) {
    titleSpan.classList.add("task-title-selected");
    rowCheckbox.classList.add("task-checkbox-selected");
    metaSpan.classList.add("task-meta-selected");

    row.classList.add("selected-task");
    this.syncSelectedTaskState();
    // Removed code that adds .show-description to .task-description

    this.createMiniToolbar(row, task, apiKey);
    // No dynamic transform here; handled by CSS.
  }

  private deselectTask(row: HTMLElement) {
    // row.classList.add("task-deselecting"); // Removed as per instructions

    const toolbar = activeDocument.getElementById("mini-toolbar");
    if (toolbar) toolbar.remove();

    window.setTimeout(() => {
      row.classList.remove("selected-task", "task-deselecting", "has-fixed-chin");
      this.syncSelectedTaskState();

      const titleSpan = row.querySelector(".task-title") as HTMLElement;
      const rowCheckbox = row.querySelector("input[type='checkbox']") as HTMLElement;
      const metaSpan = row.querySelector(".task-metadata") as HTMLElement;
      const desc = row.querySelector(".task-description");

      if (titleSpan) titleSpan.classList.remove("task-title-selected");
      if (rowCheckbox) rowCheckbox.classList.remove("task-checkbox-selected");
      if (metaSpan) {
        metaSpan.classList.remove("task-meta-selected");
        // Remove transform reset; handled by CSS now.
      }
      if (desc) desc.classList.remove("show-description");
    }, 200);
  }

  // ======================= 🧰 Mini Toolbar =======================
  private createMiniToolbar(row: HTMLElement, task: Task, apiKey: string) {
    const oldWrapper = activeDocument.getElementById("mini-toolbar-wrapper");
    const previousRow = oldWrapper?.closest(".task");
    if (previousRow instanceof HTMLElement) previousRow.classList.remove("has-fixed-chin");
    if (oldWrapper) oldWrapper.remove();
    row.classList.add("has-fixed-chin");

    const wrapper = activeDocument.adoptNode(createDiv());
    wrapper.id = "mini-toolbar-wrapper";
    wrapper.className = "mini-toolbar-wrapper fixed-chin";

    const chinContainer = activeDocument.adoptNode(createDiv());
    chinContainer.className = "chin-inner";
    const primaryActions = activeDocument.adoptNode(createDiv());
    primaryActions.className = "chin-actions chin-actions-primary";
    const secondaryActions = activeDocument.adoptNode(createDiv());
    secondaryActions.className = "chin-actions chin-actions-secondary";
    chinContainer.appendChild(primaryActions);
    chinContainer.appendChild(secondaryActions);
    const actions = Object.assign({}, DEFAULT_SETTINGS.chinBarActions, this.settings.chinBarActions || {});
    const getFilters = () => {
      let filters: string[] = [];
      const board = row.closest(".todoist-board");
      if (board && board.hasAttribute("data-current-filter")) {
        filters = [board.getAttribute("data-current-filter")!];
      }
      if (!filters.length) filters = ["today"];
      return filters;
    };

    const appendChinButton = (
      className: string,
      iconName: string,
      label: string,
      onClick: (event: MouseEvent, button: HTMLButtonElement) => void,
      container: HTMLElement = primaryActions,
      accessibleLabel: string = label,
    ) => {
      const button = activeDocument.adoptNode(createEl("button"));
      button.className = `chin-btn ${className}`;
      setIcon(button, iconName);
      if (label) button.append(label);
      if (accessibleLabel) {
        button.title = accessibleLabel;
        a11yButton(button, accessibleLabel);
      }
      ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend"].forEach((eventName) => {
        button.addEventListener(eventName, (event) => event.stopPropagation());
      });
      button.onclick = (event) => onClick(event, button);
      container.appendChild(button);
      return button;
    };

    if (actions.scheduleToday) {
      const todayBtn = appendChinButton("today-btn", "calendar", "Today", (_, button) => {
        void this.setTaskToToday(task.id, apiKey, chinContainer, button);
      });
      const subtitle = activeDocument.adoptNode(createEl("p"));
      subtitle.className = "date-subtitle";
      subtitle.textContent = String(new Date().getDate());
      todayBtn.appendChild(subtitle);
    }

    if (actions.scheduleTomorrow) {
      appendChinButton("tomorrow-btn", "sunrise", "Tmrw", () => {
        void this.deferTask(task.id, apiKey, chinContainer);
      });
    }

    if (actions.editTask) {
      appendChinButton("edit-btn", "pencil", "", () => {
        void this.openEditTaskModalAsync(task, row, getFilters());
      }, primaryActions, "Edit task");
    }

    if (actions.setPriority) {
      const priorityButton = appendChinButton("priority-btn", "flag", "", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const pMenu = new Menu();
        pMenu.addItem((sub) => sub.setTitle("P1 (high)").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 4, apiKey)));
        pMenu.addItem((sub) => sub.setTitle("P2").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 3, apiKey)));
        pMenu.addItem((sub) => sub.setTitle("P3").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 2, apiKey)));
        pMenu.addItem((sub) => sub.setTitle("P4 (low)").setIcon("flag").onClick(async () => this.updateTaskPriority(task.id, 1, apiKey)));
        pMenu.showAtPosition({ x: event.pageX, y: event.pageY });
      }, primaryActions, "Set priority");
      this.applyChinPriorityState(priorityButton, Number(task.priority ?? 1) || 1);
    }

    if (actions.setDeadline) {
      appendChinButton("deadline-btn", "target", "Deadline", () => {
        void this.openEditTaskModalAsync(task, row, getFilters());
      });
    }

    if (actions.hideTask) {
      try {
        const id = String(task.id);
        const hidden = this.storageRepository.getHiddenSet();
        const hideBtn = appendChinButton("task-hide-btn", hidden.has(id) ? "eye-off" : "eye", "", (e) => {
          e.preventDefault();
          e.stopPropagation();
          const node = (e.currentTarget as HTMLElement)?.closest<HTMLElement>('[data-task-id], [data-id]');
          const set = this.storageRepository.getHiddenSet();
          if (set.has(id)) {
            set.delete(id);
            this.storageRepository.saveHiddenSet(set);
            if (node) applyDimClass(node, false);
            setIcon(hideBtn, "eye");
            hideBtn.title = "Hide (dim)";
          } else {
            set.add(id);
            this.storageRepository.saveHiddenSet(set);
            if (node) applyDimClass(node, true);
            setIcon(hideBtn, "eye-off");
            hideBtn.title = "Unhide (undim)";
          }
        }, secondaryActions);
        hideBtn.title = hidden.has(id) ? "Unhide (undim)" : "Hide (dim)";
        a11yButton(hideBtn, hideBtn.title);
      } catch {
        // Ignore hide action UI refresh failures; persisted state is still updated.
      }
    }

    if (actions.deleteTask) {
      appendChinButton("delete-btn", "trash", "", () => {
        void this.deleteTask(task.id, apiKey, chinContainer);
      }, secondaryActions);
    }

    if (actions.openInTodoist && task.url) {
      appendChinButton("open-todoist-btn", "external-link", "Open", () => {
        window.open(task.url, "_blank");
      }, secondaryActions);
    }

    if (!chinContainer.querySelector(".chin-btn")) return;
    wrapper.appendChild(chinContainer);
    row.appendChild(wrapper);

    ["pointerdown", "pointerup", "mousedown", "mouseup", "touchstart", "touchend", "click"].forEach((eventName) => {
      wrapper.addEventListener(eventName, (event) => event.stopPropagation());
    });
  }

  // ======================= Edit Task Modal =======================
  openEditTaskModal(task: Task, row: HTMLElement, filters: string[]) {
    void this.openEditTaskModalAsync(task, row, filters);
  }

  // ======================= 📆 Quick Actions (Today, Tmrw, Delete) =======================
  private priorityLabel(priority: number): string {
    return `P${5 - Math.min(Math.max(Number(priority) || 1, 1), 4)}`;
  }

  private applyChinPriorityState(button: HTMLElement | null | undefined, priority: number) {
    if (!button) return;
    const safePriority = Math.min(Math.max(Number(priority) || 1, 1), 4);
    button.classList.remove("priority-1", "priority-2", "priority-3", "priority-4");
    button.classList.add(`priority-${safePriority}`);
    button.setAttribute("data-priority", String(safePriority));
    button.setAttribute("aria-label", `Set priority (${this.priorityLabel(safePriority)})`);
    button.title = `Set priority (${this.priorityLabel(safePriority)})`;

    let text = button.querySelector<HTMLElement>(".chin-priority-label");
    if (!text) {
      text = activeDocument.adoptNode(createSpan());
      text.className = "chin-priority-label";
      button.appendChild(text);
    }
    text.textContent = this.priorityLabel(safePriority);
  }

  private clearTaskFocusAfterAction(taskId: string) {
    const row = activeDocument.querySelector<HTMLElement>(`.task[data-id="${taskId}"], [data-task-id="${taskId}"]`);
    if (row) {
      row.classList.remove("selected-task", "task-deselecting", "has-fixed-chin");
      row.querySelector("#mini-toolbar-wrapper")?.remove();
      row.querySelector(".task-title")?.classList.remove("task-title-selected");
      row.querySelector("input[type='checkbox']")?.classList.remove("task-checkbox-selected");
      row.querySelector(".task-metadata")?.classList.remove("task-meta-selected");
      row.querySelector(".task-description")?.classList.remove("show-description");
    } else {
      activeDocument.getElementById("mini-toolbar-wrapper")?.remove();
    }

    activeDocument.querySelectorAll(".task.no-transition, .task.freeze-transition").forEach((element) => {
      element.classList.remove("no-transition", "freeze-transition");
    });
    this.syncSelectedTaskState();
  }

  private async runBusyChinAction(btn: HTMLElement | null, action: () => Promise<boolean>) {
    if (!btn) return;
    const busyButton = btn as BusyHTMLElement;
    if (busyButton._busy) return;
    busyButton._busy = true;
    const oldText = btn.innerText;
    btn.innerText = "⏳";
    const ok = await action();
    btn.innerText = ok ? "🎉" : "❌";
    window.setTimeout(() => {
      busyButton._busy = false;
      btn.innerText = oldText;
    }, 900);
  }

  private async setTaskToToday(taskId: string, apiKey: string, toolbar: HTMLElement, btn: HTMLElement) {
    await this.runBusyChinAction(btn, async () => {
      const ok = await this.rescheduleTaskFromUi(taskId, "today");
      if (ok) this.clearTaskFocusAfterAction(taskId);
      return ok;
    });
  }

  private async deferTask(taskId: string, apiKey: string, toolbar: HTMLElement) {
    await this.runBusyChinAction(toolbar.querySelector<HTMLElement>(".tomorrow-btn"), async () => {
      const ok = await this.rescheduleTaskFromUi(taskId, "tomorrow");
      if (ok) this.clearTaskFocusAfterAction(taskId);
      return ok;
    });
  }

  private async updateTaskPriority(taskId: string, priority: number, apiKey: string) {
    try {
      this.ensureRefactoredRuntime(apiKey);
      await this.taskActions.updatePriority(taskId, priority);
      this.taskStoreController.updateTask(String(taskId), { priority });
      this.syncTaskStoreRefs();
      // Every board showing this task, not just the first one.
      activeDocument.querySelectorAll<HTMLElement>(`.task[data-id="${taskId}"]`).forEach((row) => {
        const checkbox = row.querySelector("input.todoist-checkbox");
        if (checkbox) checkbox.className = `todoist-checkbox priority-${priority}`;
        row.style.setProperty("--prio-color", PRIORITY_COLORS[priority] || "#999");
        this.applyChinPriorityState(row.querySelector<HTMLElement>(".priority-btn"), priority);
      });
      new Notice(`Priority updated to ${this.priorityLabel(priority)}`); // Todoist API P4=1, P1=High.
    } catch (e) {
      console.error("Failed to update priority", e);
      new Notice("Failed to update priority");
    }
  }

  private async deleteTask(taskId: string, apiKey: string, toolbar: HTMLElement) {
    // From the context menu `toolbar` is the row, which may have no delete button.
    const btn = toolbar.querySelector<HTMLElement>(".delete-btn");
    const busyButton = btn as BusyHTMLElement | null;
    if (busyButton?._busy) return;
    if (!(await this.confirmDeleteTask())) return;

    if (busyButton) busyButton._busy = true;
    const oldText = btn?.innerText ?? "";
    if (btn) btn.innerText = "⏳";

    try {
      this.ensureRefactoredRuntime(apiKey);
      await this.taskActions.deleteTask(taskId);
      if (btn) btn.innerText = "✅";
      this.clearTaskFocusAfterAction(taskId);
      window.setTimeout(() => {
        // Todoist deletes subtasks with their parent.
        this.removeTasksEverywhere(this.taskStoreController.collectWithDescendants(taskId));
        this.renderSidebarBoardsFromStore();
        this.refreshAllInlineBoards();
      }, btn ? 900 : 0);
    } catch {
      if (btn) btn.innerText = "❌";
      new Notice("Could not delete task");
    } finally {
      window.setTimeout(() => {
        if (busyButton) busyButton._busy = false;
        if (btn) btn.innerText = oldText || "🗑";
      }, 900);
    }
  }



  private handleQueueCompletion(listWrapper: HTMLElement) {
    const tasks = Array.from(listWrapper.querySelectorAll(".task"))
      .filter(el => {
        const elHtml = el as HTMLElement;
        return !elHtml.classList.contains("completed") && elHtml.offsetParent !== null;
      });

    const next = tasks[0];
    if (next) {
      // Remove queue-dimmed
      next.classList.remove("queue-dimmed");

      // Select the task as if clicked
      window.requestAnimationFrame(() => {
        next.scrollIntoView({ behavior: "smooth", block: "center" });
        window.requestAnimationFrame(() => {
          next.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
        });
      });
    }
  }

  private createTaskDeadline(task: Task): HTMLElement {
    const right = activeDocument.adoptNode(createDiv());
    right.className = "task-deadline";

    const deadline = task.deadline?.date;
    if (!deadline) return right;

    const deadlineWrapper = activeDocument.adoptNode(createDiv());
    deadlineWrapper.className = "deadline-wrapper";

    const deadlineLabel = activeDocument.adoptNode(createDiv());
    deadlineLabel.textContent = "🎯 Deadline";
    deadlineLabel.className = "deadline-label";

    const deadlinePill = activeDocument.adoptNode(createDiv());
    deadlinePill.className = "pill deadline-date";

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const deadlineDate = new Date(deadline);
    deadlineDate.setHours(0, 0, 0, 0);

    const diffTime = deadlineDate.getTime() - today.getTime();
    const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));

    let deadlineText = "";
    if (diffDays === 0) {
      deadlineText = "Today";
    } else if (diffDays === 1) {
      deadlineText = "Tomorrow";
    } else if (diffDays > 1 && diffDays <= 5) {
      deadlineText = `In ${diffDays} days`;
    } else {
      const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
      deadlineText = deadlineDate.toLocaleDateString("en-US", options);
    }

    deadlinePill.textContent = deadlineText;
    deadlineWrapper.appendChild(deadlineLabel);
    deadlineWrapper.appendChild(deadlinePill);
    right.appendChild(deadlineWrapper);

    return right;
  }

  private getDragLockTargets(listWrapper: HTMLElement): HTMLElement[] {
    const selectors = [
      ".workspace-leaf-content",
      ".markdown-preview-view",
      ".cm-editor",
      ".view-content",
    ];
    // Lock the pane this board lives in, not whichever pane comes first in the document.
    const targets = selectors
      .map((selector) => listWrapper.closest<HTMLElement>(selector))
      .filter((element): element is HTMLElement => Boolean(element));
    const listView = listWrapper.closest<HTMLElement>(".list-view");
    if (listView) targets.push(listView);
    return Array.from(new Set(targets));
  }

  private setTaskDragLock(row: HTMLElement, listWrapper: HTMLElement, locked: boolean) {
    const body = listWrapper.ownerDocument.body;
    const targets = this.getDragLockTargets(listWrapper);

    body.classList.toggle("drag-disable", locked);
    body.classList.toggle("tb-scroll-lock", locked);
    row.classList.toggle("tb-touch-none", locked);
    row.classList.toggle("dragging-row", locked);
    listWrapper.classList.toggle("tb-touch-none", locked);
    listWrapper.classList.toggle("drag-scroll-block", locked);

    if (locked) listWrapper.ownerDocument.getSelection()?.removeAllRanges();

    targets.forEach((target) => {
      target.classList.toggle("tb-touch-none", locked);
      target.classList.toggle("tb-overflow-hidden", locked);
      target.classList.toggle("drag-scroll-block", locked && target.classList.contains("list-view"));
    });
  }

  // ======================= 🖱️ Drag & Drop =======================
  private setupTaskDragAndDrop(row: HTMLElement, listWrapper: HTMLElement, filters: string[]) {
    row.onpointerdown = (event: PointerEvent) => {
      if (!isTaskDragStart(event)) return;
      // Manual order is one list; it can't be expressed across group sections.
      if (listWrapper.hasClass("is-grouped")) return;
      if ((event.target as HTMLElement)?.closest(".fixed-chin, a, button, input, textarea, select")) return;
      if (row.classList.contains("subtask-row") || row.closest(".subtask-wrapper")) return;
      this.activeTaskDragCancel?.();

      const document = row.ownerDocument;
      const rect = row.getBoundingClientRect();
      const offsetX = Math.min(Math.max(event.clientX - rect.left, 12), Math.max(rect.width - 12, 12));
      const offsetY = Math.min(Math.max(event.clientY - rect.top, 12), Math.max(rect.height - 12, 12));
      const readOrder = () => Array.from(listWrapper.children)
        .map((child) => child.getAttribute("data-id"))
        .filter((id): id is string => Boolean(id));
      const originalOrder = readOrder();
      let layer: HTMLElement | null = null;
      let placeholder: HTMLElement | null = null;
      let locked = false;
      const cancel: () => void = trackTaskDrag(row, event, {
        onStart: () => {
          locked = true;
          this.setTaskDragLock(row, listWrapper, true);
          document.defaultView?.navigator.vibrate?.([30, 20, 30]);

          layer = document.adoptNode(createDiv());
          layer.className = "todoist-board task-drag-layer";
          layer.setCssProps({
            "--task-drag-width": `${rect.width}px`,
            "--task-drag-min-height": `${rect.height}px`,
          });
          const preview = row.cloneNode(true) as HTMLElement;
          preview.id = "";
          preview.removeAttribute("data-id");
          preview.removeAttribute("data-task-id");
          preview.classList.remove("dragging-row");
          preview.classList.add("task-drag-preview");
          layer.appendChild(preview);
          document.body.appendChild(layer);
          placeholder = document.adoptNode(createDiv({ cls: "task-placeholder" }));
          placeholder.id = "todoist-placeholder";
          listWrapper.insertBefore(placeholder, row);
        },
        onMove: (move) => {
          if (!layer || !placeholder) return;
          layer.style.transform = `translate3d(${move.clientX - offsetX}px, ${move.clientY - offsetY}px, 0)`;
          const rows = Array.from(listWrapper.children)
            .filter((child) => child !== row && child.classList.contains("task"));
          const next = rows.find((other) => {
            const bounds = other.getBoundingClientRect();
            return move.clientY < bounds.top + bounds.height / 2;
          });
          if (next) listWrapper.insertBefore(placeholder, next);
          else rows[rows.length - 1]?.after(placeholder);
        },
        onEnd: (commit) => {
          if (this.activeTaskDragCancel === cancel) this.activeTaskDragCancel = null;
          // Cancellation leaves the real row in its original position. Only a
          // successful primary-pointer release commits the placeholder's order.
          if (commit && placeholder?.parentElement === listWrapper && row.parentElement === listWrapper) {
            listWrapper.insertBefore(row, placeholder);
          }
          placeholder?.remove();
          layer?.remove();
          if (locked) this.setTaskDragLock(row, listWrapper, false);
          if (!commit) return;
          const order = readOrder();
          if (order.join("\n") === originalOrder.join("\n")) return;
          this.ensureRefactoredRuntime(this.settings.apiKey);
          this.setManualOrder(filters.join(","), order);
          this.switchBoardToManualSort(listWrapper);
          void this.savePluginData();
        },
      }, listWrapper);
      this.activeTaskDragCancel = cancel;
    };
  }

  private setupGlobalEventListeners() {
    if (this.globalEventListenersRegistered) return;
    this.globalEventListenersRegistered = true;

    this.registerDomEvent(this.app.workspace.containerEl, "click", (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target) return;
      // Don’t react to clicks in the file explorer
      if (target.closest(".workspace-split.mod-left-split")) return;
      if (target.closest(".fixed-chin")) return;
      if (!target.closest(".task-inner")) {
        this.clearSelectedTaskHighlight();
      }
    });
    // Cancel click inside modal
    this.registerDomEvent(activeDocument, "click", (ev: MouseEvent) => {
      const t = ev.target as HTMLElement | null;
      if (!t) return;

      // Common selectors
      const bySelector = t.closest(
        '.todoist-modal .btn-cancel, .todoist-modal [data-action="cancel"], .todoist-modal [data-cancel], .todoist-modal .cancel, .todoist-modal button[aria-label="Cancel"]'
      );

      // Fallback: any button whose text is “Cancel” inside the modal
      const btn = t.closest('button');
      const inModal = t.closest('.todoist-modal');
      const textLooksLikeCancel = btn && /\bcancel\b/i.test((btn.textContent || '').trim());

      if (bySelector || (inModal && textLooksLikeCancel)) {
        ev.preventDefault();
        ev.stopPropagation();
        this.closeAnyModal();
      }
    }, { capture: true });

    // Escape closes modal
    this.registerDomEvent(activeDocument, "keydown", (ev: KeyboardEvent) => {
      if (ev.key === 'Escape' && activeDocument.querySelector('.todoist-modal')) {
        ev.preventDefault();
        this.closeAnyModal();
      }
    });
  }

  clearSelectedTaskHighlight(): void {
    activeDocument.querySelectorAll(".selected-task").forEach((el) => {
      el.classList.remove("selected-task", "has-fixed-chin");
      void (el as HTMLElement).offsetWidth; // force reflow

      window.setTimeout(() => {
        const toolbar = el.querySelector("#mini-toolbar-wrapper");
        if (toolbar) toolbar.remove();
      }, 0); // delay toolbar removal until next frame
    });
    this.syncSelectedTaskState();
  }

  private syncSelectedTaskState(): void {
    activeDocument.body.classList.toggle(
      "tb-has-selected-task",
      activeDocument.querySelector(".todoist-board .selected-task") !== null
    );
  }


  /**
   * Completion checkbox. Feedback is immediate; if Todoist rejects the
   * completion the row and checkbox are restored. Ignores taps while busy.
   */
  createPriorityCheckbox(priority: number, onComplete: () => void | Promise<void>): HTMLInputElement {
    const checkbox = activeDocument.adoptNode(createEl("input"));
    checkbox.type = "checkbox";
    checkbox.className = "todoist-checkbox";
    checkbox.dataset.priority = String(priority);

    // Prevent task selection when clicking checkbox
    checkbox.addEventListener("click", (e) => {
      e.stopPropagation();
    });
    let busy = false;
    checkbox.addEventListener("change", () => {
      if (!checkbox.checked || busy) return;
      busy = true;
      checkbox.disabled = true;
      const row = checkbox.closest<HTMLElement>(".task");
      navigator.vibrate?.([20]);
      row?.classList.add("task-checked-anim", "completed", "tb-dimming");
      void (async () => {
        try {
          await onComplete();
        } catch {
          checkbox.checked = false;
          row?.classList.remove("task-checked-anim", "completed", "tb-dimming");
          new Notice("Could not complete task");
        } finally {
          busy = false;
          checkbox.disabled = false;
          window.setTimeout(() => row?.classList.remove("task-checked-anim"), 200);
        }
      })();
    });
    return checkbox;
  }

  public updateQueueView(active: boolean, listWrapper: HTMLElement): void {
    // Rows are direct children, or inside group sections when grouped.
    const rows = Array.from(listWrapper.querySelectorAll<HTMLDivElement>(
      ":scope > .task, :scope > .tb-group > .tb-group-body > .task",
    ));

    rows.forEach((r, i) => {
      const titleSpan = r.querySelector(
        ":scope > .task-scroll-wrapper > .task-inner > .task-content > .task-content-wrapper > .task-title",
      );
      if (!titleSpan) return;

      if (active) {
        if (i === 0) {
          r.classList.remove("queue-dimmed");
          r.classList.add("queue-focused");
          titleSpan.classList.add("queue-focused-title");
          r.scrollIntoView({ behavior: "smooth", block: "center", inline: "start" });
        } else {
          r.classList.add("queue-dimmed");
          r.classList.remove("queue-focused");
          titleSpan.classList.remove("queue-focused-title");
        }
      } else {
        r.classList.remove("queue-dimmed", "queue-focused");
        titleSpan.classList.remove("queue-focused-title");
      }
    });
  }
}
