import type { TodoistTask } from "./types";

function idOf(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return "";
}

/**
 * Everything the board displays or sorts by. Two tasks with the same
 * fingerprint render identically, so a changed fingerprint means a redraw.
 */
export function taskFingerprint(task: TodoistTask | undefined | null): string {
  if (!task) return "";
  const due = task.due ?? null;
  const record = task as TodoistTask & {
    duration?: unknown;
    child_order?: unknown;
    day_order?: unknown;
    section_id?: unknown;
    parent_id?: unknown;
    project_id?: unknown;
  };
  return JSON.stringify([
    idOf(task.id),
    task.content ?? "",
    task.description ?? "",
    task.priority ?? null,
    idOf(task.projectId, record.project_id),
    idOf(task.sectionId, record.section_id),
    idOf(task.parentId, record.parent_id),
    Array.isArray(task.labels) ? task.labels : [],
    due ? [due.date ?? null, due.datetime ?? null, due.string ?? null, due.timezone ?? null, due.is_recurring ?? due.isRecurring ?? null] : null,
    task.deadline?.date ?? null,
    record.duration ?? null,
    task.childOrder ?? record.child_order ?? null,
    task.dayOrder ?? record.day_order ?? null,
    task.isCompleted ?? null,
  ]);
}

/** True when the lists differ in membership, order or any displayed field. */
export function taskListsDiffer(previous: TodoistTask[], next: TodoistTask[]): boolean {
  const oldTasks = Array.isArray(previous) ? previous : [];
  const newTasks = Array.isArray(next) ? next : [];
  if (oldTasks.length !== newTasks.length) return true;
  for (let index = 0; index < newTasks.length; index += 1) {
    if (taskFingerprint(oldTasks[index]) !== taskFingerprint(newTasks[index])) return true;
  }
  return false;
}
