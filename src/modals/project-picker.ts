import { App, FuzzySuggestModal, setIcon, type FuzzyMatch } from "obsidian";
import type { ProjectChoice } from "../project-choices";

/**
 * Searchable project and section picker (Obsidian's fuzzy suggest modal:
 * full-screen with search on mobile, a quick-switcher popup on desktop).
 */
export class ProjectPickerModal extends FuzzySuggestModal<ProjectChoice> {
  private readonly choices: ProjectChoice[];
  private readonly current: { projectId: string; sectionId: string };
  private readonly colorOf: (choice: ProjectChoice) => string;
  private readonly onPick: (choice: ProjectChoice) => void;

  constructor(
    app: App,
    choices: ProjectChoice[],
    current: { projectId: string; sectionId: string },
    colorOf: (choice: ProjectChoice) => string,
    onPick: (choice: ProjectChoice) => void,
  ) {
    super(app);
    this.choices = choices;
    this.current = current;
    this.colorOf = colorOf;
    this.onPick = onPick;
    this.setPlaceholder("Search projects and sections");
    this.setInstructions([
      { command: "↑↓", purpose: "to navigate" },
      { command: "↵", purpose: "to move the task here" },
      { command: "esc", purpose: "to cancel" },
    ]);
    this.modalEl.addClass("todoist-project-picker");
  }

  getItems(): ProjectChoice[] {
    return this.choices;
  }

  getItemText(choice: ProjectChoice): string {
    return choice.path;
  }

  renderSuggestion(match: FuzzyMatch<ProjectChoice>, el: HTMLElement): void {
    const choice = match.item;
    el.addClass("todoist-project-choice");
    el.toggleClass("is-section", Boolean(choice.section));
    el.setCssProps({ "--tb-choice-depth": String(choice.depth) });
    const icon = el.createSpan({ cls: "todoist-project-choice-icon" });
    const inbox = !choice.section && (choice.project.isInboxProject === true || choice.project.name.trim().toLowerCase() === "inbox");
    setIcon(icon, choice.section ? "layout-list" : inbox ? "inbox" : "hash");
    if (!choice.section && !inbox) icon.setCssProps({ "--tb-choice-color": this.colorOf(choice) });
    el.createSpan({ cls: "todoist-project-choice-name", text: choice.section?.name ?? choice.project.name });
    const selected = String(choice.project.id) === this.current.projectId
      && String(choice.section?.id ?? "") === this.current.sectionId;
    if (selected) setIcon(el.createSpan({ cls: "todoist-project-choice-check" }), "check");
  }

  onChooseItem(choice: ProjectChoice): void {
    this.onPick(choice);
  }
}
