import type { TaskStoreSnapshot, TodoistTask } from "./types";
import { TodoistBoardStorage } from "./storage";
import { taskFingerprint } from "./task-fingerprint";
import { startTimer, stopTimer } from "./timers";

export interface TaskStoreOptions {
  /**
   * Batch localStorage writes: each write serialises the whole store and runs
   * on the main thread, and a single render can upsert several times.
   * 0 (default) writes immediately.
   */
  persistDelayMs?: number;
}

export interface UpsertOptions {
  preferExisting?: boolean;
}

/**
 * A filter cache this much older than the most recently refreshed one is no
 * longer in use (e.g. its code block was deleted) and is dropped. Measured
 * against the newest refresh, not the clock, so a long offline gap keeps the cache.
 */
export const STALE_FILTER_MS = 30 * 24 * 60 * 60 * 1000;

export class TaskStore {
  private snapshot: TaskStoreSnapshot = {
    tasksById: {},
    filterIndex: {},
    taskCache: {},
    timestamps: {},
  };
  private readonly storage: TodoistBoardStorage;
  private readonly persistDelayMs: number;
  private persistTimer: number | undefined;

  constructor(storage: TodoistBoardStorage, options: TaskStoreOptions = {}) {
    this.storage = storage;
    this.persistDelayMs = Math.max(0, options.persistDelayMs ?? 0);
  }

  hydrate(filterKeys: string[] = []) {
    this.snapshot = this.storage.loadTaskSnapshot(filterKeys);
    if (this.prune()) this.storage.saveTaskSnapshot(this.snapshot);
  }

  /**
   * Keep only tasks some filter still lists. Tasks completed or deleted outside
   * the plugin otherwise linger forever: they reappear as ghost subtasks and grow
   * localStorage until it hits the (small, on mobile) quota.
   */
  prune(): boolean {
    let changed = false;
    const { filterIndex, taskCache, timestamps, tasksById } = this.snapshot;
    const newest = Math.max(0, ...Object.values(timestamps).map((stamp) => Number(stamp) || 0));
    for (const key of new Set([...Object.keys(filterIndex), ...Object.keys(taskCache)])) {
      const stamp = Number(timestamps[key] || 0);
      if (stamp && newest - stamp > STALE_FILTER_MS) {
        delete filterIndex[key];
        delete taskCache[key];
        delete timestamps[key];
        changed = true;
      }
    }

    const referenced = new Set<string>();
    for (const ids of Object.values(filterIndex)) {
      for (const id of Array.isArray(ids) ? ids : []) referenced.add(String(id));
    }
    for (const tasks of Object.values(taskCache)) {
      for (const task of Array.isArray(tasks) ? tasks : []) referenced.add(String(task?.id ?? ""));
    }
    for (const id of Object.keys(tasksById)) {
      if (!referenced.has(id)) {
        delete tasksById[id];
        changed = true;
      }
    }
    return changed;
  }

  get tasksById() {
    return this.snapshot.tasksById;
  }

  get filterIndex() {
    return this.snapshot.filterIndex;
  }

  get taskCache() {
    return this.snapshot.taskCache;
  }

  get timestamps() {
    return this.snapshot.timestamps;
  }

  getSnapshot(): TaskStoreSnapshot {
    return this.snapshot;
  }

  upsert(filterKey: string, tasks: TodoistTask[], options: UpsertOptions = {}) {
    const key = String(filterKey);
    const previousIds = Array.isArray(this.snapshot.filterIndex[key])
      ? this.snapshot.filterIndex[key].slice()
      : [];
    const previousPrints = previousIds.map((id) => taskFingerprint(this.snapshot.tasksById[id]));
    const ids: string[] = [];
    const normalizedTasks: TodoistTask[] = [];

    for (const task of Array.isArray(tasks) ? tasks : []) {
      const id = String(task?.id ?? "");
      if (!id) continue;
      if (!(options.preferExisting && this.snapshot.tasksById[id])) {
        this.snapshot.tasksById[id] = task;
      }
      ids.push(id);
      normalizedTasks.push(this.snapshot.tasksById[id]);
    }

    this.snapshot.filterIndex[key] = ids;
    this.snapshot.taskCache[key] = normalizedTasks;
    this.snapshot.timestamps[key] = Date.now();
    this.prune();
    this.persist();

    // Content-aware: a renamed or rescheduled task is a change too.
    const changed = previousIds.length !== ids.length
      || previousIds.some((id, index) => id !== ids[index])
      || normalizedTasks.some((task, index) => taskFingerprint(task) !== previousPrints[index]);
    return { changed, ids };
  }

