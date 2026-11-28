import { ItemView, type WorkspaceLeaf } from "obsidian";
import { TODOIST_BOARD_VIEW_TYPE } from "./constants";
import { getDefaultFilter } from "./settings";
import { readJSON } from "./storage";
import type { Label, Project, TodoistBoardSettings, TodoistTask } from "./types";

export interface TodoistBoardViewPlugin {
  settings: TodoistBoardSettings;
  projectCache: Project[];
  labelCache: Label[];
  projectMap: Map<string, Project>;
  preloadFilters(): Promise<void>;
  fetchFilteredTasksFromREST(apiKey: string, filter: string): Promise<{
    results?: TodoistTask[];
    source?: "remote" | "cache" | "empty";
  }>;
  getViewTasks(filter: string): TodoistTask[];
  upsertTasks(filter: string, tasks: TodoistTask[]): void;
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
    container.setAttribute("id", "todoist-main-board");

    const plugin = this.plugin;
    const defaultFilter = getDefaultFilter(plugin.settings);
    plugin.settings.currentFilter = defaultFilter;
    container.setAttribute("data-current-filter", String(defaultFilter));

    if (plugin.getViewTasks(defaultFilter).length === 0) {
      await plugin.preloadFilters();
    }

    const response = await plugin.fetchFilteredTasksFromREST(plugin.settings.apiKey, defaultFilter);
    // Only a real Todoist answer replaces the cache (an empty remote list is valid).
    const live = Array.isArray(response?.results) ? response.results : [];
    const isRemote = response?.source === "remote";
    const cachedTasks = isRemote ? live : plugin.getViewTasks(defaultFilter);
    if (isRemote) plugin.upsertTasks(defaultFilter, cachedTasks);

    let projects = plugin.projectCache;
    let labels = plugin.labelCache;
    if (!Array.isArray(projects) || projects.length === 0) {
      projects = readJSON<Project[]>("todoistProjectsCache", []);
      plugin.projectCache = projects;
    }
    if (!Array.isArray(labels) || labels.length === 0) {
      labels = readJSON<Label[]>("todoistLabelsCache", []);
      plugin.labelCache = labels;
    }

    await plugin.renderTodoistBoard(container, `filter: ${defaultFilter}`, {}, plugin.settings.apiKey, {
      tasks: cachedTasks,
      projects,
      labels,
    });
  }

  async onClose() {
    // Obsidian handles the leaf disposal; plugin unload handles global cleanup.
  }
}
