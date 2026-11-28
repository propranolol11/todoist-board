import { App, SuggestModal, prepareFuzzySearch, setIcon } from "obsidian";
import type { Label } from "../types";

export interface LabelChoice {
  name: string;
  label?: Label;
  /** "Create “x”": a label name that does not exist yet (Todoist creates it). */
  create?: boolean;
}

/** Known labels, plus any selected names Todoist has not returned yet, filtered by a query. */
export function labelChoices(labels: Label[], selected: string[], query: string): LabelChoice[] {
  const byName = new Map<string, LabelChoice>();
  for (const label of labels) if (label.name) byName.set(label.name, { name: label.name, label });
  for (const name of selected) if (!byName.has(name)) byName.set(name, { name });
  const text = query.trim().replace(/^@/, "");
  const all = Array.from(byName.values());
  if (!text) return all;
  const search = prepareFuzzySearch(text.toLowerCase());
  const matches = all
    .map((choice) => ({ choice, match: search(choice.name.toLowerCase()) }))
    .filter((entry) => entry.match)
    .sort((a, b) => b.match!.score - a.match!.score)
    .map((entry) => entry.choice);
  const exact = all.some((choice) => choice.name.toLowerCase() === text.toLowerCase());
  // Todoist label names cannot contain spaces.
  if (!exact && !/\s/.test(text)) matches.push({ name: text, create: true });
  return matches;
}

/**
 * Multi-select label picker in Obsidian's suggest modal. Choosing a label
 * toggles it and keeps the list open; Esc (or closing) finishes.
 */
export class LabelPickerModal extends SuggestModal<LabelChoice> {
  private readonly selected: Set<string>;
  private readonly labels: Label[];
  private readonly colorOf: (label?: Label) => string;
  private readonly onDone: (selected: string[]) => void;

  constructor(
    app: App,
    labels: Label[],
    selected: string[],
    colorOf: (label?: Label) => string,
    onDone: (selected: string[]) => void,
  ) {
    super(app);
    this.labels = labels;
    this.colorOf = colorOf;
    this.onDone = onDone;
    this.selected = new Set(selected);
    this.setPlaceholder("Search or create labels");
    this.setInstructions([
      { command: "↵", purpose: "to add or remove" },
      { command: "esc", purpose: "when done" },
    ]);
    this.modalEl.addClass("todoist-label-picker");
  }

  getSuggestions(query: string): LabelChoice[] {
    return labelChoices(this.labels, Array.from(this.selected), query);
  }

  renderSuggestion(choice: LabelChoice, el: HTMLElement): void {
    el.addClass("todoist-label-choice");
    const icon = el.createSpan({ cls: "todoist-label-choice-icon" });
    setIcon(icon, choice.create ? "plus" : "tag");
    icon.setCssProps({ "--tb-choice-color": this.colorOf(choice.label) });
    el.createSpan({
      cls: "todoist-label-choice-name",
      text: choice.create ? `Create “${choice.name}”` : choice.name,
    });
    if (this.selected.has(choice.name)) setIcon(el.createSpan({ cls: "todoist-label-choice-check" }), "check");
  }

  /** Toggle without closing, then redraw the list with the new check marks. */
  selectSuggestion(choice: LabelChoice): void {
    if (this.selected.has(choice.name)) this.selected.delete(choice.name);
    else this.selected.add(choice.name);
    if (choice.create) this.inputEl.value = "";
    this.inputEl.dispatchEvent(new Event("input"));
  }

  onChooseSuggestion(): void {
    // Handled in selectSuggestion so the picker stays open for more labels.
  }

  onClose(): void {
    super.onClose();
    this.onDone(Array.from(this.selected));
  }
}
