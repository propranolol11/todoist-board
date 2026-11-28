import test from "node:test";
import assert from "node:assert/strict";
import { __resetRequestUrl, __setRequestUrl } from "obsidian";
import { startTaskPolling, hasTaskChanges } from "../src/polling.ts";
import { TaskStore } from "../src/task-store.ts";
import { buildChildrenIndex, getSubtasksForParent } from "../src/task-hierarchy.ts";
import { buildAddTaskDue } from "../src/task-dates.ts";
import { taskFingerprint } from "../src/task-fingerprint.ts";
import {
  isTodoistRequestError,
  splitFilterQuery,
  TodoistService,
  TodoistTimeoutError,
} from "../src/todoist-service.ts";
import type { TaskStoreSnapshot, TodoistTask } from "../src/types.ts";

type Req = { url: string; method?: string; body?: string };

// Real timers for this file (Obsidian always has window.setTimeout).
(globalThis as { window?: unknown }).window ??= globalThis;
Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });

const noSleep = { sleep: async () => {} };
const ok = (body: unknown) => ({ status: 200, text: JSON.stringify(body) });

test("comma-separated filters are split only at the top level", () => {
  assert.deepEqual(splitFilterQuery("today, overdue"), ["today", "overdue"]);
  assert.deepEqual(splitFilterQuery("(today | overdue), #Work & p1"), ["(today | overdue)", "#Work & p1"]);
  assert.deepEqual(splitFilterQuery("#Home\\, Garden"), ["#Home\\, Garden"]);
  assert.deepEqual(splitFilterQuery("today"), ["today"]);
});

test("filter fetches follow pages and merge comma queries without duplicates", async () => {
  const queries: string[] = [];
  __setRequestUrl(async ({ url }: Req) => {
    const params = new URL(url).searchParams;
    const query = params.get("query")!;
    queries.push(`${query}@${params.get("cursor") ?? ""}`);
    if (query === "today" && !params.get("cursor")) return ok({ results: [{ id: "1" }, { id: "2" }], next_cursor: "c2" });
    if (query === "today") return ok({ results: [{ id: "3" }], next_cursor: null });
    return ok({ results: [{ id: "2" }, { id: "4" }], next_cursor: null });
  });
  const result = await new TodoistService("t", noSleep).fetchFilteredTasks("today, overdue");
  assert.deepEqual(result.results.map((task) => task.id), ["1", "2", "3", "4"]);
  assert.deepEqual(queries, ["today@", "today@c2", "overdue@"]);
  assert.equal(result.hasMore, false);
  __resetRequestUrl();
});

test("a filter larger than the page cap reports more and offers a cursor", async () => {
  let calls = 0;
  __setRequestUrl(async () => {
    calls += 1;
    return ok({ results: [{ id: String(calls) }], next_cursor: `c${calls}` });
  });
  const result = await new TodoistService("t", noSleep).fetchFilteredTasks("all", { maxPages: 3 });
  assert.equal(calls, 3);
  assert.equal(result.hasMore, true);
  assert.equal(result.nextCursor, "c3");
  __resetRequestUrl();
});

test("reads retry server errors; creates are not resent after a 5xx", async () => {
  let calls = 0;
  __setRequestUrl(async () => (++calls === 1 ? { status: 503, text: "busy" } : ok({ results: [] })));
  await new TodoistService("t", noSleep).getProjects();
  assert.equal(calls, 2);

  calls = 0;
  __setRequestUrl(async () => {
    calls += 1;
    return { status: 500, text: "oops" };
  });
  await assert.rejects(() => new TodoistService("t", noSleep).addTask({ content: "x" }), /500/);
  assert.equal(calls, 1);
  __resetRequestUrl();
});

