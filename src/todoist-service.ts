import { requestUrl } from "obsidian";
import type { RequestUrlParam, RequestUrlResponse } from "obsidian";
import { DateTime } from "luxon";
import { rescheduleTaskDue, toSyncTaskDue } from "./task-dates";
import { wikilinksToObsidianUris } from "./obsidian-links";
import type { ObsidianLinkContext } from "./obsidian-links";
import { delay, startTimer, stopTimer } from "./timers";
import type { ActionResult, Label, Project, Task, TodoistDue, TodoistMetadata, TodoistSection, TodoistTask } from "./types";

export interface TodoistServiceOptions {
  getCachedTasks?: (filterKey: string) => TodoistTask[];
  getObsidianLinkContext?: () => ObsidianLinkContext;
  /** Overridable for tests. */
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
  now?: () => number;
}

export interface TodoistPageOptions {
  cursor?: string | null;
  limit?: number;
  /** Pages to follow when no cursor is given (each up to `limit` tasks). */
  maxPages?: number;
}

export type ApiKeyCheck = "valid" | "invalid" | "unreachable";

/** Todoist accepts at most 200 items per page. */
export const MAX_PAGE_SIZE = 200;
export const DEFAULT_MAX_FILTER_PAGES = 5;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_RETRIES = 2;
/** Longer waits are not slept through; the caller gets the error and a cooldown starts. */
const MAX_RETRY_WAIT_MS = 15_000;
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 30_000;

/** "always": safe to resend (reads, idempotent writes, uuid'd sync commands).
 *  "rate-limit-only": resend only after a 429, which Todoist did not process. */
type RetryMode = "always" | "rate-limit-only";

export class TodoistTimeoutError extends Error {
  readonly endpoint: string;

  constructor(endpoint: string, timeoutMs: number) {
    super(`[Todoist Board] Todoist request timed out after ${timeoutMs}ms for ${endpoint}`);
    this.name = "TodoistTimeoutError";
    this.endpoint = endpoint;
  }
}

/**
 * The API takes one filter per request, but Todoist's UI lets users write
 * several separated by commas ("today, overdue"). Split on top-level commas,
 * honouring parentheses, quotes and backslash escapes.
 */
export function splitFilterQuery(query: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < query.length; i += 1) {
    const char = query[i];
    if (char === "\\" && i + 1 < query.length) {
      current += char + query[i + 1];
      i += 1;
      continue;
    }
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "(") {
      depth += 1;
    } else if (char === ")") {
      depth = Math.max(0, depth - 1);
    } else if (char === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts.length ? parts : [query.trim()];
}

export interface TodoistTaskFetchResult {
  results: TodoistTask[];
  source: "remote" | "cache" | "empty";
  nextCursor?: string | null;
  hasMore?: boolean;
  error?: TodoistRequestError;
}

export class TodoistRequestError extends Error {
  readonly status: number;
  readonly endpoint: string;
  readonly responseText: string;
  /** Todoist's machine-readable error tag (API v1 JSON errors), when present. */
  readonly errorTag?: string;
  /** Seconds to wait before retrying, from `error_extra.retry_after`, when present. */
  readonly retryAfter?: number;

  constructor(endpoint: string, status: number, responseText = "") {
    super(`[Todoist Board] Todoist request failed ${status} for ${endpoint}: ${responseText}`);
    this.name = "TodoistRequestError";
    this.status = status;
    this.endpoint = endpoint;
    this.responseText = responseText;
    const details = parseErrorBody(responseText);
    this.errorTag = details.errorTag;
    this.retryAfter = details.retryAfter;
  }
}

function parseErrorBody(responseText: string): { errorTag?: string; retryAfter?: number } {
  try {
    const body = asRecord(JSON.parse(responseText));
    const extra = asRecord(body.error_extra);
    const retryAfter = numberValue(extra.retry_after);
    return {
      errorTag: stringValue(body.error_tag),
      retryAfter: retryAfter !== undefined && retryAfter >= 0 ? retryAfter : undefined,
    };
  } catch {
    return {};
  }
}

