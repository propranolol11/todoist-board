import { DateTime } from "luxon";
import type { AddTaskArgs } from "./todoist-service";
import type { Task, TodoistDue } from "./types";

export interface TaskDateFields {
  due?: string;
  repeats?: string;
}

export interface SyncTaskDue {
  date?: string;
  string?: string;
  is_recurring?: boolean;
  lang?: string;
  timezone?: string | null;
}

const calendarDate = /^\d{4}-\d{2}-\d{2}$/;
const fixedTime = /(?:Z|[+-]\d{2}:?\d{2})$/i;

/** API v1 uses date for both dates and timestamps; older cached REST tasks use datetime. */
export function toSyncTaskDue(due: TodoistDue): SyncTaskDue {
  const result: SyncTaskDue = {};
  if (due.datetime || due.date) result.date = due.datetime || due.date;
  if (due.string !== undefined) result.string = due.string;
  const recurring = due.is_recurring ?? due.isRecurring;
  if (recurring !== undefined) result.is_recurring = recurring;
  if (due.lang !== undefined) result.lang = due.lang;
  if (due.timezone !== undefined) result.timezone = due.timezone;
  return result;
}

export function getTaskDateFields(task: Task | undefined, timezone = "local"): Required<TaskDateFields> {
  const source = task?.due;
  const raw = source?.datetime || source?.date || "";
  let due = raw.slice(0, 10);
  if (raw && fixedTime.test(raw)) {
    const zoned = DateTime.fromISO(raw, { setZone: true }).setZone(timezone);
    if (zoned.isValid) due = zoned.toISODate() || due;
  }
  return {
    due,
    repeats: (source?.isRecurring || source?.is_recurring) ? source.string || "" : "",
  };
}

/** Let Todoist parse the rule, including completion-based every! schedules. */
export function buildAddTaskDue(due?: string, repeats?: string, lang = "en"): Partial<AddTaskArgs> {
  const date = due?.trim() || "";
  const rule = repeats?.trim() || "";
  if (!rule) return date ? { dueDate: date } : {};
  // A complete custom rule can already specify its own start. Never append a second one.
  const hasStart = /\b(?:starting|starts?|from)\b/i.test(rule);
  return { dueString: date && !hasStart ? `${rule} starting ${date}` : rule, dueLang: lang };
}

/** Move only the current occurrence, retaining its wall-clock time and recurrence metadata. */
export function rescheduleTaskDue(due: TodoistDue | null | undefined, date: string, timezone = "local"): SyncTaskDue {
  const result = due ? toSyncTaskDue(due) : {};
  const raw = result.date || "";
  if (raw.includes("T") && fixedTime.test(raw)) {
    const scheduleZone = due?.timezone || timezone;
    const original = DateTime.fromISO(raw, { setZone: true }).setZone(scheduleZone);
    const target = DateTime.fromISO(date, { zone: timezone });
    if (!original.isValid || !target.isValid) throw new Error("Invalid due date");
    // The calendar chooses a day in the board's zone, but the time belongs to the
    // task's schedule zone. They can observe DST on different days (or have
    // different calendar dates), so construct in the schedule zone first.
    const scheduledTime = {
      hour: original.hour, minute: original.minute, second: original.second, millisecond: original.millisecond,
    };
    let occurrence = target.setZone(scheduleZone).set(scheduledTime);
    const displayedDate = occurrence.setZone(timezone).toISODate();
    if (displayedDate && displayedDate < date) occurrence = occurrence.plus({ days: 1 }).set(scheduledTime);
    if (displayedDate && displayedDate > date) occurrence = occurrence.minus({ days: 1 }).set(scheduledTime);
    result.date = occurrence.toUTC().toISO() || date;
  } else {
    result.date = raw.includes("T") ? `${date}${raw.slice(10)}` : date;
  }
  // One-time relative labels such as 'tomorrow' become stale after a move.
  if (!result.is_recurring) delete result.string;
  return result;
}

export function buildTaskDueUpdate(
  task: Task | undefined,
  initial: TaskDateFields,
  submitted: TaskDateFields,
  timezone = "local",
  lang = "en",
): Record<string, unknown> {
  const initialDate = initial.due?.trim() || "";
  const initialRule = initial.repeats?.trim() || "";
  const date = submitted.due?.trim() || "";
  const rule = submitted.repeats?.trim() || "";
  if (date === initialDate && rule === initialRule) return {};
  if (date && !calendarDate.test(date)) throw new Error("Invalid due date");

  if (rule !== initialRule && rule) {
    return { ...buildAddTaskDue(date, rule, lang) };
  }
  if (!date) {
    // Recurring tasks always have a date. With no explicit date, Todoist chooses the next one.
    return rule ? { dueString: rule, ...(task?.due?.lang ? { dueLang: task.due.lang } : {}) } : { due: null };
  }

  const due = rescheduleTaskDue(task?.due, date, timezone);
  if (initialRule && !rule) {
    due.is_recurring = false;
    delete due.string;
  }
  return { due };
}

