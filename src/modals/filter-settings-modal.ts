import { App, Modal, Notice, setIcon } from "obsidian";
import { clearEl } from "../dom";
import type { TodoistBoardSettings } from "../types";

type ToolbarFilter = {
  icon: string;
  title: string;
  filter: string;
  color?: string;
  isDefault?: boolean;
};

export interface FilterSettingsModalOptions {
  app: App;
  settings: TodoistBoardSettings;
  onSave: () => Promise<void>;
  onClearCache: () => void;
  onResetFilterIndex: () => void;
  onRerenderBoards: () => void;
  onRerenderCodeBlocks: () => void;
}

const FILTER_ICON_COLORS = [
  "#FF6B6B", "#F06595", "#CC5DE8", "#845EF7", "#5C7CFA", "#339AF0",
  "#22B8CF", "#20C997", "#51CF66", "#94D82D", "#FCC419", "#FF922B",
  "#FF6B00", "#FFD43B", "#A9E34B", "#69DB7C", "#38D9A9", "#4DABF7",
  "#748FFC", "#9775FA", "#DA77F2", "#F783AC", "#FF8787", "#FF9F40",
];

const OBSIDIAN_ICONS = [
  "check", "calendar", "star", "heart", "search", "plus", "trash", "pencil", "folder", "document",
  "file-plus", "anchor", "zap", "settings", "book-open", "box", "bug", "camera", "cast", "cloud",
  "command", "compass", "database", "download", "eye", "flag", "globe", "image", "key", "layers",
  "link", "list", "lock", "map", "mic", "moon", "music", "pause", "phone", "refresh-cw", "save",
  "scissors", "send", "share", "shield", "shopping-cart", "sliders", "sun", "terminal", "thumbs-up",
  "toggle-left", "trash-2", "trending-up", "upload", "user", "video", "watch", "wifi", "x-circle",
  "alarm-clock", "bell", "briefcase", "coffee", "credit-card", "disc", "dollar-sign",
  "edit-2", "fast-forward", "file-text", "film", "gift", "hand", "home", "inbox", "info", "layout",
  "lightbulb", "list-checks", "loader", "log-in", "log-out", "menu", "message-circle", "navigation",
  "notebook", "package", "palette", "paperclip", "play", "printer", "repeat", "rss", "server", "shopping-bag",
  "sidebar", "smile", "timer", "target", "toggle-right", "swords", "truck", "umbrella", "wallet", "zap-off",
];

export function openFilterSettingsModal(options: FilterSettingsModalOptions) {
  const { app, settings } = options;
  const modal = new Modal(app);
  modal.containerEl.classList.add("todoist-settings-modal");
  modal.titleEl.setText("Toolbar filters");

  if (!settings.filters) settings.filters = [];
  if (settings.filters.length === 0) {
    settings.filters.push({ icon: "star", filter: "today", title: "Today" });
  }

  const renderSettingsUI = () => {
    const container = modal.contentEl;
    clearEl(container);
    container.addClass("tb-fe");

    container.createEl("p", {
      cls: "tb-fe-hint",
      text: "Each filter is a tab in the sidebar toolbar. Tap an icon to change it.",
    });

    const list = container.createDiv({ cls: "tb-fe-list" });
    settings.filters!.forEach((filter, index) => {
      renderFilterCard(list, filter, index, settings, renderSettingsUI);
    });

    const addButton = container.createEl("button", { cls: "tb-fe-add", attr: { type: "button" } });
    setIcon(addButton.createSpan({ cls: "tb-fe-btn-icon" }), "plus");
    addButton.append("Add filter");
    addButton.onclick = () => {
      settings.filters!.push({ icon: "star", title: "", filter: "" });
      renderSettingsUI();
      const inputs = container.querySelectorAll<HTMLInputElement>(".tb-fe-title");
      inputs[inputs.length - 1]?.focus();
    };

    const footer = container.createDiv({ cls: "tb-fe-footer" });
    const clearCacheButton = footer.createEl("button", { cls: "tb-fe-clear", attr: { type: "button" } });
    setIcon(clearCacheButton.createSpan({ cls: "tb-fe-btn-icon" }), "rotate-ccw");
    clearCacheButton.append("Clear cache");
    clearCacheButton.onclick = () => {
      options.onClearCache();
      new Notice("Todoist task cache cleared. Plugin will re-fetch data.");
    };

    const saveButton = footer.createEl("button", { cls: "tb-fe-save mod-cta", text: "Save", attr: { type: "button" } });
    saveButton.onclick = async () => {
      settings.filters!.forEach((filter) => {
        filter.title = (filter.title || "").trim();
        filter.filter = typeof filter.filter === "string" ? filter.filter.trim() : filter.filter;
      });
      if (!settings.filters!.some((filter) => filter.isDefault)) {
        settings.filters![0].isDefault = true;
      }
      settings.filters = [...settings.filters!];

      await options.onSave();
      options.onResetFilterIndex();
      app.workspace.trigger("markdown-preview-rendered");
      options.onRerenderBoards();

      modal.close();
      window.setTimeout(() => options.onRerenderCodeBlocks(), 100);
    };
  };

  // Close an open icon picker when tapping anywhere else.
  modal.containerEl.addEventListener("mousedown", (event: MouseEvent) => {
    modal.containerEl.querySelectorAll(".icon-picker-wrapper.visible").forEach((element) => {
      const trigger = element.previousElementSibling;
      if (!element.contains(event.target as Node) && !trigger?.contains(event.target as Node)) {
        element.classList.remove("visible");
      }
    });
  });

  renderSettingsUI();
  modal.open();
}

