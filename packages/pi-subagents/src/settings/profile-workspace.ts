import * as Predicate from "effect/Predicate";
import { paneSize, type DashboardPaneHost } from "./ui/two-pane-frame.ts";
import type { Component } from "@earendil-works/pi-tui";
import { pageSteps, type FullScreenAction } from "pi-cosmic-ui/manager/keymap";
import { listDetailMotionFromAction } from "pi-cosmic-ui/manager/list-detail";
import { isMovementMotion, movementOffset } from "pi-cosmic-ui/manager/list-navigation";
import { PROFILE_IDS, type ProfileCandidate, type ProfileId } from "../profiles/model.ts";
import { type ProfileRouteDraft, type ProfileSettingsInspection, type ProfileWorkspaceTarget } from "./profile-route-editor.ts";
import type { CandidateModelPickerData } from "./profile-model-catalog.ts";
import { sessionChangedProfiles } from "../profiles/session-overrides.ts";
import { type ProfileEditorModels, type ProfileWorkspacePane, type ProfileWorkspaceField } from "./ui/profile-workspace-model.ts";
import { profileWorkspaceConfirmation } from "./ui/profile-workspace-actions.ts";
import { renderProfileWorkspace, type ProfileWorkspaceConfirmation } from "./ui/profile-workspace-render.ts";
import type { DashboardPrompt } from "./ui/profile-dashboard-render.ts";
import { PROFILE_WORKSPACE_SHORTCUTS, isWorkspaceNavigationKey } from "./ui/profile-workspace-keys.ts";
import { ProfileWorkspacePickers } from "./profile-workspace-pickers.ts";
import type { ProfileWorkspaceSelectionMemory } from "./profile-workspace-state.ts";
import type { ProfileEditVisit, ProfileEditRestore, ProfileEditCommitReceipt } from "./profile-edit-visit.ts";

export type ProfileWorkspaceSaveResult =
  | { readonly inspection: ProfileSettingsInspection; readonly conflictMessage?: string | undefined; readonly receipt?: ProfileEditCommitReceipt | undefined }
  | { readonly refreshError: string };

export interface ProfileWorkspaceOptions extends DashboardPaneHost, ProfileEditorModels {
  readonly inspection: ProfileSettingsInspection;
  readonly target: ProfileWorkspaceTarget;
  readonly initialProfile?: ProfileId | undefined;
  readonly initialField?: ProfileWorkspaceField | undefined;
  readonly initialCandidateIndex?: number | undefined;
  readonly initialFocus?: ProfileWorkspacePane | undefined;
  readonly initialAdvancedExpanded?: boolean | undefined;
  readonly initialSelections?: ReadonlyMap<ProfileId, ProfileWorkspaceSelectionMemory> | undefined;
  readonly close: () => void;
  readonly saveSession?: (() => void) | undefined;
  readonly saveDraft: (
    target: ProfileWorkspaceTarget,
    profile: ProfileId,
    draft: ProfileRouteDraft,
    restore?: ProfileEditRestore,
  ) => Promise<ProfileWorkspaceSaveResult>;
  readonly loadModelPicker: (candidate: ProfileCandidate) => CandidateModelPickerData;
  readonly editVisit?: ProfileEditVisit | undefined;
  readonly onInspection?: ((inspection: ProfileSettingsInspection) => void) | undefined;
}

export class ProfileWorkspaceComponent extends ProfileWorkspacePickers implements Component {
  /** Lets a finished message go, as when its tab is left; a pending write or a block stays. */
  dismissStatus(): void {
    if (!this.busy && !this.refreshBlocked) this.message = undefined;
  }

  protected arm(action: "remove" | "reset"): void {
    if (this.busy) return;
    this.pendingAction = action;
    this.renderSoon();
  }

  /** Whether `u` can undo the selected profile's changes from this visit. */
  protected canUndo(): boolean {
    return this.editVisit.isEdited(this.options.target, this.profile(), this.inspection);
  }

  protected undo(): void {
    if (this.canUndo()) this.arm("reset");
    else this.notice("info", `No changes to ${this.profile()} to undo.`);
  }

  protected openSelectedField(): void {
    const row = this.rows()[this.fieldIndex];
    if (!row || this.busy) return;
    if (row.fixed) return this.notice("info", row.fixedReason ?? "Nothing to change");
    if (row.field === "advanced") {
      this.advancedExpanded = !this.advancedExpanded;
      this.selectField("advanced");
      return this.renderSoon();
    }
    const candidate = row.scope === "candidate" ? this.draft().candidates[this.candidateIndex] : undefined;
    if (!candidate) this.performDraftAction("add");
    else if (row.field === "model") this.openModelPicker(candidate);
    else this.showFieldPicker(candidate, row.field, row.label);
  }