test("429 waits retry_after when short, and long limits start a cooldown that skips the network", async () => {
  const waits: number[] = [];
  let calls = 0;
  __setRequestUrl(async () => (++calls === 1
    ? { status: 429, text: JSON.stringify({ error_extra: { retry_after: 2 } }) }
    : ok({ results: [] })));
  await new TodoistService("t", { sleep: async (ms) => { waits.push(ms); } }).getLabels();
  assert.deepEqual(waits, [2000]);

  let now = 1_000_000;
  calls = 0;
  __setRequestUrl(async () => {
    calls += 1;
    return { status: 429, text: JSON.stringify({ error_extra: { retry_after: 120 } }) };
  });
  const service = new TodoistService("t", { ...noSleep, now: () => now });
  await assert.rejects(() => service.getLabels(), (e: unknown) => isTodoistRequestError(e) && e.status === 429);
  assert.equal(calls, 1);
  await assert.rejects(() => service.getProjects(), (e: unknown) => isTodoistRequestError(e) && e.status === 429);
  assert.equal(calls, 1, "no request during the cooldown");
  now += 121_000;
  __setRequestUrl(async () => ok({ results: [] }));
  await service.getProjects();
  __resetRequestUrl();
});

test("identical in-flight reads share one request", async () => {
  let calls = 0;
  let release: (() => void) | null = null;
  __setRequestUrl(() => new Promise((resolve) => {
    calls += 1;
    release = () => resolve(ok({ results: [{ id: "p", name: "P" }] }));
  }));
  const service = new TodoistService("t", noSleep);
  const both = Promise.all([service.getProjects(), service.getProjects()]);
  await Promise.resolve();
  release!();
  const [a, b] = await both;
  assert.equal(calls, 1);
  assert.equal(a[0].id, "p");
  assert.equal(b[0].id, "p");
  __resetRequestUrl();
});

test("hanging requests time out", async () => {
  __setRequestUrl(() => new Promise(() => {}));
  await assert.rejects(
    () => new TodoistService("t", { ...noSleep, timeoutMs: 20 }).getTask("1"),
    (error: unknown) => error instanceof TodoistTimeoutError,
  );
  __resetRequestUrl();
});

test("metadata loads all sections in one call, not one per project", async () => {
  const paths: string[] = [];
  __setRequestUrl(async ({ url }: Req) => {
    const parsed = new URL(url);
    paths.push(`${parsed.pathname}${parsed.searchParams.get("project_id") ? "?project" : ""}`);
    if (parsed.pathname.endsWith("/projects")) return ok({ results: [{ id: "a" }, { id: "b" }, { id: "c" }] });
    return ok({ results: [] });
  });
  const metadata = await new TodoistService("t", noSleep).fetchMetadata();
  assert.equal(metadata.projects.length, 3);
  assert.deepEqual(paths.sort(), ["/api/v1/labels", "/api/v1/projects", "/api/v1/sections"]);
  __resetRequestUrl();
});

test("token check separates a bad token from a connection problem", async () => {
  const service = new TodoistService("t", noSleep);
  __setRequestUrl(async () => ok({ results: [] }));
  assert.equal(await service.checkApiKey("good"), "valid");
  __setRequestUrl(async () => ({ status: 401, text: "" }));
  assert.equal(await service.checkApiKey("bad"), "invalid");
  __setRequestUrl(async () => { throw new Error("offline"); });
  assert.equal(await service.checkApiKey("any"), "unreachable");
  __setRequestUrl(async () => ({ status: 503, text: "" }));
  assert.equal(await service.checkApiKey("any"), "unreachable");
  __resetRequestUrl();
});

test("scheduling reports the due it sent, so the board can update in place", async () => {
  __setRequestUrl(async ({ body }: Req) => {
    const [command] = JSON.parse(new URLSearchParams(body).get("commands")!);
    return ok({ sync_status: { [command.uuid]: "ok" } });
  });
  const result = await new TodoistService("t", noSleep)
    .scheduleTask("1", { due_date: "2026-12-01" }, { id: "1", content: "x", due: { date: "2026-11-01" } });
  assert.equal(result.due?.date, "2026-12-01");
  __resetRequestUrl();
});