export interface AddTaskArgs {
  content: string;
  description?: string;
  projectId?: string;
  project_id?: string;
  sectionId?: string;
  section_id?: string;
  parentId?: string;
  parent_id?: string;
  labels?: string[];
  priority?: number;
  dueString?: string;
  due_string?: string;
  dueDate?: string;
  due_date?: string;
  dueDatetime?: string;
  due_datetime?: string;
  dueLang?: string;
  due_lang?: string;
  assigneeId?: number | string | null;
  assignee_id?: number | string | null;
  duration?: number | null;
  durationUnit?: string | null;
  duration_unit?: string | null;
  deadlineDate?: string | null;
  deadline_date?: string | null;
  order?: number | null;
}

export interface TodoistApiShim {
  getTasksByFilter(args: { query: string }): Promise<TodoistTask[]>;
  getProjects(): Promise<Project[]>;
  getSections(args: { projectId: string }): Promise<TodoistSection[]>;
  getLabels(): Promise<Label[]>;
  addTask(args: AddTaskArgs): Promise<TodoistTask>;
  updateTask(taskId: string, args: Record<string, unknown>): Promise<ActionResult<TodoistTask | null>>;
  getTask(taskId: string): Promise<Task>;
  getProject(projectId: string): Promise<Project>;
  closeTask(taskId: string): Promise<ActionResult>;
  moveTasks(taskIds: string[], args: { projectId: string }): Promise<unknown>;
}

type RequestOptions = {
  method?: "GET" | "POST" | "DELETE";
  query?: Record<string, string | number | boolean | null | undefined>;
  body?: Record<string, unknown>;
  retry?: RetryMode;
};

const API_BASE = "https://api.todoist.com/api/v1";

interface PaginatedResponse<T> {
  results?: T[];
  next_cursor?: string | null;
  nextCursor?: string | null;
}

type TodoistPayload = Record<string, unknown>;

function asRecord(value: unknown): TodoistPayload {
  return value !== null && typeof value === "object" ? value as TodoistPayload : {};
}

function firstPresent(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null);
}

function stringValue(...values: unknown[]): string | undefined {
  const value = firstPresent(...values);
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : undefined;
}

function nullableStringValue(...values: unknown[]): string | null {
  const value = firstPresent(...values);
  return typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : null;
}

