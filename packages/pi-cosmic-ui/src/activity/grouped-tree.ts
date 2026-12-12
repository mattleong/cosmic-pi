import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Order from "effect/Order";
import { addGroupSummaries, emptyGroupSummary, summarizeGroup, type GroupSummary } from "./group-summary.ts";
import { isFinished, ownershipIndex, type ActivityRow } from "./model.ts";
import type { ActivitySection } from "./view-protocol.ts";

type Section = ActivitySection | "attention";
interface PresentationBase {
  readonly id: string;
  readonly title: string;
  readonly section: Section;
  readonly parentId: string | undefined;
  readonly depth: number;
  readonly continuations: readonly boolean[];
  readonly children: number;
  readonly expanded: boolean;
  readonly history: boolean;
  readonly summary: GroupSummary;
  readonly breadcrumbs: readonly string[];
}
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

interface NodeState {
  readonly id: string;
  readonly title: string;
  readonly children: Node[];
  section: Section;
  parentId: string | undefined;
  summary: GroupSummary;
  history: boolean;
  matched: boolean;
}
type SectionNode = NodeState & { readonly type: "section" };
type RowNode = NodeState & { readonly type: "member"; readonly row: ActivityRow };
type Node = SectionNode | RowNode;

const ROOT_SECTIONS = { agent: "subagents", command: "tasks", question: "attention" } as const satisfies Record<ActivityRow["kind"], Section>;
const blankNode = (id: string, title: string): NodeState => ({
  id,
  title,
  children: [],
  section: "attention",
  parentId: undefined,
  matched: false,
  summary: emptyGroupSummary,
  history: false,
});
const sectionNode = (section: Section, title: string): SectionNode => ({ ...blankNode(activitySectionId(section), title), type: "section", section });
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
    nodes.set(row.key, { ...blankNode(row.key, row.title), type: "member", row });
  }
  for (const row of rows) {
    const node = nodes.get(row.key);
    if (!node) continue;
    const parent = parents.get(row.key);
    const branch = parent ? nodes.get(parent) : byName[ROOT_SECTIONS[row.kind]];
    if (!branch) continue;
    node.parentId = branch.id;
    branch.children.push(node);
  }
  return { sections: ordered, nodes };
}

export function groupedActivityTree(rows: readonly ActivityRow[], options: GroupedActivityTreeOptions = {}): readonly GroupedActivityRow[] {
  const { sections, nodes } = buildNodes(rows, ownershipIndex(rows).parents);
  const { hideHistory, matches } = options;
  // Classify finished branches from the unfiltered totals. A match also keeps all its owners.
  const complete = (node: Node, section: Section): GroupSummary => {
    node.section = section;
    const row = node.type === "member" ? node.row : undefined;
    let total = row ? summarizeGroup([row]) : emptyGroupSummary;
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
  const kindSection = (node: RowNode) => focused === undefined && node.row.kind !== "question" && node.section === ROOT_SECTIONS[node.row.kind];
  const visit = (node: Node, continuations: readonly boolean[], breadcrumbs: readonly string[]) => {
    if (!visible(node)) return;
    const children = Arr.filter(node.children, visible);
    if (node.type === "section" && !children.length) return;
    const expanded =
      children.length > 0 && !options.collapsed?.has(node.id) && (!node.history || matches !== undefined || options.expandedHistory?.has(node.id) === true);
    const base: PresentationBase = {
      id: node.id,
      title: node.title,
      section: node.section,
      parentId: node.parentId,
      depth: continuations.length,
      continuations,
      children: children.length,
      expanded,
      history: node.history,
      summary: node.summary,
      breadcrumbs: [...breadcrumbs, node.title],
    };
    result.push(node.type === "section" ? { ...base, type: "section" } : { ...base, type: "member", row: node.row, kindSection: kindSection(node) });
    if (!expanded) return;
    const ordered = Arr.sort(
      children,
      Order.mapInput(Order.Boolean, (child: Node) => child.history),
    );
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