test("change detection sees priority, description, section and deadline edits", () => {
  const base: TodoistTask = { id: "1", content: "A", priority: 1, description: "", sectionId: null };
  assert.equal(hasTaskChanges([base], [{ ...base }]), false);
  assert.equal(hasTaskChanges([base], [{ ...base, priority: 4 }]), true);
  assert.equal(hasTaskChanges([base], [{ ...base, description: "note" }]), true);
  assert.equal(hasTaskChanges([base], [{ ...base, sectionId: "s" }]), true);
  assert.equal(hasTaskChanges([base], [{ ...base, deadline: { date: "2026-12-24" } }]), true);
  assert.notEqual(taskFingerprint(base), taskFingerprint({ ...base, labels: ["x"] }));
});

function fakeStorage() {
  let saved = 0;
  let snapshot: TaskStoreSnapshot = { tasksById: {}, filterIndex: {}, taskCache: {}, timestamps: {} };
  return {
    get saves() { return saved; },
    loadTaskSnapshot: () => snapshot,
    saveTaskSnapshot: (next: TaskStoreSnapshot) => { saved += 1; snapshot = JSON.parse(JSON.stringify(next)); },
    removeTaskCache() {},
  };
}

test("store writes are batched and flushed, and content edits count as changes", async () => {
  const storage = fakeStorage();
  const store = new TaskStore(storage as never, { persistDelayMs: 30 });
  const first = store.upsert("today", [{ id: "1", content: "A" }]);
  const same = store.upsert("today", [{ id: "1", content: "A" }]);
  const renamed = store.upsert("today", [{ id: "1", content: "B" }]);
  assert.equal(first.changed, true);
  assert.equal(same.changed, false);
  assert.equal(renamed.changed, true);
  assert.equal(storage.saves, 0, "nothing written yet");
  store.flush();
  assert.equal(storage.saves, 1, "one write for three upserts");
  store.updateTask("1", { priority: 4 });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(storage.saves, 2);
  assert.equal(store.getViewTasks("today")[0].priority, 4);
});

test("completing or deleting a parent also covers its subtasks", () => {
  const store = new TaskStore(fakeStorage() as never);
  store.upsert("#Work", [
    { id: "p", content: "Parent" },
    { id: "c1", content: "Child", parentId: "p" },
    { id: "g", content: "Grandchild", parentId: "c1" },
    { id: "other", content: "Other" },
  ]);
  assert.deepEqual(store.collectWithDescendants("p").sort(), ["c1", "g", "p"]);
});

test("the per-render children index matches the per-parent lookup", () => {
  const visible: TodoistTask[] = [
    { id: "p", content: "P" },
    { id: "b", content: "B", parentId: "p", childOrder: 2 },
  ];
  const store: Record<string, TodoistTask> = {
    a: { id: "a", content: "A", parentId: "p", childOrder: 1 },
    q: { id: "q", content: "Q", parentId: "x" },
  };
  const index = buildChildrenIndex(visible, store, {});
  assert.deepEqual(
    index.get("p")!.map((task) => task.id),
    getSubtasksForParent({ parentId: "p", visibleTasks: visible, taskStore: store }).map((task) => task.id),
  );
  assert.deepEqual(index.get("p")!.map((task) => task.id), ["a", "b"]);
});

test("repeat rules can be sent in another Todoist language", () => {
  assert.deepEqual(buildAddTaskDue("", "every monday"), { dueString: "every monday", dueLang: "en" });
  assert.deepEqual(buildAddTaskDue("", "jeden Montag", "de"), { dueString: "jeden Montag", dueLang: "de" });
});

