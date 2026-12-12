import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import type { FullScreenAction, FullScreenKeymapOptions, FullScreenSelectionKeybindingId } from "../manager/keymap.ts";
import { listDetailMotionFromAction, type DetailWindowPosition } from "../manager/list-detail.ts";
import { ListDetailShell } from "../manager/list-detail-shell.ts";
import { isListMotion } from "../manager/list-navigation.ts";
import { activityActionKeys, type ActivityActionKeys, activityShortcuts, isSectionAction } from "./action-keys.ts";
import { activityCanFollow, needsYou } from "./attention.ts";
import { activityFilterMatcher } from "./filter.ts";
import { activityInspectionKey } from "./widget-projection.ts";
import { isFinished, type ActivityAction, type ActivityRow } from "./model.ts";
import type { ActivityActionRequest, ActivityDetailRequest } from "./service.ts";
import { activitySectionId, fullActivityTree, groupedActivitySource as source, groupedActivityTree, type GroupedActivityRow as Entry } from "./grouped-tree.ts";
import { renderGroupedActivity, type ActivityFilterView } from "./grouped-render.ts";
import type { ActivitySection } from "./view-protocol.ts";
import type { ActivityDetail } from "./protocol.ts";
import { findOrUndefined } from "pi-cosmic-core/array";

export interface ActivityPresentation {
  readonly shell: ListDetailShell;
  readonly collapsed: Set<string>;
  readonly expandedHistory: Set<string>;
  /** Failures the user has looked at, by `activityInspectionKey`; the widget retires them. */
  readonly inspected: Set<string>;
  focus: string | undefined;
}
export const freshActivityPresentation = (): ActivityPresentation => ({
  shell: new ListDetailShell(),
  collapsed: new Set(),
  expandedHistory: new Set(),
  inspected: new Set(),
  focus: undefined,
});
export interface ActivityComponentOptions {
  readonly snapshot: () => readonly ActivityRow[];
  readonly initialSection?: ActivitySection;
  readonly starting?: () => number;
  readonly presentation?: ActivityPresentation;
  readonly theme: Pick<Theme, "fg" | "bold"> & Partial<Pick<Theme, "bg">>;
  readonly height: () => number;
  readonly now?: () => number;
  readonly close: (action?: ActivityActionRequest) => void;
  readonly invoke?: (action: ActivityActionRequest) => void;
  readonly requestRender: () => void;
  readonly loadDetail?: (request: ActivityDetailRequest, deliver: (detail: ActivityDetail) => void) => void;
  readonly cancelDetail?: () => void;
  readonly matchesKeybinding?: FullScreenKeymapOptions["matchesKeybinding"];
  readonly keybindingLabel?: (id: FullScreenSelectionKeybindingId, fallback: string) => string;
}
type Entries = readonly Entry[];
interface VisibleCache {
  readonly rows: readonly ActivityRow[];
  readonly entries: Entries;
  readonly focus: string | undefined;
  readonly collapsed: ReadonlySet<string>;
  readonly expandedHistory: ReadonlySet<string>;
  readonly query: string;
}
const idsOf = (entries: Entries) => Arr.map(entries, (entry) => entry.id);
const detailRequest = ({ key, revision, generation }: ActivityRow): ActivityDetailRequest => ({ key, revision, generation });
const sameSet = (left: ReadonlySet<string>, right: ReadonlySet<string>) => left.size === right.size && Arr.every([...left], (value) => right.has(value));
const handsOff = (action: ActivityAction) => action.handoff !== false;
const sameAction = (left: ActivityAction, right: ActivityAction) =>
  left.id === right.id &&
  left.label === right.label &&
  left.confirmation === right.confirmation &&
  left.scope === right.scope &&
  handsOff(left) === handsOff(right);

interface PendingConfirmation {
  readonly request: ActivityActionRequest;
  readonly action: ActivityAction;
  readonly key: string | undefined;
}

/** An action on screen and the source it runs on; a section heading gathers its members'. */
interface ActionOffer {
  readonly row: ActivityRow;
  readonly action: ActivityAction;
}