function numberValue(...values: unknown[]): number | undefined {
  const value = firstPresent(...values);
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function booleanValue(...values: unknown[]): boolean | undefined {
  const value = firstPresent(...values);
  return typeof value === "boolean" ? value : undefined;
}

function stringArrayValue(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.map(String) : undefined;
}

function normalizeApiToken(apiKey: string): string {
  return String(apiKey || "")
    .trim()
    .replace(/^Bearer\s+/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
}

function createCommandUuid(): string {
  try {
    return window.crypto.randomUUID();
  } catch {
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }
}

function toTodoistUrl(path: string, query?: RequestOptions["query"]): string {
  const url = new URL(`${API_BASE}${path}`);
  for (const [key, value] of Object.entries(query || {})) {
    if (value === undefined || value === null || value === "") continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export function isTodoistRequestError(error: unknown): error is TodoistRequestError {
  return error instanceof TodoistRequestError;
}

export function normalizeDue(due: unknown): TodoistDue | null {
  if (!due || typeof due !== "object") return null;
  const record = asRecord(due);
  return {
    ...record,
    date: stringValue(record.date),
    datetime: stringValue(record.datetime),
    string: stringValue(record.string),
    timezone: stringValue(record.timezone),
    lang: stringValue(record.lang),
    time: stringValue(record.time),
    isRecurring: booleanValue(record.isRecurring, record.is_recurring),
    is_recurring: booleanValue(record.is_recurring, record.isRecurring),
  };
}

export function normalizeTask(task: unknown): TodoistTask {
  const record = asRecord(task);
  const id = stringValue(record.id) ?? "";
  return {
    ...record,
    id,
    content: stringValue(record.content) ?? "",
    description: stringValue(record.description),
    url: stringValue(record.url) ?? (id ? `https://app.todoist.com/app/task/${id}` : undefined),
    projectId: stringValue(record.projectId, record.project_id),
    sectionId: nullableStringValue(record.sectionId, record.section_id),
    parentId: nullableStringValue(record.parentId, record.parent_id),
    labels: stringArrayValue(record.labels),
    priority: numberValue(record.priority),
    commentCount: numberValue(record.commentCount, record.comment_count),
    creatorId: stringValue(record.creatorId, record.creator_id),
    addedByUid: stringValue(record.addedByUid, record.added_by_uid),
    assignedByUid: stringValue(record.assignedByUid, record.assigned_by_uid),
    responsibleUid: nullableStringValue(record.responsibleUid, record.responsible_uid),
    assigneeId: nullableStringValue(record.assigneeId, record.assignee_id),
    assignerId: nullableStringValue(record.assignerId, record.assigner_id),
    createdAt: stringValue(record.createdAt, record.created_at),
    addedAt: stringValue(record.addedAt, record.added_at),
    updatedAt: stringValue(record.updatedAt, record.updated_at),
    completedAt: nullableStringValue(record.completedAt, record.completed_at),
    completedByUid: nullableStringValue(record.completedByUid, record.completed_by_uid),
    isCompleted: booleanValue(record.isCompleted, record.is_completed, record.checked),
    isDeleted: booleanValue(record.isDeleted, record.is_deleted),
    isCollapsed: booleanValue(record.isCollapsed, record.is_collapsed),
    childOrder: numberValue(record.childOrder, record.child_order),
    dayOrder: numberValue(record.dayOrder, record.day_order),
    noteCount: numberValue(record.noteCount, record.note_count),
    due: normalizeDue(record.due),
    deadline: asRecord(record.deadline),
  };
}

export function normalizeProject(project: unknown): Project {
  const record = asRecord(project);
  return {
    ...record,
    id: stringValue(record.id) ?? "",
    name: stringValue(record.name) ?? "",
    color: stringValue(record.color) ?? numberValue(record.color),
    parentId: nullableStringValue(record.parentId, record.parent_id),
    commentCount: numberValue(record.commentCount, record.comment_count),
    isShared: booleanValue(record.isShared, record.is_shared),
    isFavorite: booleanValue(record.isFavorite, record.is_favorite),
    isInboxProject: booleanValue(record.isInboxProject, record.is_inbox_project, record.inbox_project),
    isTeamInbox: booleanValue(record.isTeamInbox, record.is_team_inbox),
    isArchived: booleanValue(record.isArchived, record.is_archived),
    isDeleted: booleanValue(record.isDeleted, record.is_deleted),
    isCollapsed: booleanValue(record.isCollapsed, record.is_collapsed),
    canAssignTasks: booleanValue(record.canAssignTasks, record.can_assign_tasks),
    canComment: booleanValue(record.canComment, record.can_comment),
    childOrder: numberValue(record.childOrder, record.child_order),
    defaultOrder: numberValue(record.defaultOrder, record.default_order),
    createdAt: stringValue(record.createdAt, record.created_at),
    updatedAt: stringValue(record.updatedAt, record.updated_at),
    viewStyle: stringValue(record.viewStyle, record.view_style),
    url: stringValue(record.url),
  };
}

export function normalizeLabel(label: unknown): Label {
  const record = asRecord(label);
  return {
    ...record,
    id: stringValue(record.id) ?? "",
    name: stringValue(record.name) ?? "",
    color: stringValue(record.color) ?? numberValue(record.color),
    order: numberValue(record.order),
    isFavorite: booleanValue(record.isFavorite, record.is_favorite),
  };
}

export function normalizeSection(section: unknown): TodoistSection {
  const record = asRecord(section);
  return {
    ...record,
    id: stringValue(record.id) ?? "",
    name: stringValue(record.name) ?? "",
    projectId: stringValue(record.projectId, record.project_id),
    order: numberValue(record.order),
    sectionOrder: numberValue(record.sectionOrder, record.section_order),
    isCollapsed: booleanValue(record.isCollapsed, record.is_collapsed),
    isArchived: booleanValue(record.isArchived, record.is_archived),
    isDeleted: booleanValue(record.isDeleted, record.is_deleted),
    addedAt: stringValue(record.addedAt, record.added_at),
    updatedAt: stringValue(record.updatedAt, record.updated_at),
    archivedAt: nullableStringValue(record.archivedAt, record.archived_at),
  };
}

export function toRestTaskPayload(args: Partial<AddTaskArgs> | Record<string, unknown>, linkContext?: ObsidianLinkContext): Record<string, unknown> {
  const source = asRecord(args);
  const payload: Record<string, unknown> = {};
  const copy = (from: string, to: string = from) => {
    if (source[from] !== undefined) payload[to] = source[from];
  };

  copy("content");
  copy("description");
  for (const field of ["content", "description"]) {
    if (typeof payload[field] === "string") {
      payload[field] = wikilinksToObsidianUris(payload[field], linkContext);
    }
  }
  copy("labels");
  copy("priority");
  copy("projectId", "project_id");
  copy("project_id");
  copy("sectionId", "section_id");
  copy("section_id");
  copy("parentId", "parent_id");
  copy("parent_id");
  copy("dueString", "due_string");
  copy("due_string");
  copy("dueDate", "due_date");
  copy("due_date");
  copy("dueDatetime", "due_datetime");
  copy("due_datetime");
  copy("dueLang", "due_lang");
  copy("due_lang");
  copy("assigneeId", "assignee_id");
  copy("assignee_id");
  copy("duration");
  copy("durationUnit", "duration_unit");
  copy("duration_unit");
  copy("deadlineDate", "deadline_date");
  copy("deadline_date");
  copy("order");
  copy("childOrder", "child_order");
  copy("child_order");
  copy("isCollapsed", "is_collapsed");
  copy("is_collapsed");
  copy("dayOrder", "day_order");
  copy("day_order");
  return payload;
}

export function toSyncTaskArgs(taskId: string, args: Partial<AddTaskArgs> | Record<string, unknown>, linkContext?: ObsidianLinkContext): Record<string, unknown> {
  const source = asRecord(args);
  const payload = toRestTaskPayload(args, linkContext);
  const syncArgs: Record<string, unknown> = { id: String(taskId) };

  const copy = (from: string, to: string = from) => {
    if (payload[from] !== undefined) syncArgs[to] = payload[from];
  };

  copy("content");
  copy("description");
  copy("labels");
  copy("priority");
  copy("duration");
  copy("duration_unit");
  copy("child_order");
  copy("is_collapsed");
  copy("day_order");

  if (source.due !== undefined) {
    syncArgs.due = source.due === null ? null : toSyncTaskDue(asRecord(source.due));
  } else if (payload.due_string === null || payload.due_date === null || payload.due_datetime === null) {
    syncArgs.due = null;
  } else {
    const due: Record<string, unknown> = {};
    if (payload.due_string !== undefined) due.string = payload.due_string;
    if (payload.due_date !== undefined) due.date = payload.due_date;
    if (payload.due_datetime !== undefined) due.date = payload.due_datetime;
    if (Object.keys(due).length) syncArgs.due = due;
  }
  if (payload.due_lang !== undefined && syncArgs.due && typeof syncArgs.due === "object") {
    (syncArgs.due as Record<string, unknown>).lang = payload.due_lang;
  }

  if (payload.deadline_date !== undefined) {
    syncArgs.deadline = payload.deadline_date === null ? null : { date: payload.deadline_date };
  }

  return syncArgs;
}

export class TodoistService {
  private apiKey: string;
  private readonly options: TodoistServiceOptions;
  private readonly inflight = new Map<string, Promise<RequestUrlResponse>>();
  private cooldownUntil = 0;

  constructor(apiKey: string, options: TodoistServiceOptions = {}) {
    this.apiKey = normalizeApiToken(apiKey);
    this.options = options;
  }

  setApiKey(apiKey: string) {
    const next = normalizeApiToken(apiKey);
    if (next !== this.apiKey) this.cooldownUntil = 0;
    this.apiKey = next;
  }

  getApi(): TodoistApiShim {
    return {
      getTasksByFilter: ({ query }) => this.fetchFilteredTasks(query).then((result) => result.results),
      getProjects: () => this.getProjects(),
      getSections: ({ projectId }) => this.getSections(projectId),
      getLabels: () => this.getLabels(),
      addTask: (args) => this.addTask(args),
      updateTask: (taskId, args) => this.updateTask(taskId, args),
      getTask: (taskId) => this.getTask(taskId),
      getProject: (projectId) => this.getProject(projectId),
      closeTask: (taskId) => this.completeTask(taskId),
      moveTasks: async (taskIds, args) => {
        if (!taskIds.length) return null;
        return this.moveTask(taskIds[0], args.projectId);
      },
    };
  }

  async fetchFilteredTasks(filterKey: string, options: TodoistPageOptions = {}): Promise<TodoistTaskFetchResult> {
    const key = String(filterKey || "today");
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      return { results: this.getCachedTasks(key), source: "cache" as const };
    }

    const limit = Math.min(Math.max(Number(options.limit) || MAX_PAGE_SIZE, 1), MAX_PAGE_SIZE);
    try {
      const queries = splitFilterQuery(key);
      if (options.cursor) {
        // "Load more": continue the single query the cursor belongs to.
        const page = await this.requestPaginatedPage<unknown>("/tasks/filter", {
          query: { query: queries.length === 1 ? queries[0] : key, limit, cursor: options.cursor },
        });
        return {
          results: page.results.map(normalizeTask),
          source: "remote" as const,
          nextCursor: page.nextCursor,
          hasMore: Boolean(page.nextCursor),
        };
      }

      const maxPages = Math.max(1, Number(options.maxPages) || DEFAULT_MAX_FILTER_PAGES);
      const seen = new Set<string>();
      const results: TodoistTask[] = [];
      let nextCursor: string | null = null;
      let hasMore = false;
      for (const query of queries) {
        const part = await this.fetchFilterPages(query, limit, maxPages);
        for (const task of part.results) {
          if (seen.has(task.id)) continue;
          seen.add(task.id);
          results.push(task);
        }
        if (part.nextCursor) {
          hasMore = true;
          // A cursor only continues one query, so it is offered for single queries.
          if (queries.length === 1) nextCursor = part.nextCursor;
        }
      }
      return { results, source: "remote" as const, nextCursor, hasMore };
    } catch (error) {
      if (isTodoistRequestError(error)) throw error;
      const cached = this.getCachedTasks(key);
      return { results: cached, source: cached.length ? "cache" as const : "empty" as const };
    }
  }

  private async fetchFilterPages(query: string, limit: number, maxPages: number) {
    const results: TodoistTask[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page += 1) {
      const response: { results: unknown[]; nextCursor: string | null } = await this.requestPaginatedPage<unknown>("/tasks/filter", {
        query: { query, limit, cursor: cursor ?? undefined },
      });
      results.push(...response.results.map(normalizeTask));
      cursor = response.nextCursor;
      if (!cursor) break;
    }
    return { results, nextCursor: cursor };
  }

  /** Projects, every section (one paginated call, not one per project) and labels. Throws on failure. */
  async fetchMetadata(): Promise<TodoistMetadata> {
    const [projects, sections, labels] = await Promise.all([
      this.getProjects(),
      this.getAllSections(),
      this.getLabels(),
    ]);
    return { projects, sections, labels };
  }

  /** Distinguishes a rejected token from a connection problem. Never retries. */
  async checkApiKey(apiKey: string): Promise<ApiKeyCheck> {
    try {
      const response = await this.withTimeout(requestUrl({
        url: toTodoistUrl("/projects", { limit: 1 }),
        method: "GET",
        headers: { Authorization: this.authHeader(apiKey), Accept: "application/json" },
        throw: false,
      }), "/projects");
      if (response.status >= 200 && response.status < 300) return "valid";
      if (response.status === 401 || response.status === 403) return "invalid";
      return "unreachable";
    } catch {
      return "unreachable";
    }
  }

  async validateApiKey(apiKey: string): Promise<boolean> {
    return (await this.checkApiKey(apiKey)) === "valid";
  }

  async getProjects(): Promise<Project[]> {
    const projects = await this.requestPage<unknown>("/projects");
    return projects.map(normalizeProject);
  }

  async getSections(projectId: string): Promise<TodoistSection[]> {
    const sections = await this.requestPage<unknown>("/sections", { query: { project_id: projectId } });
    return sections.map(normalizeSection);
  }

  async getAllSections(): Promise<TodoistSection[]> {
    const sections = await this.requestPage<unknown>("/sections");
    return sections.map(normalizeSection);
  }

  async getLabels(): Promise<Label[]> {
    const labels = await this.requestPage<unknown>("/labels");
    return labels.map(normalizeLabel);
  }

  async addTask(args: AddTaskArgs): Promise<TodoistTask> {
    const task = await this.request<unknown>("/tasks", {
      method: "POST",
      body: toRestTaskPayload(args, this.options.getObsidianLinkContext?.()),
      retry: "rate-limit-only", // resending a create after a 5xx could duplicate the task
    });
    return normalizeTask(task);
  }

  async updateTask(taskId: string, args: Record<string, unknown>): Promise<ActionResult<TodoistTask | null>> {
    // REST's scalar date fields cannot carry all recurrence/timezone metadata.
    if (args.due !== undefined) {
      await this.syncUpdateTask(taskId, args);
      return { ok: true, data: null };
    }
    try {
      const response = await this.request<unknown>(`/tasks/${encodeURIComponent(String(taskId))}`, {
        method: "POST",
        body: toRestTaskPayload(args, this.options.getObsidianLinkContext?.()),
        // A 5xx falls back to /sync below (which retries itself), so only wait out rate limits here.
        retry: "rate-limit-only",
      });
      return { ok: true, data: response ? normalizeTask(response) : null };
    } catch (error) {
      // A 4xx (bad token, bad input, rate limit, missing task) fails the same way
      // over /sync, so only fall back for server errors and network failures.
      if (isTodoistRequestError(error) && error.status < 500) throw error;
      await this.syncUpdateTask(taskId, args);
      return { ok: true, data: null, error };
    }
  }

  async getTask(taskId: string): Promise<Task> {
    return normalizeTask(await this.request<unknown>(`/tasks/${encodeURIComponent(String(taskId))}`));
  }

  async getProject(projectId: string): Promise<Project> {
    return normalizeProject(await this.request<unknown>(`/projects/${encodeURIComponent(String(projectId))}`));
  }

  async completeTask(taskId: string): Promise<ActionResult> {
    // Not resent after a 5xx: closing a recurring task twice would skip an occurrence.
    await this.request<void>(`/tasks/${encodeURIComponent(String(taskId))}/close`, { method: "POST", retry: "rate-limit-only" });
    return { ok: true };
  }

  async reopenTask(taskId: string): Promise<ActionResult> {
    await this.request<void>(`/tasks/${encodeURIComponent(String(taskId))}/reopen`, { method: "POST", retry: "always" });
    return { ok: true };
  }

  async moveTask(taskId: string, projectId: string) {
    return this.moveTaskREST(taskId, { project_id: String(projectId) });
  }

  async moveTaskREST(
    taskId: string,
    payload: { project_id?: string | null; section_id?: string | null; parent_id?: string | null },
  ) {
    const task = await this.request<unknown>(`/tasks/${encodeURIComponent(String(taskId))}/move`, {
      method: "POST",
      body: payload,
      retry: "always",
    });
    return task ? normalizeTask(task) : null;
  }

  async scheduleTask(
    taskId: string,
    dueStringOrDate: { due_string?: string; due_date?: string },
    task?: Task,
    timezone = "local",
  ) {
    const current = task ?? await this.getTask(taskId);
    let date = dueStringOrDate.due_date;
    const relative = dueStringOrDate.due_string?.trim().toLowerCase();
    if (!date && (relative === "today" || relative === "tomorrow")) {
      const now = DateTime.now().setZone(timezone);
      if (!now.isValid) throw new Error("Invalid scheduling timezone");
      date = (relative === "tomorrow" ? now.plus({ days: 1 }) : now).toISODate() || undefined;
    }
    if (!date && relative && /^\d{4}-\d{2}-\d{2}$/.test(relative)) date = relative;
    const due = date ? rescheduleTaskDue(current.due, date, timezone) : undefined;
    const result = await this.syncUpdateTask(taskId, due ? { due } : dueStringOrDate);
    return { ...result, due };
  }

  async updatePriority(taskId: string, priority: number) {
    return this.syncUpdateTask(taskId, { priority });
  }

  async deleteTask(taskId: string) {
    const path = `/tasks/${encodeURIComponent(String(taskId))}`;
    return this.send(path, {
      url: toTodoistUrl(path),
      method: "DELETE",
      headers: { Authorization: this.authHeader() },
    }, "rate-limit-only");
  }

  async postRestTask(taskId: string, body: Record<string, unknown>) {
    const path = `/tasks/${encodeURIComponent(String(taskId))}`;
    return this.send(path, {
      url: toTodoistUrl(path),
      method: "POST",
      headers: { Authorization: this.authHeader(), "Content-Type": "application/json" },
      body: JSON.stringify(toRestTaskPayload(body)),
    }, "always");
  }

  /**
   * The one place requests are sent. Requests never throw on HTTP status
   * (`throw: false`); non-2xx becomes TodoistRequestError. Adds a timeout,
   * retries with backoff (honouring Todoist's retry_after), a cooldown after
   * rate limiting, and shares identical in-flight GETs.
   */
  private send(endpoint: string, params: RequestUrlParam, retry: RetryMode): Promise<RequestUrlResponse> {
    const shareKey = (params.method || "GET") === "GET" ? `${params.url}\n${String(params.headers?.Authorization ?? "")}` : null;
    if (shareKey) {
      const existing = this.inflight.get(shareKey);
      if (existing) return existing;
    }

    const run = (async () => {
      for (let attempt = 0; ; attempt += 1) {
        const now = this.now();
        if (now < this.cooldownUntil) {
          const seconds = Math.ceil((this.cooldownUntil - now) / 1000);
          throw new TodoistRequestError(endpoint, 429, JSON.stringify({
            error: "Rate limited; waiting before retrying",
            error_tag: "LIMITS_REACHED",
            error_extra: { retry_after: seconds },
          }));
        }

        let response: RequestUrlResponse;
        try {
          response = await this.withTimeout(requestUrl({ ...params, throw: false }), endpoint);
        } catch (error) {
          // Network failure: one quick retry for safe requests, never after a timeout.
          if (retry === "always" && attempt === 0 && !(error instanceof TodoistTimeoutError)) {
            await this.sleep(800);
            continue;
          }
          throw error;
        }

        if (response.status >= 200 && response.status < 300) return response;
        const error = new TodoistRequestError(endpoint, response.status, response.text);
        const retryable = error.status === 429 || (error.status >= 500 && retry === "always");
        const wait = error.retryAfter !== undefined
          ? error.retryAfter * 1000
          : 1000 * 3 ** attempt + Math.floor(Math.random() * 250);
        if (!retryable || attempt >= MAX_RETRIES || wait > MAX_RETRY_WAIT_MS) {
          if (error.status === 429) {
            this.cooldownUntil = this.now() + Math.max(wait, DEFAULT_RATE_LIMIT_COOLDOWN_MS);
          }
          throw error;
        }
        await this.sleep(wait);
      }
    })();

    if (shareKey) {
      this.inflight.set(shareKey, run);
      const clear = () => {
        if (this.inflight.get(shareKey) === run) this.inflight.delete(shareKey);
      };
      run.then(clear, clear);
    }
    return run;
  }

  private withTimeout<T>(promise: Promise<T>, endpoint: string): Promise<T> {
    const timeoutMs = this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timer: number | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = startTimer(() => reject(new TodoistTimeoutError(endpoint, timeoutMs)), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => stopTimer(timer));
  }

  private sleep(ms: number): Promise<void> {
    if (this.options.sleep) return this.options.sleep(ms);
    return delay(ms);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const method = options.method || "GET";
    const response = await this.send(path, {
      url: toTodoistUrl(path, options.query),
      method,
      headers: {
        Authorization: this.authHeader(),
        Accept: "application/json",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
      },
      body: options.body ? JSON.stringify(options.body) : undefined,
    }, options.retry ?? (method === "GET" ? "always" : "rate-limit-only"));
    const raw = response.text || "";
    return raw ? JSON.parse(raw) as T : undefined as T;
  }

  private async requestPage<T>(path: string, options: RequestOptions = {}): Promise<T[]> {
    const results: T[] = [];
    let cursor: string | null | undefined = undefined;

    do {
      const query: RequestOptions["query"] = {
        ...options.query,
        limit: options.query?.limit ?? MAX_PAGE_SIZE,
        cursor,
      };
      const response: PaginatedResponse<T> | T[] = await this.request<PaginatedResponse<T> | T[]>(path, {
        ...options,
        query,
      });

      if (Array.isArray(response)) {
        results.push(...response);
        return results;
      }

      results.push(...(Array.isArray(response?.results) ? response.results : []));
      cursor = response?.next_cursor ?? response?.nextCursor ?? null;
    } while (cursor);

    return results;
  }

  private async requestPaginatedPage<T>(path: string, options: RequestOptions = {}) {
    const response = await this.request<PaginatedResponse<T> | T[]>(path, options);
    if (Array.isArray(response)) {
      return { results: response, nextCursor: null };
    }
    return {
      results: Array.isArray(response?.results) ? response.results : [],
      nextCursor: response?.next_cursor ?? response?.nextCursor ?? null,
    };
  }

  private async syncUpdateTask(taskId: string, args: Record<string, unknown>) {
    const uuid = createCommandUuid();
    const response = await this.syncCommand({
      type: "item_update",
      uuid,
      args: toSyncTaskArgs(taskId, args, this.options.getObsidianLinkContext?.()),
    });
    const syncStatus = asRecord(response.sync_status);
    const status = syncStatus[uuid];
    if (status === undefined) {
      throw new Error("[Todoist Board] Todoist sync item_update missing command status");
    }
    if (status !== "ok") {
      throw new Error(`[Todoist Board] Todoist sync item_update failed: ${JSON.stringify(status)}`);
    }
    return { status: 200, text: JSON.stringify(response), json: response };
  }

  private async syncCommand(command: Record<string, unknown>): Promise<Record<string, unknown>> {
    // The command uuid makes resending safe: Todoist applies each uuid once.
    const response = await this.send("/sync", {
      url: `${API_BASE}/sync`,
      method: "POST",
      headers: {
        Authorization: this.authHeader(),
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        commands: JSON.stringify([command]),
      }).toString(),
    }, "always");
    const raw = response.text || "";
    return raw ? asRecord(JSON.parse(raw)) : {};
  }

  private authHeader(apiKey = this.apiKey): string {
    return `Bearer ${normalizeApiToken(apiKey)}`;
  }

  private getCachedTasks(filterKey: string): TodoistTask[] {
    try {
      return this.options.getCachedTasks?.(filterKey) || [];
    } catch {
      return [];
    }
  }
}