test("polling refreshes immediately when the app comes back online or into view", async () => {
  const windowHandlers: Record<string, Array<() => void>> = {};
  const docHandlers: Record<string, Array<() => void>> = {};
  const previousWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      addEventListener: (type: string, fn: () => void) => { (windowHandlers[type] ??= []).push(fn); },
      removeEventListener() {},
      setInterval: () => 1,
      clearInterval() {},
    },
  });
  const doc = {
    visibilityState: "visible",
    querySelectorAll: () => [{ getAttribute: () => "today" }],
    addEventListener: (type: string, fn: () => void) => { (docHandlers[type] ??= []).push(fn); },
    removeEventListener() {},
  };
  (globalThis as unknown as { activeDocument: unknown }).activeDocument = doc;

  let fetches = 0;
  const stop = startTaskPolling({
    settings: { apiKey: "token" },
    fetchFilteredTasksFromREST: async () => { fetches += 1; return { results: [], source: "remote" }; },
    fetchMetadataFromSync: async () => ({ projects: [], sections: [], labels: [] }),
    getViewTasks: () => [],
    upsertTasks() {},
    renderTodoistBoard() {},
    refreshAllInlineBoards() {},
    projectCache: [],
    labelCache: [],
    projectCacheTimestamp: 0,
    labelCacheTimestamp: 0,
  }, 1000);

  assert.ok(windowHandlers.pointerdown && windowHandlers.touchstart, "touch counts as activity");
  windowHandlers.online[0]();
  await Promise.resolve();
  assert.equal(fetches, 1);
  docHandlers.visibilitychange[0](); // within the resume gap: no second request
  await Promise.resolve();
  assert.equal(fetches, 1);
  stop();
  Object.defineProperty(globalThis, "window", { configurable: true, value: previousWindow });
});

test("due-date sort orders today's tasks by time, untimed ones last (like Todoist)", async () => {
  const { sortTasksLikeTodoist } = await import("../src/sort.ts");
  const tasks: TodoistTask[] = [
    // API v1 sends timed dues in `date`; titles/priorities are chosen so neither decides the order.
    { id: "habit", content: "A habit", priority: 4, due: { date: "2026-11-28" } },
    { id: "resp", content: "B responsibility", priority: 1, due: { date: "2026-11-28T17:00:00" } },
    { id: "thing", content: "C thing", priority: 1, due: { date: "2026-11-28T11:00:00" } },
    { id: "appt", content: "D appointment", priority: 1, due: { date: "2026-11-28T09:00:00" } },
  ];
  assert.deepEqual(
    sortTasksLikeTodoist(tasks, "Due Date", "Europe/Amsterdam").map((task) => task.id),
    ["appt", "thing", "resp", "habit"],
  );

  // Fixed-timezone tasks (UTC with Z) and old REST `datetime` caches sort by their real time.
  const mixed: TodoistTask[] = [
    { id: "noon-local", content: "x", due: { date: "2026-11-28T12:00:00" } },
    { id: "nine-utc", content: "y", due: { date: "2026-11-28T09:00:00Z" } }, // 10:00 in Amsterdam
    { id: "legacy-8", content: "z", due: { date: "2026-11-28", datetime: "2026-11-28T08:00:00+01:00" } },
  ];
  assert.deepEqual(
    sortTasksLikeTodoist(mixed, "Due Date", "Europe/Amsterdam").map((task) => task.id),
    ["legacy-8", "nine-utc", "noon-local"],
  );

  // Overdue days still come first; timed beats untimed only within the same day.
  const days: TodoistTask[] = [
    { id: "today-9", content: "a", due: { date: "2026-11-28T09:00:00" } },
    { id: "yesterday", content: "b", due: { date: "2026-11-27" } },
  ];
  assert.deepEqual(sortTasksLikeTodoist(days, "Due Date", "Europe/Amsterdam").map((task) => task.id), ["yesterday", "today-9"]);
});

async function makeBoardPlugin() {
  const { default: TodoistBoardPlugin } = await import("../main.ts");
  const { normalizeSettings } = await import("../src/settings.ts");
  const plugin = new TodoistBoardPlugin() as any;
  plugin.settings = { ...normalizeSettings({}), apiKey: "" };
  plugin.app = { vault: { getName: () => "Vault" }, metadataCache: { getFirstLinkpathDest: () => null } };
  plugin.ensureRefactoredRuntime("");
  return plugin;
}

