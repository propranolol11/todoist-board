import test from "node:test";
import assert from "node:assert/strict";
import { DateTime } from "luxon";
import { groupTasks, normalizeGroupMode } from "../src/task-groups.ts";
import { TodoistBoardStorage } from "../src/storage.ts";
import type { Label, Project, TodoistTask } from "../src/types.ts";

const zone = "Europe/London";
const now = DateTime.fromISO("2026-11-28T10:00:00", { zone });
const summary = (groups: ReturnType<typeof groupTasks>) =>
  groups.map((group) => [group.title, group.tasks.map((task) => task.id)]);

test("group by date: overdue, today, tomorrow, later days, then no date", () => {
  const tasks: TodoistTask[] = [
    { id: "late", content: "a", due: { date: "2026-11-20" } },
    { id: "nine", content: "b", due: { date: "2026-11-28T09:00:00" } },
    { id: "today", content: "c", due: { date: "2026-11-28" } },
    { id: "tmrw", content: "d", due: { date: "2026-11-29" } },
    { id: "mon", content: "e", due: { date: "2026-11-30" } },
    { id: "nodate", content: "f" },
    { id: "older", content: "g", due: { date: "2026-10-01" } },
    { id: "next-year", content: "h", due: { date: "2027-01-04" } },
  ];
  assert.deepEqual(summary(groupTasks(tasks, "date", { timezone: zone, now })), [
    ["Overdue", ["late", "older"]],
    ["28 Nov · Today", ["nine", "today"]],
    ["29 Nov · Tomorrow", ["tmrw"]],
    ["30 Nov · Monday", ["mon"]],
    ["4 Jan 2027 · Monday", ["next-year"]],
    ["No date", ["nodate"]],
  ]);
});

test("group by project: inbox first, then Todoist's project order; unknown last", () => {
  const projects: Project[] = [
    { id: "work", name: "Work", childOrder: 2 },
    { id: "home", name: "Home", childOrder: 1 },
    { id: "inbox", name: "Inbox", isInboxProject: true, childOrder: 0 },
  ];
  const tasks: TodoistTask[] = [
    { id: "1", content: "a", projectId: "work" },
    { id: "2", content: "b", projectId: "inbox" },
    { id: "3", content: "c", projectId: "home" },
    { id: "4", content: "d", projectId: "work" },
    { id: "5", content: "e" },
  ];
  const groups = groupTasks(tasks, "project", { timezone: zone, projects });
  assert.deepEqual(summary(groups), [
    ["Inbox", ["2"]],
    ["Home", ["3"]],
    ["Work", ["1", "4"]],
    ["No project", ["5"]],
  ]);
  assert.equal(groups[2].project?.id, "work");
});

test("group by label: a task with two labels is under both; no label last", () => {
  const labels: Label[] = [
    { id: "l1", name: "errand", order: 2 },
    { id: "l2", name: "deep", order: 1 },
  ];
  const tasks: TodoistTask[] = [
    { id: "1", content: "a", labels: ["errand", "deep"] },
    { id: "2", content: "b", labels: ["errand"] },
    { id: "3", content: "c" },
    { id: "4", content: "d", labels: ["someday"] },
  ];
  assert.deepEqual(summary(groupTasks(tasks, "label", { timezone: zone, labels })), [
    ["deep", ["1"]],
    ["errand", ["1", "2"]],
    ["someday", ["4"]],
    ["No label", ["3"]],
  ]);
});

test("group by priority: P1 to P4, keeping the sort order inside each", () => {
  const tasks: TodoistTask[] = [
    { id: "p4a", content: "a", priority: 1 },
    { id: "p1", content: "b", priority: 4 },
    { id: "p2", content: "c", priority: 3 },
    { id: "p4b", content: "d" },
  ];
  const groups = groupTasks(tasks, "priority", { timezone: zone });
  assert.deepEqual(summary(groups), [
    ["Priority 1", ["p1"]],
    ["Priority 2", ["p2"]],
    ["Priority 4", ["p4a", "p4b"]],
  ]);
  assert.deepEqual(groups.map((group) => group.priority), [4, 3, 1]);
});

test("no grouping is one unnamed section; unknown modes fall back to none", () => {
  const tasks: TodoistTask[] = [{ id: "1", content: "a" }, { id: "2", content: "b" }];
  assert.deepEqual(summary(groupTasks(tasks, "none", { timezone: zone })), [["", ["1", "2"]]]);
  assert.equal(normalizeGroupMode("project"), "project");
  assert.equal(normalizeGroupMode("bogus"), "none");
  assert.equal(normalizeGroupMode(undefined), "none");
});

test("group mode and collapsed sections are remembered per filter", () => {
  const storage = new TodoistBoardStorage("groups-test");
  assert.equal(storage.getGroupMode("today"), "none");
  storage.setGroupMode("today", "project");
  storage.setCollapsedGroups("today", "project", ["work"]);
  assert.equal(storage.getGroupMode("today"), "project");
  assert.equal(storage.getGroupMode("upcoming"), "none");
  assert.deepEqual(storage.getCollapsedGroups("today", "project"), ["work"]);
  assert.deepEqual(storage.getCollapsedGroups("today", "priority"), []);
});
