import { ItemView, setIcon, type WorkspaceLeaf } from "obsidian";
import { TODOIST_BOARD_VIEW_TYPE } from "./constants";
import { getDefaultFilter } from "./settings";
import type { Label, Project, TodoistBoardSettings, TodoistTask } from "./types";

export interface TodoistBoardViewPlugin {
  settings: TodoistBoardSettings;
  projectCache: Project[];
  labelCache: Label[];
  projectMap: Map<string, Project>;
  preloadFilters(): Promise<void>;
  openAddTaskModal(filter?: string, description?: string): Promise<void>;
  fetchFilteredTasksFromREST(apiKey: string, filter: string): Promise<{
    results?: TodoistTask[];
    source?: "remote" | "cache" | "empty";
  }>;
  getViewTasks(filter: string): TodoistTask[];
  upsertTasks(filter: string, tasks: TodoistTask[], opts?: { silentSidebar?: boolean }): void;
  renderTodoistBoard(
    container: HTMLElement,
    source: string,
    ctx: Record<string, unknown>,
    apiKey: string,
    initialData?: { tasks: TodoistTask[]; projects: Project[]; labels: Label[] },
  ): void | Promise<void>;
}

export class TodoistBoardView extends ItemView {
  private readonly plugin: TodoistBoardViewPlugin;

  constructor(leaf: WorkspaceLeaf, plugin: TodoistBoardViewPlugin) {
    super(leaf);
    this.plugin = plugin;
    this.icon = "list-todo";
  }

  getViewType() {
    return TODOIST_BOARD_VIEW_TYPE;
  }

  getDisplayText() {
    return "Todoist Board";
  }

  getIcon() {
    return "list-todo";
  }

  async onOpen() {
    let container = this.containerEl.querySelector(".view-content") as HTMLElement;
    if (!container) {
      container = this.containerEl.createDiv({ cls: "view-content" });
    }
    container.empty?.();
    container.classList.add("todoist-board", "plugin-view");

    const plugin = this.plugin;
    this.addFloatingAddButton(container);
    const defaultFilter = getDefaultFilter(plugin.settings);
    plugin.settings.currentFilter = defaultFilter;
    container.setAttribute("data-current-filter", String(defaultFilter));
    container.setAttribute("data-board-ready", "1");

    const render = (tasks: TodoistTask[]) => plugin.renderTodoistBoard(
      container,
      `filter: ${defaultFilter}`,
      {},
      plugin.settings.apiKey,
      { tasks, projects: plugin.projectCache, labels: plugin.labelCache },
    );
    const stillShowingDefault = () => container.isConnected
      && container.getAttribute("data-current-filter") === String(defaultFilter);

    // Paint from cache right away (cold starts on mobile are slow); refresh behind it.
    const cached = plugin.getViewTasks(defaultFilter);
    if (cached.length) {
      await render(cached);
    } else {
      container.createDiv({ cls: "task-loading-state", text: "Loading tasks..." });
    }

    const response = await plugin.fetchFilteredTasksFromREST(plugin.settings.apiKey, defaultFilter);
    if (response?.source === "remote") {
      plugin.upsertTasks(defaultFilter, Array.isArray(response.results) ? response.results : [], { silentSidebar: true });
    }
    if (stillShowingDefault()) await render(plugin.getViewTasks(defaultFilter));

    // Warm the other tabs in the background.
    void plugin.preloadFilters();
  }

  /**
   * Todoist-style floating + at the bottom-right of the pane. It lives on the
   * leaf (which does not scroll), outside the board that re-renders, so it
   * stays put while tasks scroll underneath.
   */
  private addFloatingAddButton(board: HTMLElement) {
    this.containerEl.addClass("todoist-board-leaf");
    this.containerEl.querySelectorAll(":scope > .todoist-fab").forEach((el) => el.remove());
    // A div, not a <button>: Obsidian's mobile/tablet button styles override the
    // circle shape and size.
    const fab = this.containerEl.createDiv({
      cls: "todoist-fab",
      attr: { role: "button", tabindex: "0", "aria-label": "Add task" },
    });
    setIcon(fab, "plus");
    const open = (event: Event) => {
      event.preventDefault();
      event.stopPropagation();
      // Pass the open tab, so e.g. adding from Today defaults the due date to today.
      void this.plugin.openAddTaskModal(board.getAttribute("data-current-filter") || undefined);
    };
    this.registerDomEvent(fab, "click", open);
    this.registerDomEvent(fab, "keydown", (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") open(event);
    });
  }

  async onClose() {
    // Obsidian handles the leaf disposal; plugin unload handles global cleanup.
  }
}