  protected handleShortcutKey(key: string): boolean {
    if (key === "s") {
      if (this.target.kind === "session") this.options.saveSession?.();
      return true;
    }
    if (key === "m" || key === "e") {
      this.selectField(key === "m" ? "model" : "effort");
      this.focusPane("fields");
      this.openSelectedField();
    } else if (key === "a") this.openActions();
    else if (key === "u") this.undo();
    else if (key === "+") this.performDraftAction("add");
    else if (key === "[" || key === "]") this.selectCandidate(this.candidateIndex + (key === "[" ? -1 : 1));
    else if (key === "/" && this.pane === "profiles") this.openProfileSearch();
    return false;
  }

  protected handleModalInput(data: string): void {
    if (isWorkspaceNavigationKey(data) || !this.pendingAction) return;
    const action = this.keymap.action(data, "confirmation", this.options.matchesKeybinding);
    if (action === "cancel") {
      this.pendingAction = undefined;
      this.message = undefined;
      this.renderSoon();
    } else if (action === "confirm") this.performDraftAction(this.pendingAction);
  }

  protected handlePaneInput(data: string): void {
    if (this.pendingAction || this.busy) return this.handleModalInput(data);
    const resolution = this.navigation(data, PROFILE_WORKSPACE_SHORTCUTS);
    if (!resolution) return;
    if (Predicate.isTagged(resolution, "Shortcut")) {
      if (!this.handleShortcutKey(resolution.key)) this.renderSoon();
      return;
    }
    const { action } = resolution;
    if (action === "confirm") {
      this.message = undefined;
      if (this.pane === "profiles") this.focusPane("fields");
      else this.openSelectedField();
      this.keymap.resetChord();
    } else if (action === "cancel" || action === "quit") {
      this.message = undefined;
      this.pendingAction = undefined;
      this.keymap.resetChord();
      if (this.pane === "fields") this.focusPane("profiles");
      else this.options.close();
    } else if (action === "help") this.hintsExpanded = !this.hintsExpanded;
    else if (!this.handleNavigationAction(action)) return;
    this.renderSoon();
  }

  /** The fields pane moves its own cursor; the shell moves the profile selection and focus. */
  protected handleNavigationAction(action: FullScreenAction): boolean {
    if (this.pane === "fields" && isMovementMotion(action)) {
      this.moveRow(this.fieldIndex + movementOffset(action, pageSteps(this.options.getHeight() - 8)));
      this.message = undefined;
      return true;
    }
    if (this.pane === "fields" && (action === "first" || action === "last")) {
      this.moveRow(action === "last" ? this.rows().length - 1 : 0);
      return true;
    }
    const motion = listDetailMotionFromAction(action);
    if (!motion) return action === "pending-first";
    const result = this.shell.applyMotion(motion, { rowCount: PROFILE_IDS.length, hasSelection: true });
    if (!Predicate.isTagged(result, "Update")) return false;
    if (result.movedSelection) {
      this.selectProfileRow(result.state.selected);
      this.message = undefined;
    }
    return true;
  }

  private confirmation(): ProfileWorkspaceConfirmation | undefined {
    const profile = this.profile();
    if (this.pendingAction === "reset")
      return {
        title: `Undo changes to ${profile}?`,
        detail: "Restores it to how it was when you opened the dashboard. Other profiles and active runs are not changed.",
        verb: "Undo",
      };
    return this.pendingAction
      ? profileWorkspaceConfirmation({ profile, candidateIndex: this.candidateIndex, candidateCount: this.draft().candidates.length, scope: this.scope })
      : undefined;
  }

  /** Draws the editor; a host's `prompt`, such as a confirmation, takes a band above the border. */
  renderWithPrompt(width: number, prompt?: DashboardPrompt): string[] {
    if (this.disposed) return [];
    if (this.modelPicker) return this.modelPicker.render(width);
    this.reconcile();
    return renderProfileWorkspace(
      {
        inspection: this.inspection,
        target: this.options.target,
        ...this.paneState(prompt),
        candidateIndex: this.candidateIndex,
        fieldIndex: this.fieldIndex,
        draft: this.draft(),
        expandedCandidates: this.selection().expanded,
        changedProfiles: new Set(this.target.kind === "session" ? sessionChangedProfiles(this.inspection.session) : []),
        canUndo: !this.busy && this.canUndo(),
        busy: this.busy,
        choices: this.selectPage,
        confirmation: this.confirmation(),
      },
      paneSize(this.options, width),
    );
  }
}
