import { DateTime } from "luxon";
import { dueMoment } from "./sort";
import type { Label, Project, TodoistTask } from "./types";

export type GroupMode = "none" | "date" | "project" | "label" | "priority";

export const GROUP_MODES: GroupMode[] = ["none", "date", "project", "label", "priority"];

export const GROUP_MODE_LABELS: Record<GroupMode, string> = {
  none: "None",
  date: "Date",
  project: "Project",
  label: "Label",
  priority: "Priority",
};

export function normalizeGroupMode(mode: string | null | undefined): GroupMode {
  return GROUP_MODES.includes(mode as GroupMode) ? mode as GroupMode : "none";
}

export interface TaskGroup {
  /** Stable id within a mode, used to remember collapsed sections. */
  key: string;
  title: string;
  tasks: TodoistTask[];
  /** What the header can show alongside the title. */
  kind: "date" | "overdue" | "project" | "label" | "priority" | "none";
  project?: Project;
  label?: Label;
  /** Todoist API priority (4 = P1). */
  priority?: number;
}

export interface GroupContext {
  timezone: string;
  projects?: Project[];
  labels?: Label[];
  /** Overridable for tests. */
  now?: DateTime;
}

/**
 * Split an already-sorted list into sections, keeping the sort order inside
 * each section (like Todoist's "Group by"). Only non-empty sections are
 * returned. With label grouping a task with several labels appears under each.
 */
export function groupTasks(tasks: TodoistTask[], mode: GroupMode, context: GroupContext): TaskGroup[] {
  const list = Array.isArray(tasks) ? tasks : [];
  switch (normalizeGroupMode(mode)) {
    case "date": return groupByDate(list, context);
    case "project": return groupByProject(list, context.projects ?? []);
    case "label": return groupByLabel(list, context.labels ?? []);
    case "priority": return groupByPriority(list);
    default: return [{ key: "all", title: "", tasks: list.slice(), kind: "none" }];
  }
}

/** Builds groups in first-seen order, then lets the caller rank them. */
function collect(tasks: TodoistTask[], keysFor: (task: TodoistTask) => string[]): Map<string, TodoistTask[]> {
  const groups = new Map<string, TodoistTask[]>();
  for (const task of tasks) {
    for (const key of keysFor(task)) {
      const bucket = groups.get(key) ?? [];
      bucket.push(task);
      groups.set(key, bucket);
    }
  }
  return groups;
}

const NO_DATE = "no-date";
const OVERDUE = "overdue";

function groupByDate(tasks: TodoistTask[], context: GroupContext): TaskGroup[] {
  const today = (context.now ?? DateTime.now()).setZone(context.timezone).startOf("day");
  const tomorrow = today.plus({ days: 1 });
  const dayOf = new Map<string, DateTime>();
  const groups = collect(tasks, (task) => {
    const moment = dueMoment(task, context.timezone);
    if (!moment) return [NO_DATE];
    const day = moment.at.startOf("day");
    if (day < today) return [OVERDUE];
    const key = day.toISODate() ?? NO_DATE;
    dayOf.set(key, day);
    return [key];
  });

  const result: TaskGroup[] = [];
  const overdue = groups.get(OVERDUE);
  if (overdue) result.push({ key: OVERDUE, title: "Overdue", tasks: overdue, kind: "overdue" });
  const dated = Array.from(groups.keys()).filter((key) => key !== OVERDUE && key !== NO_DATE).sort();
  for (const key of dated) {
    const day = dayOf.get(key)!;
    const name = day.hasSame(today, "day") ? "Today"
      : day.hasSame(tomorrow, "day") ? "Tomorrow"
        : day.toFormat("cccc");
    // Todoist style: "28 Nov · Today", "1 Dec · Monday"; later years show the year.
    const date = day.hasSame(today, "year") ? day.toFormat("d LLL") : day.toFormat("d LLL yyyy");
    result.push({ key, title: `${date} · ${name}`, tasks: groups.get(key)!, kind: "date" });
  }
  const undated = groups.get(NO_DATE);
  if (undated) result.push({ key: NO_DATE, title: "No date", tasks: undated, kind: "date" });
  return result;
}

const NO_PROJECT = "no-project";

function groupByProject(tasks: TodoistTask[], projects: Project[]): TaskGroup[] {
  const byId = new Map(projects.map((project, index) => [String(project.id), { project, index }]));
  const groups = collect(tasks, (task) => {
    const id = String(task.projectId ?? (task as { project_id?: string }).project_id ?? "");
    return [id && byId.has(id) ? id : id || NO_PROJECT];
  });
  // Inbox first, then Todoist's project order, then name.
  const rank = (key: string): [number, number, string] => {
    const entry = byId.get(key);
    if (!entry) return [2, Number.MAX_SAFE_INTEGER, key];
    const inbox = entry.project.isInboxProject === true || entry.project.name.trim().toLowerCase() === "inbox";
    return [inbox ? 0 : 1, entry.project.childOrder ?? entry.index, entry.project.name];
  };
  return Array.from(groups.keys())
    .sort((a, b) => {
      const [ga, oa, na] = rank(a);
      const [gb, ob, nb] = rank(b);
      return ga - gb || oa - ob || na.localeCompare(nb);
    })
    .map((key) => {
      const project = byId.get(key)?.project;
      return {
        key,
        title: project?.name ?? "No project",
        tasks: groups.get(key)!,
        kind: "project" as const,
        project,
      };
    });
}

const NO_LABEL = "no-label";

function groupByLabel(tasks: TodoistTask[], labels: Label[]): TaskGroup[] {
  const byName = new Map(labels.map((label, index) => [label.name, { label, index }]));
  const byId = new Map(labels.map((label) => [String(label.id), label.name]));
  const groups = collect(tasks, (task) => {
    const names = (Array.isArray(task.labels) ? task.labels : [])
      .map((value) => byId.get(String(value)) ?? String(value))
      .filter((name) => name.trim());
    return names.length ? Array.from(new Set(names)) : [NO_LABEL];
  });
  const rank = (key: string) => byName.get(key)?.label.order ?? byName.get(key)?.index ?? Number.MAX_SAFE_INTEGER;
  return Array.from(groups.keys())
    .sort((a, b) => {
      if (a === NO_LABEL || b === NO_LABEL) return a === NO_LABEL ? 1 : -1;
      return rank(a) - rank(b) || a.localeCompare(b);
    })
    .map((key) => ({
      key,
      title: key === NO_LABEL ? "No label" : key,
      tasks: groups.get(key)!,
      kind: "label" as const,
      label: byName.get(key)?.label,
    }));
}

function groupByPriority(tasks: TodoistTask[]): TaskGroup[] {
  const groups = collect(tasks, (task) => {
    const priority = Math.min(Math.max(Number(task.priority) || 1, 1), 4);
    return [String(priority)];
  });
  return ["4", "3", "2", "1"]
    .filter((key) => groups.has(key))
    .map((key) => ({
      key: `p${5 - Number(key)}`,
      title: `Priority ${5 - Number(key)}`,
      tasks: groups.get(key)!,
      kind: "priority" as const,
      priority: Number(key),
    }));
}