function renderFilterCard(
  list: HTMLElement,
  filter: ToolbarFilter,
  index: number,
  settings: TodoistBoardSettings,
  rerender: () => void,
) {
  const card = list.createDiv({ cls: "tb-fe-card" });
  card.dataset.index = String(index);
  if (filter.isDefault) card.addClass("is-default");

  const top = card.createDiv({ cls: "tb-fe-card-top" });
  renderDragHandle(top, card, list, index, settings, rerender);
  renderIconPicker(top, card, filter);

  const titleInput = top.createEl("input", {
    type: "text",
    cls: "tb-fe-title",
    attr: { placeholder: "Name", "aria-label": "Filter name" },
  });
  titleInput.value = filter.title || "";
  titleInput.oninput = () => {
    filter.title = titleInput.value;
  };

  const defaultLabel = top.createEl("label", { cls: "tb-fe-default" });
  const defaultInput = defaultLabel.createEl("input", { type: "radio" });
  defaultInput.name = "todoist-default-filter";
  defaultInput.checked = !!filter.isDefault;
  defaultLabel.createSpan({ text: "Default" });
  defaultLabel.title = "Open this filter first";
  defaultInput.onchange = () => {
    settings.filters!.forEach((item, filterIndex) => {
      item.isDefault = filterIndex === index;
    });
    rerender();
  };

  const deleteButton = top.createEl("button", { cls: "tb-fe-delete", attr: { type: "button" } });
  setIcon(deleteButton, "trash-2");
  deleteButton.setAttribute("aria-label", `Delete ${filter.title || "filter"}`);
  deleteButton.disabled = settings.filters!.length <= 1;
  deleteButton.onclick = () => {
    settings.filters!.splice(index, 1);
    rerender();
  };

  const queryInput = card.createEl("input", {
    type: "text",
    cls: "tb-fe-query",
    attr: {
      placeholder: "Todoist filter query",
      "aria-label": "Todoist filter query",
      autocapitalize: "off",
      autocorrect: "off",
      spellcheck: "false",
    },
  });
  queryInput.value = typeof filter.filter === "string" ? filter.filter : JSON.stringify(filter.filter ?? {});
  queryInput.oninput = () => {
    filter.filter = queryInput.value;
  };
}

function renderDragHandle(
  parent: HTMLElement,
  card: HTMLElement,
  list: HTMLElement,
  index: number,
  settings: TodoistBoardSettings,
  rerender: () => void,
) {
  const dragHandle = parent.createEl("button", { cls: "tb-fe-handle", attr: { type: "button" } });
  dragHandle.draggable = true;
  dragHandle.setAttribute("aria-label", "Drag to reorder filter");
  setIcon(dragHandle, "grip-vertical");

  dragHandle.addEventListener("dragstart", (event: DragEvent) => {
    event.dataTransfer?.setData("text/plain", String(index));
    event.dataTransfer?.setDragImage(card, 16, 16);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
    card.classList.add("is-dragging");
  });
  dragHandle.addEventListener("dragend", () => {
    card.classList.remove("is-dragging");
    list.querySelectorAll(".is-drag-over").forEach((element) => element.classList.remove("is-drag-over"));
  });
  card.addEventListener("dragover", (event: DragEvent) => {
    event.preventDefault();
    card.classList.add("is-drag-over");
    if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  });
  card.addEventListener("dragleave", () => card.classList.remove("is-drag-over"));
  card.addEventListener("drop", (event: DragEvent) => {
    event.preventDefault();
    card.classList.remove("is-drag-over");
    const from = Number(event.dataTransfer?.getData("text/plain"));
    const to = index;
    if (!Number.isInteger(from) || from === to) return;
    const [moved] = settings.filters!.splice(from, 1);
    settings.filters!.splice(to, 0, moved);
    rerender();
  });
}

