import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import { ListDetailShell } from "pi-cosmic-ui/manager/list-detail-shell";
import type { SearchableSelectPage } from "pi-cosmic-ui/manager/searchable-select";
import { PROFILE_IDS, sameProfileCandidate, type ProfileCandidate, type ProfileId } from "../profiles/model.ts";
import * as RouteEditor from "./profile-route-editor.ts";
import type { ProfileWorkspaceOptions } from "./profile-workspace.ts";
import type { ModelPickerPage } from "pi-cosmic-ui/manager/model-picker";
import type { ProfileModelOption } from "./ui/model-picker.ts";
import { profileWorkspaceRows, type ProfileWorkspaceField, type ProfileWorkspacePane } from "./ui/profile-workspace-model.ts";
import { ProfileEditVisit } from "./profile-edit-visit.ts";
import { withoutNavigationKeys } from "./ui/profile-workspace-keys.ts";

const selectionFrom = (saved?: ProfileWorkspaceSelectionMemory) => ({
  control: saved?.control,
  candidateIndex: saved?.candidateIndex ?? 0,
  fields: new Map(saved?.fields),
  expanded: new Set(saved?.expanded),
});
type Selection = ReturnType<typeof selectionFrom>;
/** A profile's remembered cursor, which a new editor copies. */
export interface ProfileWorkspaceSelectionMemory {
  readonly control: ProfileWorkspaceField | undefined;
  readonly candidateIndex: number;
  readonly fields: ReadonlyMap<number, ProfileWorkspaceField>;
  readonly expanded: ReadonlySet<number>;
}
/** An embedded select page as the editor drives it, whatever its choices carry. */
export type ProfileWorkspaceSelectPage = Pick<SearchableSelectPage<unknown>, "focused" | "handleInput" | "invalidate" | "renderBody" | "keyHints">;
type WorkspaceMessage = { readonly kind: "info" | "success" | "warning" | "error"; readonly text: string };

const clampIndex = (index: number, rows: readonly unknown[]) => Math.max(0, Math.min(rows.length - 1, index));

export abstract class ProfileWorkspaceState {
  protected inspection: RouteEditor.ProfileSettingsInspection;
  protected readonly scope: RouteEditor.ProfileSettingsScope;
  /**
   * Pane focus, the profile selection, the arrangement, and list paging. The fields pane keeps its own cursor (`fieldIndex`), so movement there never reaches
   * the shell's detail scrolling.
   */
  protected readonly shell = new ListDetailShell();
  protected candidateIndex = 0;
  protected fieldIndex = 0;
  protected addingCandidate = false;
  protected readonly selections = new Map<ProfileId, Selection>();
  protected optimisticDraft: RouteEditor.ProfileRouteDraft | undefined;
  protected optimisticProfile: ProfileId | undefined;
  protected busy = false;
  protected refreshBlocked = false;
  protected message: WorkspaceMessage | undefined;
  protected pendingAction: "remove" | "reset" | undefined;
  protected hintsExpanded = false;
  protected modelPicker: ModelPickerPage<ProfileModelOption> | undefined;
  protected selectPage: ProfileWorkspaceSelectPage | undefined;
  protected focusState = false;
  protected disposed = false;
  protected readonly options: ProfileWorkspaceOptions;
  protected readonly editVisit: ProfileEditVisit;

  constructor(options: ProfileWorkspaceOptions) {
    this.options = { ...options, matchesKeybinding: withoutNavigationKeys(options.matchesKeybinding) };
    this.inspection = options.inspection;
    this.editVisit = options.editVisit ?? new ProfileEditVisit(options.inspection);
    this.scope = RouteEditor.profileWorkspaceScope(options.target);
    for (const [profile, saved] of options.initialSelections ?? []) {
      this.selections.set(profile, selectionFrom(saved));
    }
    this.shell.select(Math.max(0, PROFILE_IDS.indexOf(options.initialProfile ?? PROFILE_IDS[0])), PROFILE_IDS);
    this.candidateIndex = options.initialCandidateIndex ?? 0;
    if (options.initialFocus === "fields") this.focusPane("fields");
    this.advancedExpanded = options.initialAdvancedExpanded ?? false;
    this.reconcile();
    this.selectField(options.initialField ?? "model");
  }