test("each sidebar tab uses its own sort mode, even on a reused board container", async () => {
  const plugin = await makeBoardPlugin();
  plugin.setSortMode("p-today", "Manual");
  plugin.setSortMode("p-week", "Priority");
  const container = { dataset: {} as Record<string, string> } as unknown as HTMLElement;
  assert.equal(plugin.buildRenderInput([], container, "p-today").mode, "Manual");
  assert.equal(plugin.buildRenderInput([], container, "p-week").mode, "Priority");
  assert.equal(plugin.buildRenderInput([], container, "p-unset").mode, "Due Date");
  assert.equal(container.dataset.sortMode, "Due Date");
});

test("dragging switches only that view to manual sort and updates its sort label", async () => {
  const plugin = await makeBoardPlugin();
  plugin.setSortMode("p-drag", "Due Date");
  plugin.setSortMode("p-other", "Due Date");
  const label = { textContent: "Sort: Due Date" };
  const board = {
    dataset: {} as Record<string, string>,
    getAttribute: (name: string) => (name === "data-current-filter" ? "p-drag" : null),
    querySelectorAll: () => [label],
  };
  const listWrapper = { closest: () => board } as unknown as HTMLElement;

  plugin.switchBoardToManualSort(listWrapper);

  assert.equal(plugin.getSortMode("p-drag"), "Manual");
  assert.equal(plugin.getSortMode("p-other"), "Due Date");
  assert.equal(board.dataset.sortMode, "Manual");
  assert.equal(label.textContent, "Sort: Manual");
});

test("a saved drag order no longer overrides Priority or Due date sorting", async () => {
  const { orderTasksForRender } = await import("../src/sort.ts");
  // The Today tab from the report: drag order put Weekly Review first.
  const tasks: TodoistTask[] = [
    { id: "weekly", content: "☕️ Weekly Review", priority: 3, due: { date: "2026-11-28" } },
    { id: "l2p", content: "L2P", priority: 4, due: { date: "2026-11-28" } },
    { id: "apple", content: "[Your Apple Developer Program will renew](https://x)", priority: 1, due: { date: "2026-11-28" } },
  ];
  const dragOrder = ["weekly", "l2p", "apple"];
  const input = tasks.slice();

  assert.deepEqual(orderTasksForRender(input, "Priority", "UTC", dragOrder).map((t) => t.id), ["l2p", "weekly", "apple"]);
  assert.deepEqual(orderTasksForRender(input, "Due Date", "UTC", dragOrder).map((t) => t.id), ["l2p", "weekly", "apple"]);
  assert.deepEqual(orderTasksForRender(input, "Manual", "UTC", ["apple", "weekly"]).map((t) => t.id), ["apple", "weekly", "l2p"]);
  assert.deepEqual(input.map((t) => t.id), ["weekly", "l2p", "apple"], "the caller's array is not reordered");
});

test("alphabetical sort uses the visible title, so links no longer come first", async () => {
  const { sortTasksLikeTodoist, sortableTitle } = await import("../src/sort.ts");
  assert.equal(sortableTitle("[TikTok - Make Your Day](https://tiktok.com/x)"), "tiktok - make your day");
  assert.equal(sortableTitle("Read [[Projects/Plan|the plan]] **now**"), "read the plan now");
  const tasks: TodoistTask[] = [
    { id: "tiktok", content: "[TikTok - Make Your Day](https://tiktok.com/a)" },
    { id: "tax", content: "Tax relief NHS" },
    { id: "apple", content: "[Your Apple Developer Program](https://developer.apple.com)" },
    { id: "buy", content: "Buy Nikki a gift" },
    { id: "l2p", content: "L2P" },
    { id: "note", content: "[[Nikki's PDFs|Nikki’s PDFs summary]]" },
  ];
  assert.deepEqual(
    sortTasksLikeTodoist(tasks, "Alphabetical", "UTC").map((t) => t.id),
    ["buy", "l2p", "note", "tax", "tiktok", "apple"],
  );
});
