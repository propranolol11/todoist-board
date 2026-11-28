import type { TaskStoreSnapshot, TodoistTask } from "./types";
import { TodoistBoardStorage } from "./storage";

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

  constructor(storage: TodoistBoardStorage) {
    this.storage = storage;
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

    const changed = previousIds.length !== ids.length || previousIds.some((id, index) => id !== ids[index]);
    return { changed, ids };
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
    this.storage.saveTaskSnapshot(this.snapshot);
    this.storage.saveLegacyTaskStore(this.snapshot.tasksById);
    for (const filterKey of Object.keys(this.snapshot.filterIndex)) {
      const ids = this.snapshot.filterIndex[filterKey] || [];
      const tasks = ids.map((id) => this.snapshot.tasksById[id]).filter(Boolean);
      this.storage.saveLegacyFilterCache(filterKey, tasks, ids, this.snapshot.timestamps[filterKey] || Date.now());
    }
  }
}
