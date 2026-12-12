import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Order from "effect/Order";
import { addGroupSummaries, emptyGroupSummary, rowSummary, type GroupSummary } from "./group-summary.ts";
import { isFinished, ownershipIndex, type ActivityRow } from "./model.ts";
import type { ActivitySection } from "./view-protocol.ts";

type Section = ActivitySection | "attention";
type PresentationBase = Readonly<Pick<Node, "id" | "title" | "section" | "parentId" | "history" | "summary">> & {
  readonly depth: number;
  readonly continuations: readonly boolean[];
  readonly children: number;
  readonly expanded: boolean;
  readonly breadcrumbs: readonly string[];
};
export type GroupedActivityRow = PresentationBase &
  (
    | { readonly type: "section" }
    | {
        readonly type: "member";
        readonly row: ActivityRow;
        /** The row sits under a visible section heading that names its kind, such as `Tasks`. */
        readonly kindSection: boolean;
      }
  );
export const groupedActivitySource = (entry: GroupedActivityRow | undefined): ActivityRow | undefined => (entry && "row" in entry ? entry.row : undefined);

export const activitySectionId = (section: Section): string => `section:${section}`;

interface Node {
  readonly id: string;
  readonly title: string;
  readonly children: Node[];
  readonly row?: ActivityRow;
  section: Section;
  parentId: string | undefined;
  summary: GroupSummary;
  history: boolean;
  matched: boolean;
}

const ROOT_SECTIONS = { agent: "subagents", command: "tasks", question: "attention" } as const satisfies Record<ActivityRow["kind"], Section>;
const branch = (id: string, title: string, section: Section, row?: ActivityRow): Node => ({
  id,
  title,
  section,
  ...(row && { row }),
  children: [],
  parentId: undefined,
  matched: false,
  summary: emptyGroupSummary,
  history: false,
});
const sectionNode = (section: Section, title: string) => branch(activitySectionId(section), title, section);

interface GroupedActivityTreeOptions {
  readonly collapsed?: ReadonlySet<string>;
  readonly expandedHistory?: ReadonlySet<string>;
  readonly focus?: string;
  readonly hideHistory?: boolean;
  /**
   * Keeps only matching rows and the owners above them, with each branch that leads to a match open unless `collapsed` folds it, and drops sections without a
   * match.
   */
  readonly matches?: (row: ActivityRow) => boolean;
}

function buildNodes(rows: readonly ActivityRow[], parents: ReadonlyMap<string, string>) {
  // What needs the user leads.
  const byName = { attention: sectionNode("attention", "Attention"), subagents: sectionNode("subagents", "Subagents"), tasks: sectionNode("tasks", "Tasks") };
  const ordered = [byName.attention, byName.subagents, byName.tasks];
  const nodes = new Map<string, Node>(Arr.map(ordered, (node) => [node.id, node]));
  for (const row of rows) {
    // Only failures still need inspection after a standalone question settles. Exclude the
    // others from the section's counts as well as its list.
    if (row.kind === "question" && !parents.has(row.key) && (row.status === "done" || row.status === "cancelled")) continue;
    nodes.set(row.key, branch(row.key, row.title, "attention", row));
  }
  for (const row of rows) {
    const node = nodes.get(row.key);
    if (!node) continue;
    const parent = parents.get(row.key);
    const owner = parent ? nodes.get(parent) : byName[ROOT_SECTIONS[row.kind]];
    if (!owner) continue;
    node.parentId = owner.id;
    owner.children.push(node);
  }
  return { sections: ordered, nodes };
}

export function groupedActivityTree(rows: readonly ActivityRow[], options: GroupedActivityTreeOptions = {}): readonly GroupedActivityRow[] {
  const { sections, nodes } = buildNodes(rows, ownershipIndex(rows).parents);
  const { hideHistory, matches } = options;
  // Classify finished branches from the unfiltered totals. A match also keeps all its owners.
  const complete = (node: Node, section: Section): GroupSummary => {
    node.section = section;
    const { row } = node;
    let total = row ? rowSummary(row) : emptyGroupSummary;
    node.summary = total;
    for (const child of node.children) {
      total = addGroupSummaries(total, complete(child, section));
      if (hideHistory && !child.history) node.summary = addGroupSummaries(node.summary, child.summary);
      node.matched ||= child.matched;
    }
    if (!hideHistory) node.summary = total;
    node.matched ||= !matches || (row !== undefined && matches(row));
    node.history = row !== undefined && total.terminal === total.items && total.awaited === 0 && isFinished(row) && !row.awaited;
    return total;
  };
  for (const section of sections) complete(section, section.section);
  const visible = (node: Node) => (!hideHistory || !node.history) && node.matched;
  const result: GroupedActivityRow[] = [];
  const focused = options.focus ? nodes.get(options.focus) : undefined;
  // `Subagents` and `Tasks` name their rows' kind; `Attention` doesn't, and a focused subtree is
  // drawn without its section heading.
  const kindSection = (row: ActivityRow, section: Section) => !focused && row.kind !== "question" && section === ROOT_SECTIONS[row.kind];
  const visit = (node: Node, continuations: readonly boolean[], breadcrumbs: readonly string[]) => {
    if (!visible(node)) return;
    const children = Arr.filter(node.children, visible);
    const { row, section, id, title, parentId, history, summary } = node;
    if (!row && !children.length) return;
    const expanded = children.length > 0 && !options.collapsed?.has(id) && (!history || matches !== undefined || options.expandedHistory?.has(id) === true);
    const base = {
      id,
      title,
      section,
      parentId,
      depth: continuations.length,
      continuations,
      children: children.length,
      expanded,
      history,
      summary,
      breadcrumbs: [...breadcrumbs, title],
    };
    result.push(row ? { ...base, type: "member", row, kindSection: kindSection(row, section) } : { ...base, type: "section" });
    if (!expanded) return;
    const ordered = Arr.sortWith(children, (child) => child.history, Order.Boolean);
    Arr.forEach(ordered, (child, index) => visit(child, [...continuations, index < ordered.length - 1], base.breadcrumbs));
  };
  if (focused) visit(focused, [], []);
  else for (const section of sections) visit(section, [], []);
  return result;
}

// Immutable snapshots share the fully expanded tree across selection, detail and filtering.
export const fullActivityTree = Fn.memoize((rows: readonly ActivityRow[]) => {
  const entries = groupedActivityTree(rows, { expandedHistory: new Set(Arr.map(rows, (row) => row.key)) });
  const byId = new Map(Arr.map(entries, (entry) => [entry.id, entry] as const));
  const members = Arr.filter(entries, (entry) => entry.type === "member");
  const path = (id: string) => {
    const ancestors: GroupedActivityRow[] = [];
    let entry = byId.get(id);
    while (entry) {
      ancestors.unshift(entry);
      entry = entry.parentId ? byId.get(entry.parentId) : undefined;
    }
    return ancestors;
  };
  return { entries, members, byId, path };
});
