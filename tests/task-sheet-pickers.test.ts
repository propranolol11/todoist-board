import test from "node:test";
import assert from "node:assert/strict";
import { buildProjectChoices } from "../src/project-choices.ts";
import { LabelPickerModal, labelChoices } from "../src/modals/label-picker.ts";
import { repeatPresets } from "../src/task-dates.ts";
import type { Label, Project, TodoistSection } from "../src/types.ts";

test("project picker: Inbox first, sub-projects under parents, each followed by its sections", () => {
  const projects: Project[] = [
    { id: "work", name: "Work", childOrder: 2 },
    { id: "clients", name: "Clients", parentId: "work", childOrder: 1 },
    { id: "home", name: "Home", childOrder: 1 },
    { id: "inbox", name: "Inbox", isInboxProject: true, childOrder: 9 },
    { id: "old", name: "Old", isArchived: true },
    { id: "loop-a", name: "Loop A", parentId: "loop-b" },
    { id: "loop-b", name: "Loop B", parentId: "loop-a" },
  ];
  const sections: TodoistSection[] = [
    { id: "s2", name: "Later", projectId: "work", sectionOrder: 2 },
    { id: "s1", name: "Meetings", projectId: "work", sectionOrder: 1 },
    { id: "gone", name: "Gone", projectId: "work", isArchived: true },
  ];
  const rows = buildProjectChoices(projects, sections).map((choice) => `${"  ".repeat(choice.depth)}${choice.path}`);
  assert.deepEqual(rows, [
    "Inbox",
    "Home",
    "Work",
    "  Work / Meetings",
    "  Work / Later",
    "  Work / Clients",
  ]);
});

test("label search filters, offers to create a new label, and keeps unknown selected labels", () => {
  const labels: Label[] = [{ id: "1", name: "errand" }, { id: "2", name: "deep-work" }];
  const names = (query: string, selected: string[] = []) =>
    labelChoices(labels, selected, query).map((choice) => (choice.create ? `+${choice.name}` : choice.name));

  assert.deepEqual(names(""), ["errand", "deep-work"]);
  assert.deepEqual(names("", ["someday"]), ["errand", "deep-work", "someday"]);
  assert.deepEqual(names("deep"), ["deep-work", "+deep"]);
  assert.deepEqual(names("@errand"), ["errand"], "an exact name does not offer creating it again");
  assert.deepEqual(names("two words"), [], "Todoist label names cannot contain spaces");
});

test("the label picker toggles without closing and reports the selection when closed", () => {
  const labels: Label[] = [{ id: "1", name: "errand" }, { id: "2", name: "deep-work" }];
  let done: string[] | null = null;
  const picker = new LabelPickerModal({} as never, labels, ["errand"], () => "#999", (selected) => { done = selected; });
  picker.selectSuggestion({ name: "deep-work" });
  picker.selectSuggestion({ name: "errand" });
  picker.selectSuggestion({ name: "new-one", create: true });
  assert.equal(done, null, "still open while choosing");
  picker.close();
  assert.deepEqual(done, ["deep-work", "new-one"]);
});

test("repeat presets follow the task's date and are Todoist rules", () => {
  const presets = repeatPresets("2026-12-03");
  assert.deepEqual(presets.map((preset) => preset.value), [
    "every day",
    "every weekday",
    "every thursday",
    "every 3rd",
    "every dec 3",
  ]);
  assert.equal(presets[2].label, "Every week on Thursday");
  assert.equal(presets[3].label, "Every month on the 3rd");
  assert.deepEqual(repeatPresets("2026-11-11").slice(3).map((p) => p.value), ["every 11th", "every nov 11"]);
  // No date yet: anchored on today.
  assert.equal(repeatPresets("", new Date(2026, 10, 28))[2].value, "every saturday");
});