  /** Replace one task's fields everywhere it is listed (e.g. after a local edit). */
  updateTask(taskId: string, patch: Partial<TodoistTask>): TodoistTask | undefined {
    const id = String(taskId);
    const current = this.snapshot.tasksById[id];
    if (!current) return undefined;
    const next = { ...current, ...patch, id: current.id } as TodoistTask;
    this.snapshot.tasksById[id] = next;
    for (const key of Object.keys(this.snapshot.taskCache)) {
      const list = this.snapshot.taskCache[key];
      if (!Array.isArray(list)) continue;
      const index = list.findIndex((task) => String(task?.id ?? "") === id);
      if (index >= 0) list[index] = next;
    }
    this.persist();
    return next;
  }

  /** Ids of a task and all its known descendants (Todoist completes/deletes them together). */
  collectWithDescendants(taskId: string): string[] {
    const root = String(taskId);
    const childrenOf = new Map<string, string[]>();
    for (const task of Object.values(this.snapshot.tasksById)) {
      const parent = String(task?.parentId ?? (task as { parent_id?: string | null })?.parent_id ?? "");
      if (!parent) continue;
      const list = childrenOf.get(parent) ?? [];
      list.push(String(task.id));
      childrenOf.set(parent, list);
    }
    const result: string[] = [];
    const queue = [root];
    const seen = new Set<string>();
    while (queue.length) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      result.push(id);
      queue.push(...(childrenOf.get(id) ?? []));
    }
    return result;
  }

  removeEverywhere(taskId: string) {
    const id = String(taskId);
    delete this.snapshot.tasksById[id];
    for (const filterKey of Object.keys(this.snapshot.filterIndex)) {
      const ids = (this.snapshot.filterIndex[filterKey] || []).filter((taskIdValue) => taskIdValue !== id);
      this.snapshot.filterIndex[filterKey] = ids;
      this.snapshot.taskCache[filterKey] = ids
        .map((taskIdValue) => this.snapshot.tasksById[taskIdValue])
        .filter(Boolean);
      this.snapshot.timestamps[filterKey] = Date.now();
    }
    this.persist();
  }

  /** Write any batched change now (plugin unload, app going to background). */
  flush() {
    if (this.persistTimer === undefined) return;
    stopTimer(this.persistTimer);
    this.persistTimer = undefined;
    this.writeSnapshot();
  }

  clearFilter(filterKey: string) {
    const key = String(filterKey);
    delete this.snapshot.filterIndex[key];
    delete this.snapshot.taskCache[key];
    delete this.snapshot.timestamps[key];
    this.storage.removeTaskCache(key);
    this.storage.saveTaskSnapshot(this.snapshot);
  }

  getViewTasks(filterKey: string): TodoistTask[] {
    const key = String(filterKey);
    const ids = this.snapshot.filterIndex[key] || [];
    if (ids.length) {
      return ids.map((id) => this.snapshot.tasksById[id]).filter(Boolean);
    }
    const cached = this.snapshot.taskCache[key] || [];
    if (cached.length) {
      this.upsert(key, cached, { preferExisting: true });
      return cached;
    }
    return [];
  }

  getCount(filterKey: string): number {
    const key = String(filterKey);
    const ids = this.snapshot.filterIndex[key];
    if (Array.isArray(ids) && ids.length) return ids.length;
    const cached = this.snapshot.taskCache[key];
    return Array.isArray(cached) ? cached.length : 0;
  }

  persist() {
    if (this.persistDelayMs === 0) {
      this.writeSnapshot();
      return;
    }
    if (this.persistTimer !== undefined) return;
    this.persistTimer = startTimer(() => {
      this.persistTimer = undefined;
      this.writeSnapshot();
    }, this.persistDelayMs);
    if (this.persistTimer === undefined) this.writeSnapshot(); // no timers available
  }

  private writeSnapshot() {
    // One write of the authoritative snapshot. (The old legacy writers re-read
    // and re-wrote this same key once per filter.)
    this.storage.saveTaskSnapshot(this.snapshot);
  }

}
