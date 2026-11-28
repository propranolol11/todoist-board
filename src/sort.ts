import { DateTime } from "luxon";
import type { Label, Project, RenderInput, SortMode, TodoistTask } from "./types";

type SortRow = {
  t: TodoistTask;
  id: string;
  hasDue: number;
  day: number;
  allDay: number;
  slot: number;
  negPr: number;
  alpha: string;
};

const ORDER_DUE: (keyof SortRow)[] = ["hasDue", "day", "allDay", "slot", "negPr", "alpha", "id"];
const ORDER_PRIO: (keyof SortRow)[] = ["negPr", "hasDue", "day", "allDay", "slot", "alpha", "id"];
const ORDER_ALPHA: (keyof SortRow)[] = ["alpha", "hasDue", "day", "allDay", "slot", "negPr", "id"];

const HAS_OFFSET = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/**
 * The title as it reads on the card, for alphabetical sorting: Markdown links
 * sort by their text, not by "[" (which would put every link first).
 */
export function sortableTitle(content: string | undefined | null): string {
  return String(content || "")
    .replace(/^\s*\*\s+/, "") // "* " marks a non-task note
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2") // [[note|alias]] → alias
    .replace(/\[\[([^\]]*)\]\]/g, "$1") // [[note]] → note
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1") // [text](url) → text
    .replace(/<https?:\/\/[^>]*>/g, (url) => url.slice(1, -1))
    .replace(/[*_~`]+/g, "") // emphasis and code markers
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/**
 * When a task is due, in the board's timezone. API v1 puts timed dues in
 * `due.date` ("2026-11-28T09:00:00", or with Z/offset when the task has a fixed
 * timezone); older REST v2 caches use `due.datetime`. Floating times (no
 * offset) are wall-clock times, so they are read in the board's timezone.
 */
export function dueMoment(task: TodoistTask, timezone: string): { at: DateTime; timed: boolean } | null {
  const due = task?.due;
  const raw = String(due?.datetime || due?.date || "").trim();
  if (!raw) return null;
  const timed = raw.includes("T");
  const at = timed && HAS_OFFSET.test(raw)
    ? DateTime.fromISO(raw, { setZone: true }).setZone(timezone)
    : DateTime.fromISO(raw, { zone: timezone });
  return at.isValid ? { at, timed } : null;
}

function toRow(task: TodoistTask, timezone: string): SortRow {
  let hasDue = 1;
  let day = Number.POSITIVE_INFINITY;
  let allDay = 1;
  let slot = Number.POSITIVE_INFINITY;

  // Like Todoist: by day, then timed tasks in time order, then tasks with no time.
  const moment = dueMoment(task, timezone);
  if (moment) {
    hasDue = 0;
    day = moment.at.startOf("day").toMillis();
    allDay = moment.timed ? 0 : 1;
    slot = moment.timed ? moment.at.toMillis() : moment.at.endOf("day").toMillis();
  }

  return {
    t: task,
    id: String(task?.id ?? ""),
    hasDue,
    day,
    allDay,
    slot,
    negPr: -(Number(task?.priority) || 0),
    alpha: sortableTitle(task?.content),
  };
}

function compareBy(order: (keyof SortRow)[]) {
  return (a: SortRow, b: SortRow) => {
    for (const key of order) {
      if (key === "t") continue;
      if (key === "alpha") {
        const result = a.alpha.localeCompare(b.alpha, undefined, {
          numeric: true,
          sensitivity: "base",
        });
        if (result) return result;
      } else if (key === "id") {
        const result = a.id.localeCompare(b.id);
        if (result) return result;
      } else {
        const left = a[key];
        const right = b[key];
        if (left !== right) return left - right;
      }
    }
    return 0;
  };
}

export function normalizeSortMode(mode: string | null | undefined): SortMode {
  if (mode === "Priority" || mode === "Alphabetical" || mode === "Manual") return mode;
  return "Due Date";
}

export function sortTasksLikeTodoist(tasks: TodoistTask[], mode: string, timezone: string): TodoistTask[] {
  const normalized = normalizeSortMode(mode);
  if (normalized === "Manual") return tasks.slice();

  const rows = (tasks || []).map((task) => toRow(task, timezone));
  if (normalized === "Priority") rows.sort(compareBy(ORDER_PRIO));
  else if (normalized === "Alphabetical") rows.sort(compareBy(ORDER_ALPHA));
  else rows.sort(compareBy(ORDER_DUE));
  return rows.map((row) => row.t);
}

/**
 * The order a list is drawn in. The saved drag order applies only in Manual
 * mode; other modes ignore it. Never mutates `tasks`.
 */
export function orderTasksForRender(
  tasks: TodoistTask[],
  mode: string,
  timezone: string,
  manualOrder: string[] = [],
): TodoistTask[] {
  const list = Array.isArray(tasks) ? tasks : [];
  const normalized = normalizeSortMode(mode);
  if (normalized !== "Manual") return sortTasksLikeTodoist(list, normalized, timezone);
  const position = new Map(manualOrder.map((id, index) => [String(id), index]));
  return list.slice().sort((a, b) =>
    (position.get(String(a.id)) ?? Number.MAX_SAFE_INTEGER) - (position.get(String(b.id)) ?? Number.MAX_SAFE_INTEGER));
}

export function buildRenderInput(args: {
  base: TodoistTask[];
  mode: string;
  timezone: string;
  projects: Project[];
  labels: Label[];
}): RenderInput {
  const mode = normalizeSortMode(args.mode);
  const base = Array.isArray(args.base) ? args.base.slice() : [];
  return {
    mode,
    viewTasks: mode === "Manual" ? base : sortTasksLikeTodoist(base, mode, args.timezone),
    projects: Array.isArray(args.projects) ? args.projects : [],
    labels: Array.isArray(args.labels) ? args.labels : [],
  };
}