/** Running work opens following its newest output; anything else opens at its top. */
const opensFollowed = (row: ActivityRow | undefined): boolean => row?.status === "running" && activityCanFollow(row);

export class ActivityComponent {
  readonly shell: ListDetailShell;
  readonly presentation: ActivityPresentation;
  private alternateHelp = false;
  private actionPage = 0;
  private cancellationPending = false;
  private closed = false;
  private preserveDetailPosition = false;
  private anchor: DetailWindowPosition;
  private follow = false;
  private technical = false;
  private selectedIdentity: string | undefined;
  private requested: ActivityDetailRequest | undefined;
  private displayed: { readonly identity: string | undefined; readonly offers: ReadonlyArray<ActionOffer>; readonly actions: ActivityActionKeys } | undefined;
  private filterQuery = "";
  private filterTyping = false;
  private readonly filterInput = new Input();
  /** Branches folded while a filter applies; a new query opens every branch to its matches. */
  private readonly filterFolded = new Set<string>();
  /** The selection when filtering began, restored if a query left nothing selected. */
  private filterOrigin: string | undefined;
  private matches: ReturnType<typeof activityFilterMatcher>;
  private loaded: { readonly request: ActivityDetailRequest; readonly detail: ActivityDetail } | undefined;
  private confirmation: PendingConfirmation | undefined;
  private visibleTree: VisibleCache | undefined;
  private readonly options: ActivityComponentOptions;
  constructor(options: ActivityComponentOptions) {
    this.options = options;
    this.presentation = options.presentation ?? freshActivityPresentation();
    this.shell = this.presentation.shell;
    if (options.initialSection) this.presentation.focus = undefined;
    // The first selection previews at once; later selections preview as they change.
    const initial = this.initialEntry();
    if (initial) this.reveal(initial.id);
    this.syncDetails(this.selected().row);
  }
  private get tree() {
    return fullActivityTree(this.options.snapshot());
  }
  private get collapsed() {
    return this.matches ? this.filterFolded : this.presentation.collapsed;
  }
  private entries() {
    const prefs = this.presentation;
    const rows = this.options.snapshot();
    if (prefs.focus && !fullActivityTree(rows).byId.has(prefs.focus)) prefs.focus = undefined;
    const { matches, collapsed } = this;
    const query = matches ? this.filterQuery : "";
    const cached = this.visibleTree;
    if (
      cached?.rows === rows &&
      cached.focus === prefs.focus &&
      cached.query === query &&
      sameSet(cached.collapsed, collapsed) &&
      sameSet(cached.expandedHistory, prefs.expandedHistory)
    )
      return cached.entries;
    const entries = groupedActivityTree(rows, {
      collapsed,
      expandedHistory: prefs.expandedHistory,
      ...(prefs.focus && { focus: prefs.focus }),
      ...(matches && { matches }),
    });
    this.visibleTree = { rows, entries, focus: prefs.focus, collapsed: new Set(collapsed), expandedHistory: new Set(prefs.expandedHistory), query };
    return entries;
  }
  private reveal(id: string): void {
    this.presentation.focus = undefined;
    const matches = this.matches;
    const row = findOrUndefined(this.options.snapshot(), (candidate) => candidate.key === id);
    // A filter that hides the item gives way to it.
    if (matches && row && !matches(row)) this.resetFilter();
    for (const entry of this.tree.path(id)) {
      this.presentation.collapsed.delete(entry.id);
      this.filterFolded.delete(entry.id);
      this.presentation.expandedHistory.add(entry.id);
    }
    this.selectId(this.entries(), id);
  }
  private selectId(entries: Entries, id: string): void {
    const ids = idsOf(entries);
    this.shell.select(ids.indexOf(id), ids);
  }
  /**
   * Opening selects what needs the user's input first: the first such item in the tree, or, for `/tasks` and `/subagents`, the first in that section. Otherwise
   * `/activity` keeps the last selection and the others select their first matching item.
   */
  private initialEntry() {
    const { members, byId } = this.tree;
    const section = this.options.initialSection;
    const waiting = new Set(Arr.map(needsYou(this.options.snapshot()), (row) => row.key));
    const needsInput = (entry: Entry) => waiting.has(entry.id);
    if (!section) return findOrUndefined(members, needsInput) ?? (this.shell.state.selectedId ? undefined : members[0]);
    const matching = (entry: Entry) => source(entry)?.kind === (section === "tasks" ? "command" : "agent");
    return (
      findOrUndefined(members, (entry) => entry.section === section && needsInput(entry)) ??
      findOrUndefined(members, (entry) => entry.section === section && matching(entry)) ??
      findOrUndefined(members, matching) ??
      byId.get(activitySectionId(section))
    );
  }
  private selected() {
    let entries = this.entries();
    const id = this.shell.state.selectedId;
    if (id && !Arr.some(entries, (entry) => entry.id === id)) {
      for (const ancestor of this.tree.path(id)) if (ancestor.history) this.presentation.expandedHistory.add(ancestor.id);
      entries = this.entries();
    }
    this.shell.reconcile(idsOf(entries));
    const selected = entries[this.shell.state.selected];
    const row = source(selected);
    const identity = row ? JSON.stringify([row.key, row.generation]) : selected?.id;
    if (identity !== this.selectedIdentity) {
      this.selectedIdentity = identity;
      this.follow = opensFollowed(row);
      this.actionPage = 0;
      this.preserveDetailPosition = false;
      this.anchor = this.follow ? undefined : "top";
      this.cancellationPending ||= this.requested !== undefined;
      this.requested = undefined;
      this.shell.resetDetailWindow();
    }
    // A section heading folds in place; only a source's detail can be entered.
    this.shell.ensureSelectionPane(selected?.type === "member");
    return { entries, selected, row };
  }
  private cancelDetails(): void {
    this.requested = undefined;
    this.cancellationPending = false;
    this.options.cancelDetail?.();
  }
  private flushCancellation(): void {
    if (this.cancellationPending) this.cancelDetails();
  }
  private close(request?: ActivityActionRequest): void {
    this.closed = true;
    this.follow = false;
    this.cancelDetails();
    this.options.close(request);
  }
  private dispatch(displayed: ActivityActionRequest, action: ActivityAction): void {
    const row = findOrUndefined(this.options.snapshot(), (candidate) => candidate.key === displayed.key);
    const request =
      row &&
      !row.retained &&
      row.generation === displayed.generation &&
      row.actions !== undefined &&
      Arr.some(row.actions, (offered) => sameAction(offered, action))
        ? { ...displayed, revision: row.revision }
        : displayed;
    const invoke = this.options.invoke;
    if (handsOff(action) || !invoke) this.close(request);
    else invoke(request);
  }
  private loadDetails(row: ActivityRow, preservePosition = false): void {
    if (this.closed || row.retained) return;
    const request = detailRequest(row);
    this.requested = request;
    this.options.loadDetail?.(request, (detail) => {
      const id = this.shell.state.selectedId;
      const current = id === undefined ? undefined : source(this.tree.byId.get(id));
      if (
        this.closed ||
        this.requested !== request ||
        current?.retained ||
        current?.key !== request.key ||
        current.revision !== request.revision ||
        current.generation !== request.generation
      )
        return;
      this.loaded = { request, detail };
      this.preserveDetailPosition = preservePosition;
      if (preservePosition && this.anchor === "top") this.anchor = undefined;
      this.options.requestRender();
    });
  }
  /**
   * Keeps the shown detail current: a newly selected source loads at once, and a loaded one reloads on change while it is only previewed or explicitly
   * followed. Inspected details otherwise stay put so they can be read; `r` refreshes them. Work that reaches a final state won't change again, so an
   * inspection the reader hasn't scrolled picks up its final result.
   */
  private syncDetails(row: ActivityRow | undefined): void {
    if (this.closed || this.confirmation || !row || row.retained) return;
    const current = this.requested ?? this.loaded?.request;
    const sameItem = current?.key === row.key && current.generation === row.generation;
    if (!sameItem) return this.loadDetails(row);
    if (current.revision === row.revision) return;
    if (this.follow || this.shell.state.pane === "list") this.loadDetails(row);
    else if (isFinished(row) && this.shell.detailAtTop) this.loadDetails(row, true);
  }
  update(): void {
    if (this.closed) return;
    const { row } = this.selected();
    this.flushCancellation();
    this.syncDetails(row);
  }
  private resolve(data: string, mode: FullScreenKeymapOptions["mode"]) {
    return this.shell.keymap.resolve(data, { mode, matchesKeybinding: this.options.matchesKeybinding, reservedKeys: activityShortcuts });
  }
  handleInput(data: string): void {
    if (this.closed) return;
    if (this.confirmation) return this.handleConfirmationInput(data, this.confirmation);
    const { entries, selected, row } = this.selected();
    this.flushCancellation();
    const inList = this.shell.state.pane === "list";
    if (this.filterTyping) {
      // While filtering, letters type and only list motions, Enter and Esc act.
      const result = this.resolve(data, "search");
      if (Predicate.isTagged(result, "Action")) {
        if (result.action === "cancel") this.resetFilter();
        else if (result.action === "confirm") {
          this.filterTyping = false;
          if (!this.matches) this.resetFilter();
        } else if (isListMotion(result.action)) this.handleNavigation(result.action, entries, selected);
      } else {
        this.filterInput.handleInput(data);
        const query = this.filterInput.getValue();
        if (query !== this.filterQuery) this.applyFilter(query);
      }
    } else if (!(inList && selected && this.handleTreeInput(data, entries, selected))) {
      const result = this.resolve(data, "navigation");
      if (!result) return;
      if (Predicate.isTagged(result, "Shortcut")) this.handleShortcut(result.key, selected, row);
      else this.handleAction(result.action, entries, selected);
      if (this.closed) return;
    }
    this.update();
    this.options.requestRender();
  }
  private handleAction(action: FullScreenAction, entries: Entries, selected: Entry | undefined): void {
    const inList = this.shell.state.pane === "list";
    if (action === "confirm" && selected?.type === "section") {
      if (selected.children) this.setExpanded(selected.id, !selected.expanded);
    } else if (action === "confirm" && selected) this.shell.enterPane();
    else if (action === "search" && inList && this.tree.members.length) {
      if (!this.matches) this.filterOrigin = this.shell.state.selectedId;
      this.filterTyping = true;
      this.filterInput.setValue(this.filterQuery);
      this.shell.keymap.resetChord();
    } else if (action === "cancel" && inList && this.matches) this.resetFilter();
    else this.handleNavigation(action, entries, selected);
  }
  /** A new query opens every branch to its matches and keeps the selection when it still shows. */
  private applyFilter(query: string): void {
    this.filterQuery = query;
    const matches = activityFilterMatcher(query);
    this.matches = matches;
    this.filterFolded.clear();
    const entries = this.entries();
    if (Arr.some(entries, (entry) => entry.id === this.shell.state.selectedId)) return;
    const first = findOrUndefined(entries, (entry) => entry.type === "member" && (matches === undefined || matches(entry.row))) ?? entries[0];
    if (first) this.selectId(entries, first.id);
  }
  /** Clears the filter, keeping the selected item in view. */
  private resetFilter(): void {
    const filtered = this.matches !== undefined;
    this.matches = undefined;
    this.filterTyping = false;
    this.filterQuery = "";
    this.filterInput.setValue("");
    this.filterFolded.clear();
    const id = this.shell.state.selectedId ?? this.filterOrigin;
    this.filterOrigin = undefined;
    if (filtered && id && !Arr.some(this.entries(), (entry) => entry.id === this.shell.state.selectedId) && this.tree.byId.has(id)) this.reveal(id);
  }
  private handleConfirmationInput(data: string, confirmation: PendingConfirmation): void {
    const result = this.resolve(data, "confirmation");
    const action = Predicate.isTagged(result, "Action") ? result.action : undefined;
    if (action === "confirm" || (Predicate.isTagged(result, "Shortcut") && confirmation.key === result.key)) {
      this.confirmation = undefined;
      this.dispatch(confirmation.request, confirmation.action);
    } else if (action === "cancel" || action === "quit") this.confirmation = undefined;
    this.options.requestRender();
  }
  private handleTreeInput(data: string, entries: Entries, selected: Entry): boolean {
    const back = matchesKey(data, "h") || matchesKey(data, Key.left);
    const forward = matchesKey(data, "l") || matchesKey(data, Key.right);
    // A section heading unfolds, but has no detail to enter.
    if (forward && selected.type === "section" && (selected.expanded || !selected.children)) return true;
    if ((back && selected.expanded) || (forward && selected.children && !selected.expanded)) {
      // Folding changes the tree, not the selection, so the preview keeps its place.
      this.setExpanded(selected.id, !back);
      return true;
    }
    if (!back || !selected.parentId || !Arr.some(entries, (entry) => entry.id === selected.parentId)) return false;
    this.selectId(entries, selected.parentId);
    return true;
  }
  private setExpanded(id: string, expanded: boolean): void {
    // Folding under a filter lasts only as long as its query.
    if (expanded) this.collapsed.delete(id);
    else this.collapsed.add(id);
    if (this.matches) return;
    if (expanded) this.presentation.expandedHistory.add(id);
    else this.presentation.expandedHistory.delete(id);
  }
  private handleShortcut(key: string, selected: Entry | undefined, row: ActivityRow | undefined): void {
    if (key === "w") this.revealNextWaiting(row);
    else if (key === "a") this.actionPage = (this.actionPage + 1) % activityActionKeys(Arr.map(this.offers(selected), (offer) => offer.action)).pages;
    else if (key === "z") this.presentation.focus = this.presentation.focus ? undefined : selected?.id;
    else if (row && key === "r") this.loadDetails(row, !this.follow);
    else if (row && key === "t") this.technical = !this.technical;
    else if (selected && !row?.retained) {
      if (row && key === "f") this.toggleFollow(row);
      else this.invokeShortcutAction(key);
    }
  }
  private revealNextWaiting(row: ActivityRow | undefined): void {
    const waiting = needsYou(this.options.snapshot());
    const selected = Arr.map(waiting, (item) => item.key).indexOf(row?.key ?? "");
    const urgent = waiting[(selected + 1) % waiting.length];
    if (urgent) this.reveal(urgent.key);
  }
  /** Only work that can still produce output is followed; following stops from any row. */
  private toggleFollow(row: ActivityRow): void {
    if (!this.follow && !activityCanFollow(row)) return;
    this.follow = !this.follow;
    if (this.follow) this.loadDetails(row);
    else {
      this.cancelDetails();
      this.anchor = false;
    }
  }
  /** The actions on screen: a row's own, or, on a section heading, the section actions its members offer, once per provider and action. */
  private offers(selected: Entry | undefined): ReadonlyArray<ActionOffer> {
    if (!selected) return [];
    if (selected.type === "member") {
      const row = selected.row;
      return row.retained ? [] : Arr.map(row.actions ?? [], (action) => ({ row, action }));
    }
    const seen = new Set<string>();
    const offers: ActionOffer[] = [];
    for (const entry of this.tree.members) {
      if (entry.section !== selected.section || entry.row.retained) continue;
      for (const action of entry.row.actions ?? []) {
        const id = JSON.stringify([entry.row.providerId, action.id]);
        if (!isSectionAction(action) || seen.has(id)) continue;
        seen.add(id);
        offers.push({ row: entry.row, action });
      }
    }
    return offers;
  }
  /** The selected member's direct children, in tree order. */
  private childrenOf(selected: Entry | undefined): readonly ActivityRow[] {
    return selected?.type === "member" ? Arr.flatMap(this.tree.members, (entry) => (entry.parentId === selected.id ? [entry.row] : [])) : [];
  }
  private filterView(): ActivityFilterView | undefined {
    const matches = this.matches;
    if (!this.filterTyping && !matches) return undefined;
    const theme = this.options.theme;
    return {
      query: matches ? Str.trim(this.filterQuery) : "",
      typing: this.filterTyping,
      matches: matches ? Arr.countBy(this.tree.members, (entry) => matches(entry.row)) : this.tree.members.length,
      input: (width) => theme.fg("accent", this.filterInput.render(Math.max(1, width))[0] ?? ""),
    };
  }
  private invokeShortcutAction(key: string): void {
    const shown = this.displayed;
    if (!shown || shown.identity !== this.selectedIdentity) return;
    const action = findOrUndefined(shown.actions.shown, (entry) => entry.key === key)?.action;
    const offer = findOrUndefined(shown.offers, (candidate) => candidate.action === action);
    if (!action || !offer) return;
    const request = { ...detailRequest(offer.row), actionId: action.id };
    if (handsOff(action) || !this.options.invoke) this.cancelDetails();
    if (action.confirmation !== undefined) this.confirmation = { request, action, key };
    else this.dispatch(request, action);
  }
  private handleNavigation(action: FullScreenAction, entries: Entries, selected: Entry | undefined): void {
    if (action === "help") this.alternateHelp = !this.alternateHelp;
    const motion = listDetailMotionFromAction(action);
    if (!motion) return;
    const changed = this.shell.applyMotion(motion, { rowCount: entries.length, hasSelection: selected !== undefined });
    if (Predicate.isTagged(changed, "Close")) return this.close();
    if (!Predicate.isTagged(changed, "Update")) return;
    if (changed.movedSelection) this.shell.select(changed.state.selected, idsOf(entries));
    if (!changed.scrolledDetail) return;
    this.anchor = false;
    if (this.shell.state.detailScroll > 0 && this.follow) {
      this.follow = false;
      this.cancelDetails();
    }
  }
  /** A failure shown in the preview or details has been seen, so the widget can let it go. */
  private markInspected(row: ActivityRow): void {
    if (row.status !== "failed") return;
    const inspected = this.presentation.inspected;
    const key = activityInspectionKey(row);
    if (inspected.has(key)) return;
    // Keep only failures that are still published, so the set stays bounded.
    const live = new Set(Arr.map(this.options.snapshot(), activityInspectionKey));
    for (const seen of inspected) if (!live.has(seen)) inspected.delete(seen);
    inspected.add(key);
  }
  invalidate(): void {}
  private frame() {
    const { entries, selected, row } = this.selected();
    const detailPosition = this.follow ? true : (this.anchor ?? (this.preserveDetailPosition ? false : undefined));
    const loaded = row && this.loaded?.request.key === row.key && this.loaded.request.generation === row.generation ? this.loaded : undefined;

    const offers = this.offers(selected);
    const actions = activityActionKeys(
      Arr.map(offers, (offer) => offer.action),
      this.actionPage,
    );
    this.actionPage = actions.page;
    this.displayed = offers.length ? { identity: this.selectedIdentity, offers, actions } : undefined;
    const { shell, alternateHelp, technical, follow, confirmation } = this;
    const loading = Boolean(this.options.loadDetail && row && this.requested?.key === row.key);
    return {
      shell,
      entries,
      selected,
      row,
      itemCount: this.tree.members.length,
      alternateHelp,
      loaded,
      loading,
      confirmation: confirmation && { text: confirmation.action.confirmation ?? "", label: confirmation.action.label, key: confirmation.key },
      follow,
      technical,
      detailPosition,
      actions,
      children: this.childrenOf(selected),
      filter: this.filterView(),
    };
  }
  render(width: number): string[] {
    if (width <= 0) return [];
    const state = this.frame();
    const { row, detailPosition, loaded } = state;
    const lines = renderGroupedActivity(this.options, state, width);
    // A single pane showing the list hides the preview; otherwise the selected item's detail is
    // on screen.
    if (row && (this.shell.state.arrangement !== "single" || this.shell.state.details)) this.markInspected(row);
    if (this.options.height() > 3) this.preserveDetailPosition = false;
    if (detailPosition === "top" && loaded) this.anchor = false;
    return lines;
  }
}
export type GroupedActivityState = ReturnType<ActivityComponent["frame"]>;
