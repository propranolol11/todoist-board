import test from "node:test";
import assert from "node:assert/strict";
import { __resetRequestUrl, __setRequestUrl } from "obsidian";
import TodoistBoardPlugin from "../main.ts";
import { normalizeSettings } from "../src/settings.ts";
import { TodoistBoardStorage } from "../src/storage.ts";
import { STALE_FILTER_MS, TaskStore } from "../src/task-store.ts";
import { isTodoistRequestError, TodoistService } from "../src/todoist-service.ts";
import type { TodoistTask } from "../src/types.ts";

type RequestArgs = { url: string; method?: string; throw?: boolean };

function onlineNavigator() {
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: true } });
}

test("Todoist API v1 JSON errors surface status, tag and retry_after", async () => {
  onlineNavigator();
  __setRequestUrl(async () => ({
    status: 429,
    text: JSON.stringify({
      error: "Too many requests",
      error_code: 35,
      error_tag: "LIMITS_REACHED",
      http_code: 429,
      error_extra: { retry_after: 30 },
    }),
  }));
  const service = new TodoistService("token");
  await assert.rejects(
    () => service.fetchFilteredTasks("today"),
    (error: unknown) => isTodoistRequestError(error)
      && error.status === 429
      && error.errorTag === "LIMITS_REACHED"
      && error.retryAfter === 30,
  );
  __resetRequestUrl();
});

test("every Todoist request opts out of requestUrl throwing so errors are classified", async () => {
  onlineNavigator();
  const seen: RequestArgs[] = [];
  __setRequestUrl(async (args: RequestArgs) => {
    seen.push(args);
    return { status: 200, text: JSON.stringify({ results: [], sync_status: {}, id: "1", content: "x" }) };
  });
  const service = new TodoistService("token");
  await service.fetchFilteredTasks("today");
  await service.getProjects();
  await service.addTask({ content: "x" });
  await service.completeTask("1");
  await service.deleteTask("1");
  await service.moveTaskREST("1", { project_id: "2" });
  await service.postRestTask("1", { content: "y" });
  await service.validateApiKey("token");
  await assert.rejects(() => service.updatePriority("1", 4)); // empty sync_status is rejected
  assert.ok(seen.length >= 9);
  for (const args of seen) assert.equal(args.throw, false, `${args.method ?? "GET"} ${args.url}`);
  __resetRequestUrl();
});

test("a 4xx REST update is not retried over /sync", async () => {
  onlineNavigator();
  const urls: string[] = [];
  __setRequestUrl(async (args: RequestArgs) => {
    urls.push(args.url);
    return { status: 400, text: "{}" };
  });
  const service = new TodoistService("token", { sleep: async () => {} });
  await assert.rejects(() => service.updateTask("1", { content: "x" }), (error: unknown) => isTodoistRequestError(error) && error.status === 400);
  assert.equal(urls.length, 1);
  assert.ok(!urls[0].endsWith("/sync"));
  __resetRequestUrl();
});

function makePlugin(apiKey: string) {
  (globalThis as { window?: unknown }).window ??= globalThis;
  const plugin = new TodoistBoardPlugin() as any;
  plugin.settings = { ...normalizeSettings({}), apiKey };
  plugin.app = {
    vault: { getName: () => "Vault" },
    metadataCache: { getFirstLinkpathDest: () => null },
  };
  plugin.ensureRefactoredRuntime(apiKey);
  plugin.todoistService.sleep = async () => {}; // skip real retry backoff
  return plugin;
}

test("a failed filter fetch keeps cached tasks and is not reported as remote", async () => {
  onlineNavigator();
  const plugin = makePlugin("token-a");
  plugin.taskStoreController.upsert("p0 keep", [{ id: "cached-1", content: "Cached" }]);
  __setRequestUrl(async () => ({ status: 503, text: "Unavailable" }));

  const result = await plugin.fetchFilteredTasksFromREST("token-a", "p0 keep");

  assert.equal(result.source, "cache");
  assert.ok(isTodoistRequestError(result.error));
  assert.deepEqual(result.results.map((task: TodoistTask) => task.id), ["cached-1"]);
  assert.deepEqual(plugin.getViewTasks("p0 keep").map((task: TodoistTask) => task.id), ["cached-1"]);
  __resetRequestUrl();
});

test("no API request is made before a token is set", async () => {
  onlineNavigator();
  const plugin = makePlugin("");
  __setRequestUrl(async () => {
    throw new Error("must not request without a token");
  });
  const result = await plugin.fetchFilteredTasksFromREST("", "today");
  assert.notEqual(result.source, "remote");
  const metadata = await plugin.fetchMetadataFromSync("");
  assert.ok(Array.isArray(metadata.projects));
  __resetRequestUrl();
});

test("tasks no filter lists any more are pruned (no ghost subtasks)", () => {
  const store = new TaskStore(new TodoistBoardStorage("p0-prune"));
  const parent = { id: "parent", content: "Parent" };
  const child = { id: "child", content: "Child", parentId: "parent" };
  const shared = { id: "shared", content: "Shared" };
  store.upsert("#Work", [parent, child, shared]);
  store.upsert("today", [shared]);

  // The child was completed in the Todoist app; #Work no longer returns it.
  store.upsert("#Work", [parent, shared]);

  assert.equal(store.tasksById.child, undefined);
  assert.ok(store.tasksById.shared, "a task another filter still lists is kept");
  assert.ok(store.tasksById.parent);
});

test("only filters far older than the newest refresh are dropped", () => {
  const storage = new TodoistBoardStorage("p0-stale");
  const now = Date.now();
  storage.saveTaskSnapshot({
    tasksById: { a: { id: "a", content: "A" }, b: { id: "b", content: "B" } },
    filterIndex: { old: ["a"], current: ["b"] },
    taskCache: {},
    timestamps: { old: now - STALE_FILTER_MS - 1000, current: now },
  });
  const store = new TaskStore(storage);
  store.hydrate();
  assert.equal(store.filterIndex.old, undefined);
  assert.equal(store.tasksById.a, undefined);
  assert.deepEqual(store.filterIndex.current, ["b"]);

  // A long offline gap (everything equally old) keeps the whole cache.
  const offline = new TodoistBoardStorage("p0-offline");
  offline.saveTaskSnapshot({
    tasksById: { a: { id: "a", content: "A" } },
    filterIndex: { today: ["a"] },
    taskCache: {},
    timestamps: { today: now - 2 * STALE_FILTER_MS },
  });
  const offlineStore = new TaskStore(offline);
  offlineStore.hydrate();
  assert.deepEqual(offlineStore.filterIndex.today, ["a"]);
});

test("after a failed localStorage write, reads return the newer value, not the stale one", () => {
  const values = new Map<string, unknown>();
  let failing = false;
  const app = {
    loadLocalStorage: (key: string) => values.get(key) ?? null,
    saveLocalStorage: (key: string, value: unknown) => {
      if (failing) throw new Error("QuotaExceededError");
      if (value === null) values.delete(key);
      else values.set(key, value);
    },
  };
  const storage = new TodoistBoardStorage(app as never, "p0-quota");
  const meta = (name: string) => ({ projects: [{ id: name, name }], sections: [], labels: [] });

  storage.saveMetadata(meta("v1"));
  failing = true;
  storage.saveMetadata(meta("v2"));
  assert.equal(storage.loadMetadata().projects[0].id, "v2");

  failing = false;
  storage.saveMetadata(meta("v3"));
  assert.equal(storage.loadMetadata().projects[0].id, "v3");
  assert.equal((values.get("p0-quota:metadata") as ReturnType<typeof meta>).projects[0].id, "v3");
});