function renderIconPicker(parent: HTMLElement, card: HTMLElement, filter: ToolbarFilter) {
  const iconCell = parent.createDiv({ cls: "tb-fe-icon-cell" });
  if (filter.color) iconCell.style.setProperty("--filter-icon-color", filter.color);
  const iconTrigger = iconCell.createEl("button", {
    cls: "tb-fe-icon",
    attr: { type: "button", "aria-label": "Change icon and color" },
  });
  setIcon(iconTrigger, filter.icon || "star");

  const iconPicker = iconCell.createDiv({ cls: "icon-picker-wrapper" });
  const colorRow = iconPicker.createDiv({ cls: "icon-color-row" });
  const selectColor = (color: string) => {
    filter.color = color;
    iconCell.style.setProperty("--filter-icon-color", color);
    customColor.value = color;
  };

  FILTER_ICON_COLORS.forEach((color) => {
    const swatch = colorRow.createDiv({ cls: "icon-color-swatch" });
    swatch.style.background = color;
    swatch.onclick = () => selectColor(color);
  });

  const customSwatch = colorRow.createEl("label", { cls: "custom-color-swatch" });
  customSwatch.title = "Choose a custom icon color";
  const customColor = customSwatch.createEl("input", {
    type: "color",
    cls: "icon-color-picker",
    attr: { "aria-label": "Choose a custom icon color" },
  });
  customColor.value = filter.color || "#e44332";
  customColor.oninput = () => selectColor(customColor.value);
  customColor.onchange = () => selectColor(customColor.value);

  OBSIDIAN_ICONS.forEach((iconName) => {
    const iconButton = iconPicker.createSpan({ cls: "icon-grid-btn" });
    setIcon(iconButton, iconName);
    iconButton.title = iconName;
    if (filter.icon === iconName) iconButton.classList.add("selected");

    iconButton.onclick = (event) => {
      event.preventDefault();
      filter.icon = iconName;
      clearEl(iconTrigger);
      setIcon(iconTrigger, iconName);
      iconPicker.classList.remove("visible");
      iconPicker.querySelectorAll<HTMLElement>(".icon-grid-btn").forEach((button) => button.classList.remove("selected"));
      iconButton.classList.add("selected");
    };
  });

  iconTrigger.onclick = (event: MouseEvent) => {
    event.stopPropagation();
    card.ownerDocument.querySelectorAll(".icon-picker-wrapper.visible").forEach((element) => {
      if (element !== iconPicker) element.classList.remove("visible");
    });
    iconPicker.classList.toggle("visible");
    if (iconPicker.classList.contains("visible")) {
      positionIconPicker(iconTrigger, iconPicker);
    }
  };
}

function positionIconPicker(trigger: HTMLElement, picker: HTMLElement) {
  const ownerWindow = trigger.ownerDocument.defaultView ?? window;
  const viewportWidth = ownerWindow.innerWidth;
  const viewportHeight = ownerWindow.innerHeight;
  const margin = 12;
  const triggerRect = trigger.getBoundingClientRect();

  const pickerWidth = Math.min(270, viewportWidth - margin * 2);
  const pickerHeight = Math.min(340, Math.round(viewportHeight * 0.58));
  const preferredLeft = triggerRect.left;
  const preferredTop = triggerRect.bottom + 8;
  const left = Math.max(margin, Math.min(preferredLeft, viewportWidth - pickerWidth - margin));
  const top = Math.max(margin, Math.min(preferredTop, viewportHeight - pickerHeight - margin));

  picker.style.setProperty("--icon-picker-left", `${left}px`);
  picker.style.setProperty("--icon-picker-top", `${top}px`);
  picker.style.setProperty("--icon-picker-width", `${pickerWidth}px`);
  picker.style.setProperty("--icon-picker-max-height", `${pickerHeight}px`);
}
