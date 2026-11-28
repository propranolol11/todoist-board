import { App, Notice, Plugin, PluginSettingTab, Setting, requireApiVersion, setIcon } from "obsidian";
import type { SettingDefinitionItem } from "obsidian";
import { COMMON_TIMEZONES } from "./settings";
import type { AddTaskModalSettings, ChinBarSettings, ContextMenuSettings, TodoistBoardSettings } from "./types";

type SettingsTabId = "getting-started" | "preferences" | "advanced" | "support";
type SettingsFocusTarget = "add-task-modal";

export interface TodoistSettingsPlugin {
  settings: TodoistBoardSettings;
  saveSettings(): Promise<void>;
  savePluginData(): Promise<void>;
  validateTodoistApiKey(apiKey: string): Promise<boolean>;
  checkTodoistApiKey?(apiKey: string): Promise<"valid" | "invalid" | "unreachable">;
  onApiTokenSaved?(): Promise<void>;
}

export class TodoistBoardSettingTab extends PluginSettingTab {
  private activeTab: SettingsTabId = "getting-started";
  private pendingFocusTarget: SettingsFocusTarget | null = null;
  private settingsHostEl: HTMLElement | null = null;
  readonly plugin: TodoistSettingsPlugin;

  constructor(app: App, plugin: Plugin & TodoistSettingsPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  // A non-empty definition list replaces display() on Obsidian 1.13+. Keep one
  // searchable host definition so the existing tabbed UI remains the renderer.
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: "Todoist Board settings",
        desc: "Connect Todoist and configure the board, menus, task fields, and display.",
        aliases: [
          "API token", "Connect Todoist", "Authentication", "Getting started", "Tab badges",
          "Context menu", "Schedule today", "Schedule tomorrow", "Set priority", "Edit task",
          "Delete task", "Open in Todoist", "Chin bar", "Hide task", "Set deadline",
          "Add task fields", "Due date", "Repeats", "Deadline", "Priority", "Project", "Labels",
          "Advanced", "Console logging", "Timezone mode", "Manual timezone", "Support",
        ],
        render: (setting) => {
          this.containerEl.addClass("todoist-board-settings-tab");
          setting.settingEl.empty();
          setting.settingEl.addClass("todoist-settings-tabbed-host");
          this.renderLegacySettings(setting.settingEl);
          return () => {
            if (this.settingsHostEl === setting.settingEl) this.settingsHostEl = null;
          };
        },
      },
    ];
  }

  display(): void {
    this.renderLegacySettings();
  }

  private renderLegacySettings(containerEl = this.settingsHostEl ?? this.containerEl): void {
    this.settingsHostEl = containerEl;
    containerEl.empty();
    containerEl.addClass("todoist-board-settings-tab");

    const pluginSettings = this.plugin.settings;
    const shell = containerEl.createDiv({ cls: "todoist-settings-shell" });
    const tabList = shell.createDiv({ cls: "todoist-settings-tabs" });
    const content = shell.createDiv({ cls: "todoist-settings-panel" });

    const tabs: Array<{ id: SettingsTabId; label: string; icon: string }> = [
      { id: "getting-started", label: "Start", icon: "sparkles" },
      { id: "preferences", label: "Preferences", icon: "mouse-pointer-click" },
      { id: "advanced", label: "Advanced", icon: "sliders-horizontal" },
      { id: "support", label: "Support", icon: "heart" },
    ];

    tabs.forEach((tab) => {
      const button = tabList.createEl("button", { cls: "todoist-settings-tab", type: "button" });
      const icon = button.createSpan({ cls: "todoist-settings-tab-icon" });
      setIcon(icon, tab.icon);
      button.createSpan({ text: tab.label });
      const selected = this.activeTab === tab.id;
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-selected", String(selected));
      button.onclick = () => {
        this.activeTab = tab.id;
        this.renderLegacySettings(containerEl);
      };
    });

    if (this.activeTab === "getting-started") {
      this.renderGettingStarted(content);
    } else if (this.activeTab === "preferences") {
      this.renderPreferences(content, pluginSettings);
    } else if (this.activeTab === "advanced") {
      this.renderAdvanced(content, pluginSettings);
    } else {
      this.renderSupport(content);
    }
  }

  public openPreferencesAddTaskModalSection() {
    this.activeTab = "preferences";
    this.pendingFocusTarget = "add-task-modal";
    if (requireApiVersion("1.13.0")) {
      this.update();
    } else {
      this.renderLegacySettings();
    }
  }

  private renderGettingStarted(container: HTMLElement) {
    this.renderPanelHeader(
      container,
      "Start",
      "Connect Todoist.",
    );

    const authCard = container.createDiv({ cls: "todoist-settings-card todoist-settings-auth-card" });
    this.renderApiTokenSetting(new Setting(authCard).setName("API token"));
    this.renderGettingStartedHelp(authCard, container);
  }

  private renderApiTokenSetting(setting: Setting) {
    setting.addText((text) => {
      text
        .setPlaceholder("Paste API token")
        .setValue(this.plugin.settings.apiKey);
      text.inputEl.type = "password";

      const submitBtn = setting.controlEl.createEl("button", {
        text: "Submit",
        cls: "todoist-settings-submit-token",
        type: "button",
      });
      const indicator = setting.controlEl.createSpan({ cls: "todoist-settings-token-status" });

      submitBtn.onclick = async () => {
        indicator.textContent = "Checking...";
        try {
          const result = this.plugin.checkTodoistApiKey
            ? await this.plugin.checkTodoistApiKey(text.inputEl.value)
            : (await this.plugin.validateTodoistApiKey(text.inputEl.value) ? "valid" : "invalid");
          if (result === "unreachable") {
            // Not the token's fault: don't tell the user it is wrong.
            indicator.textContent = "Couldn't reach Todoist. Check your connection and try again.";
            return;
          }
          if (result !== "valid") throw new Error("Invalid");
          this.plugin.settings.apiKey = text.inputEl.value;
          await this.plugin.savePluginData();
          indicator.textContent = "Saved securely";
          void this.plugin.onApiTokenSaved?.().catch(() => {
            new Notice("Token saved, but Todoist could not be reached. Try syncing again shortly.");
          });
        } catch {
          indicator.textContent = "Invalid token";
        }
      };
    });
  }

  private renderGettingStartedHelp(authCard: HTMLElement, container = authCard) {
    const authLinks = authCard.createDiv({ cls: "todoist-settings-link-row" });
    this.createExternalLink(
      authLinks,
      "Todoist integrations",
      "https://todoist.com/app/settings/integrations",
      "external-link",
    );
    this.createExternalLink(
      authLinks,
      "Token help",
      "https://www.todoist.com/help/articles/8048880904476",
      "help-circle",
    );

    const securityNote = authCard.createEl("details", { cls: "todoist-settings-security-note" });
    securityNote.createEl("summary", { text: "How is my token stored?" });
    const securityCopy = securityNote.createEl("p");
    securityCopy.appendText("Todoist Board stores your API token in Obsidian Secret Storage when available, with plugin data fallback for older Obsidian versions. ");
    securityCopy.createEl("a", {
      href: "https://docs.obsidian.md/plugins/guides/secret-storage",
      text: "Obsidian docs",
    }).setAttribute("target", "_blank");
    securityCopy.querySelector("a")?.setAttribute("rel", "noopener noreferrer");

    const nextSection = container.createDiv({ cls: "todoist-settings-card todoist-settings-next" });
    this.renderHeading(nextSection, "Next", "todoist-settings-card-title");
    const nextList = nextSection.createEl("ul", { cls: "todoist-settings-next-list" });
    nextList.createEl("li", { text: "Command palette: Open Todoist Board" });
    const codeItem = nextList.createEl("li");
    codeItem.appendText("Inline board:");
    const snippet = "```todoist-board\nfilter: today\n```";
    const snippetWrapper = codeItem.createDiv({ cls: "todoist-settings-copy-code" });
    const snippetPre = snippetWrapper.createEl("pre", { cls: "todoist-settings-code-example" });
    snippetPre.createEl("code", { text: snippet });
    const copyButton = snippetWrapper.createEl("button", {
      cls: "todoist-settings-copy-code-button",
      text: "Copy",
      type: "button",
    });
    copyButton.onclick = async () => {
      try {
        await navigator.clipboard.writeText(snippet);
        new Notice("Copied Todoist Board block", 1500);
      } catch {
        new Notice("Could not copy block", 1500);
      }
    };
    const repoItem = nextList.createEl("li");
    repoItem.appendText("Filters: ");
    this.createExternalLink(repoItem, "GitHub", "https://github.com/propranolol11/todoist-board", "github");
  }

  private renderAdvanced(container: HTMLElement, pluginSettings: TodoistBoardSettings) {
    this.renderPanelHeader(
      container,
      "Advanced",
      "",
    );

    const advancedCard = container.createDiv({ cls: "todoist-settings-card" });
    new Setting(advancedCard)
      .setName("Console logging")
      .addToggle((toggle) => {
        toggle
          .setValue(!!this.plugin.settings.enableLogs)
          .onChange(async (value) => {
            this.plugin.settings.enableLogs = value;
            await this.plugin.saveSettings();
            new Notice(value ? "Console logging: ON" : "Console logging: OFF", 1500);
          });
      });

    new Setting(advancedCard)
      .setName("Timezone mode")
      .addDropdown((dropdown) =>
        dropdown
          .addOption("auto", "Auto (use device timezone)")
          .addOption("manual", "Manual")
          .setValue(pluginSettings.timezoneMode)
          .onChange(async (value: string) => {
            pluginSettings.timezoneMode = value as "auto" | "manual";
            await this.plugin.saveSettings();
            this.renderLegacySettings();
          }),
      );

    if (pluginSettings.timezoneMode === "manual") {
      new Setting(advancedCard)
        .setName("Manual timezone")
        .addDropdown((dropdown) => {
          for (const timezone of COMMON_TIMEZONES) dropdown.addOption(timezone, timezone);
          dropdown.setValue(this.plugin.settings.manualTimezone);
          dropdown.onChange(async (value) => {
            this.plugin.settings.manualTimezone = value;
            await this.plugin.saveSettings();
            new Notice("Timezone saved. Restart Obsidian to apply.");
          });
        });
    }
  }

  private renderPreferences(container: HTMLElement, pluginSettings: TodoistBoardSettings) {
    container.addClass("todoist-settings-preferences-panel");

    const displaySection = container.createDiv({ cls: "todoist-settings-card todoist-settings-preferences-display" });
    new Setting(displaySection)
      .setName("Tab badges")
      .addToggle((toggle) => {
        toggle
          .setValue(pluginSettings.showTabBadges !== false)
          .onChange(async (value) => {
            pluginSettings.showTabBadges = value;
            await this.plugin.saveSettings();
          });
      });

    const contextMenuSection = container.createDiv({ cls: "settings-context-preview-section" });
    this.renderHeading(contextMenuSection, "Context menu", "settings-context-preview-title")
      .setDesc("Right-click a task on desktop. On mobile, tap a task with two fingers.");

    const actions: Array<{ key: keyof ContextMenuSettings; label: string; icon: string }> = [
      { key: "scheduleToday", label: "Today", icon: "calendar" },
      { key: "scheduleTomorrow", label: "Tomorrow", icon: "calendar-clock" },
      { key: "setPriority", label: "Priority", icon: "flag" },
      { key: "editTask", label: "Edit", icon: "pencil" },
      { key: "deleteTask", label: "Delete", icon: "trash-2" },
      { key: "openInTodoist", label: "Open", icon: "external-link" },
    ];

    const previewMenu = contextMenuSection.createDiv({ cls: "settings-chin-preview settings-context-actions" });
    const ensureContextMenuActions = (): ContextMenuSettings => {
      if (!pluginSettings.contextMenuActions) {
        pluginSettings.contextMenuActions = {} as ContextMenuSettings;
      }
      return pluginSettings.contextMenuActions;
    };
    const actionIsEnabled = (key: keyof ContextMenuSettings): boolean =>
      pluginSettings.contextMenuActions?.[key] ?? true;

    actions.forEach((action) => {
      const actionButton = previewMenu.createEl("button", {
        cls: "settings-chin-action",
        type: "button",
      });
      const menuIcon = actionButton.createSpan({ cls: "settings-chin-action-icon" });
      setIcon(menuIcon, action.icon);
      actionButton.createSpan({ text: action.label });

      const syncActionButton = () => {
        const enabled = actionIsEnabled(action.key);
        actionButton.classList.toggle("is-enabled", enabled);
        actionButton.setAttribute("aria-pressed", String(enabled));
        actionButton.setAttribute("aria-label", `${enabled ? "Hide" : "Show"} ${action.label}`);
        actionButton.title = enabled ? "Shown in menu" : "Hidden from menu";
      };

      syncActionButton();
      actionButton.addEventListener("click", () => {
        void (async () => {
        const contextMenuActions = ensureContextMenuActions();
        contextMenuActions[action.key] = !actionIsEnabled(action.key);
        syncActionButton();
        await this.plugin.saveSettings();
        })();
      });
    });

    const chinBarSection = container.createDiv({ cls: "settings-chin-preview-section" });
    this.renderHeading(chinBarSection, "Chin bar", "settings-context-preview-title");

    const chinActions: Array<{ key: keyof ChinBarSettings; label: string; icon: string }> = [
      { key: "scheduleToday", label: "Today", icon: "calendar" },
      { key: "scheduleTomorrow", label: "Tmrw", icon: "sunrise" },
      { key: "editTask", label: "Edit", icon: "pencil" },
      { key: "hideTask", label: "Hide", icon: "eye" },
      { key: "setPriority", label: "Priority", icon: "flag" },
      { key: "setDeadline", label: "Deadline", icon: "target" },
      { key: "deleteTask", label: "Delete", icon: "trash-2" },
      { key: "openInTodoist", label: "Open", icon: "external-link" },
    ];
    const previewChin = chinBarSection.createDiv({ cls: "settings-chin-preview" });
    const ensureChinBarActions = (): ChinBarSettings => {
      if (!pluginSettings.chinBarActions) {
        pluginSettings.chinBarActions = {} as ChinBarSettings;
      }
      return pluginSettings.chinBarActions;
    };
    const chinActionIsEnabled = (key: keyof ChinBarSettings): boolean =>
      pluginSettings.chinBarActions?.[key] ?? false;

    chinActions.forEach((action) => {
      const actionButton = previewChin.createEl("button", {
        cls: "settings-chin-action",
        type: "button",
      });
      const icon = actionButton.createSpan({ cls: "settings-chin-action-icon" });
      setIcon(icon, action.icon);
      actionButton.createSpan({ text: action.label });

      const syncActionButton = () => {
        const enabled = chinActionIsEnabled(action.key);
        actionButton.classList.toggle("is-enabled", enabled);
        actionButton.setAttribute("aria-pressed", String(enabled));
        actionButton.setAttribute("aria-label", `${enabled ? "Hide" : "Show"} ${action.label}`);
      };

      syncActionButton();
      actionButton.addEventListener("click", () => {
        void (async () => {
        const chinBarActions = ensureChinBarActions();
        chinBarActions[action.key] = !chinActionIsEnabled(action.key);
        syncActionButton();
        await this.plugin.saveSettings();
        })();
      });
    });

    const addTaskSection = container.createDiv({ cls: "settings-chin-preview-section" });
    addTaskSection.dataset.settingsSection = "add-task-modal";
    this.renderHeading(addTaskSection, "Add task fields", "settings-context-preview-title");

    const addTaskActions: Array<{ key: keyof AddTaskModalSettings; label: string; icon: string }> = [
      { key: "dueDate", label: "Date", icon: "calendar" },
      { key: "repeats", label: "Repeats", icon: "repeat" },
      { key: "deadline", label: "Deadline", icon: "target" },
      { key: "priority", label: "Priority", icon: "flag" },
      { key: "project", label: "Project", icon: "inbox" },
      { key: "labels", label: "Labels", icon: "tag" },
    ];
    const previewAddTask = addTaskSection.createDiv({ cls: "settings-chin-preview settings-add-task-preview" });
    const ensureAddTaskModal = (): AddTaskModalSettings => {
      if (!pluginSettings.addTaskModal) {
        pluginSettings.addTaskModal = {} as AddTaskModalSettings;
      }
      return pluginSettings.addTaskModal;
    };
    const addTaskControlIsEnabled = (key: keyof AddTaskModalSettings): boolean =>
      pluginSettings.addTaskModal?.[key] ?? true;

    addTaskActions.forEach((action) => {
      const actionButton = previewAddTask.createEl("button", {
        cls: "settings-chin-action",
        type: "button",
      });
      const icon = actionButton.createSpan({ cls: "settings-chin-action-icon" });
      setIcon(icon, action.icon);
      actionButton.createSpan({ text: action.label });

      const syncActionButton = () => {
        const enabled = addTaskControlIsEnabled(action.key);
        actionButton.classList.toggle("is-enabled", enabled);
        actionButton.setAttribute("aria-pressed", String(enabled));
        actionButton.setAttribute("aria-label", `${enabled ? "Hide" : "Show"} ${action.label}`);
      };

      syncActionButton();
      actionButton.addEventListener("click", () => {
        void (async () => {
        const addTaskModal = ensureAddTaskModal();
        addTaskModal[action.key] = !addTaskControlIsEnabled(action.key);
        syncActionButton();
        await this.plugin.saveSettings();
        })();
      });
    });

    this.focusSectionIfPending("add-task-modal", addTaskSection);
  }

  private focusSectionIfPending(target: SettingsFocusTarget, element: HTMLElement) {
    if (this.pendingFocusTarget !== target) return;
    window.requestAnimationFrame(() => {
      element.scrollIntoView({ block: "start", behavior: "smooth" });
      element.classList.add("is-settings-focus-target");
      window.setTimeout(() => {
        element.classList.remove("is-settings-focus-target");
      }, 1400);
    });
    this.pendingFocusTarget = null;
  }

  private renderSupport(container: HTMLElement) {
    this.renderPanelHeader(
      container,
      "Support",
      "Useful links and ways to support the plugin.",
    );

    const supportCard = container.createDiv({ cls: "todoist-settings-card todoist-settings-support-card" });
    this.renderHeading(supportCard, "Support my work", "todoist-settings-card-title");
    supportCard.createEl("p", {
      text: "If Todoist Board is helping your workflow, you can support ongoing development.",
      cls: "todoist-settings-card-desc",
    });
    const coffeeButton = supportCard.createEl("button", {
      cls: "todoist-settings-primary-link",
      text: "Coffee season",
      type: "button",
    });
    coffeeButton.onclick = () => window.open("https://ko-fi.com/jamiedaghaim", "_blank");

    const repoCard = container.createDiv({ cls: "todoist-settings-card" });
    this.renderHeading(repoCard, "Project links", "todoist-settings-card-title");
    repoCard.createEl("p", {
      text: "Report issues, browse examples, and follow release notes on GitHub.",
      cls: "todoist-settings-card-desc",
    });
    this.createExternalLink(repoCard, "Open GitHub repo", "https://github.com/propranolol11/todoist-board", "external-link");

    const bugCard = container.createDiv({ cls: "todoist-settings-card" });
    this.renderHeading(bugCard, "Submit a bug", "todoist-settings-card-title");
    bugCard.createEl("p", {
      text: "Found something broken? Open a GitHub issue so it can be tracked.",
      cls: "todoist-settings-card-desc",
    });
    this.createExternalLink(
      bugCard,
      "Open new issue",
      "https://github.com/propranolol11/todoist-board/issues/new",
      "bug",
    );
  }

  private renderPanelHeader(container: HTMLElement, title: string, description: string) {
    const header = container.createDiv({ cls: "todoist-settings-panel-header" });
    this.renderHeading(header, title, "todoist-settings-panel-title");
    if (description) {
      header.createEl("p", { text: description, cls: "todoist-settings-panel-desc" });
    }
  }

  private renderHeading(container: HTMLElement, title: string, titleClass: string) {
    const heading = new Setting(container)
      .setName(title)
      .setHeading();
    heading.settingEl.addClass("todoist-settings-heading");
    heading.nameEl.addClass(titleClass);
    return heading;
  }

  private renderTipCard(
    container: HTMLElement,
    title: string,
    description: string,
    iconName: string,
    code?: string,
  ) {
    const card = container.createDiv({ cls: "todoist-settings-tip-card" });
    const icon = card.createSpan({ cls: "todoist-settings-tip-icon" });
    setIcon(icon, iconName);
    this.renderHeading(card, title, "todoist-settings-card-title");
    card.createEl("p", { text: description, cls: "todoist-settings-card-desc" });
    if (code) {
      const pre = card.createEl("pre", { cls: "todoist-settings-code-example" });
      pre.createEl("code", { text: code });
    }
  }

  private createExternalLink(container: HTMLElement, label: string, href: string, iconName: string) {
    const link = container.createEl("a", { cls: "todoist-settings-link", href });
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
    const icon = link.createSpan({ cls: "todoist-settings-link-icon" });
    setIcon(icon, iconName);
    link.createSpan({ text: label });
    return link;
  }
}