/** A local calendar date as YYYY-MM-DD (never via UTC, which shifts near midnight). */
export function localDateValue(date: Date): string {
  const month = `${date.getMonth() + 1}`.padStart(2, "0");
  const day = `${date.getDate()}`.padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function parseLocalDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return date.getMonth() === Number(match[2]) - 1 ? date : null;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

export interface DateShortcut {
  id: "today" | "tomorrow" | "weekend" | "next-week";
  label: string;
  value: string;
}

/** Todoist-style quick picks: today, tomorrow, the coming Saturday, next Monday. */
export function dateShortcuts(now = new Date()): DateShortcut[] {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const daysUntil = (weekday: number) => ((weekday - today.getDay() + 7) % 7) || 7;
  const weekday = (date: Date) => date.toLocaleDateString(undefined, { weekday: "short" });
  const saturday = addDays(today, daysUntil(6));
  const monday = addDays(today, daysUntil(1));
  return [
    { id: "today", label: `Today (${weekday(today)})`, value: localDateValue(today) },
    { id: "tomorrow", label: `Tomorrow (${weekday(addDays(today, 1))})`, value: localDateValue(addDays(today, 1)) },
    // On a Saturday or Sunday the coming Saturday is next weekend's.
    {
      id: "weekend",
      label: `${today.getDay() === 6 || today.getDay() === 0 ? "Next" : "This"} weekend (${weekday(saturday)})`,
      value: localDateValue(saturday),
    },
    { id: "next-week", label: `Next week (${weekday(monday)})`, value: localDateValue(monday) },
  ];
}

/** Chip text for a date field: Today, Tomorrow, or a short local date (with year if not this year). */
export function formatChipDate(value: string, emptyText: string, now = new Date()): string {
  if (!value) return emptyText;
  const date = parseLocalDate(value);
  if (!date) return value;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (localDateValue(date) === localDateValue(today)) return "Today";
  if (localDateValue(date) === localDateValue(addDays(today, 1))) return "Tomorrow";
  return date.toLocaleDateString(undefined, date.getFullYear() === today.getFullYear()
    ? { month: "short", day: "numeric" }
    : { month: "short", day: "numeric", year: "numeric" });
}

export interface RepeatPreset {
  label: string;
  /** A Todoist natural-language rule (English, matching the default due_lang). */
  value: string;
}

function ordinal(day: number): string {
  const suffix = day % 100 >= 11 && day % 100 <= 13 ? "th" : ["th", "st", "nd", "rd"][day % 10] ?? "th";
  return `${day}${suffix}`;
}

/** Common repeat rules, anchored on the task's date (or today): weekly on its weekday, monthly on its day… */
export function repeatPresets(baseDate: string, now = new Date()): RepeatPreset[] {
  const base = parseLocalDate(baseDate) ?? new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const weekday = base.toLocaleDateString("en-US", { weekday: "long" });
  const month = base.toLocaleDateString("en-US", { month: "short" });
  const day = base.getDate();
  return [
    { label: "Every day", value: "every day" },
    { label: "Every weekday (Mon–Fri)", value: "every weekday" },
    { label: `Every week on ${weekday}`, value: `every ${weekday.toLowerCase()}` },
    { label: `Every month on the ${ordinal(day)}`, value: `every ${ordinal(day)}` },
    { label: `Every year on ${month} ${day}`, value: `every ${month.toLowerCase()} ${day}` },
  ];
}

/**
 * iOS fills an empty date field with today the moment its picker opens.
 * True when a value is that automatic fill rather than a day the user picked:
 * the field was empty, nothing was picked yet, the value is today, and it
 * arrived right after opening.
 */
export function isAutoFilledToday(state: {
  openedEmpty: boolean;
  picked: boolean;
  value: string;
  msSinceOpen: number;
  now?: Date;
}): boolean {
  return state.openedEmpty
    && !state.picked
    && state.value === localDateValue(state.now ?? new Date())
    && state.msSinceOpen < 700;
}