  protected get keymap() {
    return this.shell.keymap;
  }
  protected get pane(): ProfileWorkspacePane {
    return this.shell.state.pane === "detail" ? "fields" : "profiles";
  }
  /** Moves focus to a pane; a single-pane arrangement shows the pane it focuses. */
  protected focusPane(pane: ProfileWorkspacePane): void {
    if (pane === this.pane) return;
    this.shell.applyMotion(pane === "fields" ? "forward" : "back", { rowCount: PROFILE_IDS.length, hasSelection: true });
  }
  get focused(): boolean {
    return this.focusState;
  }
  set focused(value: boolean) {
    if (this.disposed) return;
    this.focusState = value;
    if (this.modelPicker) this.modelPicker.focused = value;
    if (this.selectPage) this.selectPage.focused = value;
  }
  get target(): RouteEditor.ProfileWorkspaceTarget {
    return this.options.target;
  }
  get isBusy(): boolean {
    return this.busy;
  }
  get hasOverlay(): boolean {
    return Boolean(this.modelPicker ?? this.selectPage ?? this.pendingAction);
  }
  getPosition() {
    this.rememberSelection();
    const initialSelections: ReadonlyMap<ProfileId, ProfileWorkspaceSelectionMemory> = this.selections;
    return {
      initialSelections,
      initialProfile: this.profile(),
      initialCandidateIndex: this.candidateIndex,
      initialField: this.rows()[this.fieldIndex]?.field ?? "model",
      initialFocus: this.pane,
      initialAdvancedExpanded: this.advancedExpanded,
    };
  }
  updateInspection(inspection: RouteEditor.ProfileSettingsInspection): void {
    if (this.disposed || this.inspection === inspection) return;
    const field = this.rows()[this.fieldIndex]?.field ?? "model";
    const previous = this.draft();
    const selected = previous.candidates[this.candidateIndex];
    const next = RouteEditor.loadProfileRouteDraft(inspection, this.options.target, this.profile());
    this.remapSelection(previous, next);
    if (selected) {
      const moved = Arr.findFirstIndex(next.candidates, (candidate) => sameProfileCandidate(candidate, selected));
      if (Option.isSome(moved)) this.candidateIndex = moved.value;
    }
    this.editVisit.reconcile(inspection);
    this.inspection = inspection;
    this.modelPicker = undefined;
    this.selectPage = undefined;
    this.addingCandidate = false;
    this.pendingAction = undefined;
    this.reconcile();
    this.selectField(field);
  }
  protected profile(): ProfileId {
    return PROFILE_IDS[this.shell.state.selected] ?? PROFILE_IDS[0];
  }
  protected draft(): RouteEditor.ProfileRouteDraft {
    if (this.optimisticDraft && this.optimisticProfile === this.profile()) return this.optimisticDraft;
    return RouteEditor.loadProfileRouteDraft(this.inspection, this.options.target, this.profile());
  }
  protected selection(): Selection {
    let selection = this.selections.get(this.profile());
    if (!selection) {
      selection = selectionFrom();
      this.selections.set(this.profile(), selection);
    }
    return selection;
  }
  protected get advancedExpanded(): boolean {
    return this.selection().expanded.has(this.candidateIndex);
  }
  protected set advancedExpanded(value: boolean) {
    if (value) this.selection().expanded.add(this.candidateIndex);
    else this.selection().expanded.delete(this.candidateIndex);
  }
  protected rows() {
    return profileWorkspaceRows(this.draft(), this.profile(), this.options, this.selection().expanded);
  }
  protected reconcile(): void {
    this.candidateIndex = clampIndex(this.candidateIndex, this.draft().candidates);
    this.fieldIndex = clampIndex(this.fieldIndex, this.rows());
  }
  protected renderSoon(): void {
    if (this.disposed) return;
    this.reconcile();
    this.options.requestRender();
  }
  protected setMessage(kind: WorkspaceMessage["kind"], text: string): void {
    this.message = { kind, text };
  }
  protected notice(kind: WorkspaceMessage["kind"], text: string): void {
    this.setMessage(kind, text);
    this.renderSoon();
  }
  protected rememberSelection(): void {
    const row = this.rows()[this.fieldIndex];
    const selection = this.selection();
    selection.candidateIndex = this.candidateIndex;
    if (row?.scope === "candidate") {
      selection.fields.set(row.candidateIndex, row.field);
      selection.control = undefined;
    } else if (row) selection.control = row.field;
  }
  protected selectField(field: ProfileWorkspaceField): void {
    if (["context", "openaiFastMode"].includes(field)) this.advancedExpanded = true;
    const rows = this.rows();
    const atCandidate = (row: (typeof rows)[number]) => row.candidateIndex === this.candidateIndex;
    const found = Arr.findFirstIndex(rows, (row) => row.field === field && (row.scope === "profile" || atCandidate(row)));
    this.fieldIndex = Option.getOrElse(found, () => Option.getOrElse(Arr.findFirstIndex(rows, atCandidate), () => 0));
  }
  protected selectCandidate(index: number): void {
    this.rememberSelection();
    this.candidateIndex = clampIndex(index, this.draft().candidates);
    this.selectField(this.selection().fields.get(this.candidateIndex) ?? "model");
  }
  protected selectProfileRow(index: number): void {
    this.rememberSelection();
    this.shell.select(index, PROFILE_IDS);
    this.resetSelectionForProfile();
  }
  protected moveRow(index: number): void {
    this.rememberSelection();
    this.fieldIndex = clampIndex(index, this.rows());
    const row = this.rows()[this.fieldIndex];
    if (row?.scope === "candidate") this.candidateIndex = row.candidateIndex;
    this.rememberSelection();
  }
  protected resetSelectionForProfile(): void {
    this.candidateIndex = this.selection().candidateIndex;
    this.reconcile();
    this.selectField(this.selection().control ?? this.selection().fields.get(this.candidateIndex) ?? "model");
    this.pendingAction = undefined;
    this.message = undefined;
  }
  protected remapSelection(before: RouteEditor.ProfileRouteDraft, after: RouteEditor.ProfileRouteDraft): void {
    this.rememberSelection();
    const old = this.selection();
    const fields = new Map<number, ProfileWorkspaceField>();
    const expanded = new Set<number>();
    const used = new Set<number>();
    Arr.forEach(after.candidates, (candidate, index) => {
      let previous = Option.getOrElse(
        Arr.findFirstIndex(before.candidates, (entry, i) => !used.has(i) && sameProfileCandidate(entry, candidate)),
        () => -1,
      );
      if (previous < 0 && before.candidates.length === after.candidates.length && !used.has(index)) previous = index;
      if (previous < 0) return;
      used.add(previous);
      const field = old.fields.get(previous);
      if (field) fields.set(index, field);
      if (old.expanded.has(previous)) expanded.add(index);
    });
    old.fields = fields;
    old.expanded = expanded;
  }
  protected abstract openModelPicker(candidate: ProfileCandidate): void;
  protected abstract arm(action: "remove" | "reset"): void;
}
