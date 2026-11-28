import type { Project, TodoistSection } from "./types";

/** One row in the project picker: a project, or a section inside one. */
export interface ProjectChoice {
  project: Project;
  section?: TodoistSection;
  /** Nesting level: sub-projects and sections are indented. */
  depth: number;
  /** "Work / Clients / Meetings": what search matches against. */
  path: string;
}

const isInbox = (project: Project) =>
  project.isInboxProject === true || project.name.trim().toLowerCase() === "inbox";

const byOrder = <T extends { name: string }>(order: (item: T) => number | undefined) =>
  (a: T, b: T) => (order(a) ?? Number.MAX_SAFE_INTEGER) - (order(b) ?? Number.MAX_SAFE_INTEGER)
    || a.name.localeCompare(b.name);

/**
 * Projects in Todoist's tree order (Inbox first, sub-projects under their
 * parent), each followed by its sections. Archived or deleted items are left out.
 */
export function buildProjectChoices(projects: Project[], sections: TodoistSection[] = []): ProjectChoice[] {
  const active = projects.filter((project) => project.id && !project.isArchived && !project.isDeleted);
  const ids = new Set(active.map((project) => String(project.id)));
  const childrenOf = new Map<string, Project[]>();
  const roots: Project[] = [];
  for (const project of active) {
    const parent = project.parentId ? String(project.parentId) : "";
    if (parent && ids.has(parent) && parent !== String(project.id)) {
      const list = childrenOf.get(parent) ?? [];
      list.push(project);
      childrenOf.set(parent, list);
    } else {
      roots.push(project);
    }
  }
  const sectionsOf = new Map<string, TodoistSection[]>();
  for (const section of sections) {
    if (!section.id || section.isArchived || section.isDeleted || !section.projectId) continue;
    const list = sectionsOf.get(String(section.projectId)) ?? [];
    list.push(section);
    sectionsOf.set(String(section.projectId), list);
  }

  const projectOrder = byOrder<Project>((project) => project.childOrder);
  const sectionOrder = byOrder<TodoistSection>((section) => section.sectionOrder ?? section.order);
  const choices: ProjectChoice[] = [];
  const visited = new Set<string>();
  const walk = (project: Project, depth: number, parentPath: string) => {
    const id = String(project.id);
    if (visited.has(id)) return; // guards against parent cycles in bad data
    visited.add(id);
    const path = parentPath ? `${parentPath} / ${project.name}` : project.name;
    choices.push({ project, depth, path });
    for (const section of (sectionsOf.get(id) ?? []).slice().sort(sectionOrder)) {
      choices.push({ project, section, depth: depth + 1, path: `${path} / ${section.name}` });
    }
    for (const child of (childrenOf.get(id) ?? []).slice().sort(projectOrder)) walk(child, depth + 1, path);
  };
  roots.slice()
    .sort((a, b) => Number(isInbox(b)) - Number(isInbox(a)) || projectOrder(a, b))
    .forEach((project) => walk(project, 0, ""));
  return choices;
}
