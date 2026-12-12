import * as Arr from "effect/Array";
import { builtinProfileCandidate } from "../profiles/definitions.ts";
import { sameProfileCandidate, MAX_PROFILE_CANDIDATES } from "../profiles/model.ts";
import {
  CANDIDATE_LIMIT_REACHED,
  CANDIDATE_LIMIT_ERROR,
  declaredRouteForDraft,
  draftFromCandidates,
  type CandidateUpdate,
  type ProfileRouteDraft,
} from "./profile-route-editor.ts";
import type { ProfileEditRestore } from "./profile-edit-visit.ts";
import { type CandidateMenuAction } from "./ui/profile-workspace-actions.ts";
import { ProfileWorkspaceState } from "./profile-workspace-state.ts";
import { qualifiedProfileSetLabel } from "./ui/profile-set-picker-model.ts";

export abstract class ProfileWorkspaceSave extends ProfileWorkspaceState {
  protected performDraftAction(action: CandidateMenuAction | "add" | "reset"): void {
    if (action === "add") {
      if (this.refreshBlocked || this.draft().candidates.length >= MAX_PROFILE_CANDIDATES) {
        this.notice("warning", this.refreshBlocked ? "Close and reopen the editor before making changes." : CANDIDATE_LIMIT_REACHED);
        return;
      }
      this.addingCandidate = true;
      this.openModelPicker(this.draft().candidates[this.candidateIndex] ?? builtinProfileCandidate(this.profile()));
      return;
    }
    if (action === "reset") {
      const plan = this.editVisit.undoDraft(this.options.target, this.profile(), this.inspection);
      this.pendingAction = undefined;
      if ("error" in plan) {
        this.notice("warning", plan.error);
      } else this.persist(plan.draft, 0, undefined, plan.restore);
      return;
    }
    const { candidateIndex: index } = this;
    const candidates = [...this.draft().candidates];
    const current = candidates[index];
    if (!current) {
      this.pendingAction = undefined;
      return this.notice("info", "Nothing to change");
    }
    const next = index + (action === "move-down" || action === "clone" ? 1 : -1);
    if (action === "remove") candidates.splice(index, 1);
    else if (action === "clone") {
      if (candidates.length >= MAX_PROFILE_CANDIDATES) return this.notice("warning", CANDIDATE_LIMIT_ERROR);
      candidates.splice(next, 0, current);
    } else {
      const other = candidates[next];
      if (!other) return this.notice("info", "Nothing to change");
      candidates[index] = other;
      candidates[next] = current;
    }
    this.persist(draftFromCandidates(candidates), Math.max(0, next));
  }

  protected persist(next: ProfileRouteDraft, preferredCandidateIndex = this.candidateIndex, successNotice?: string, restore?: ProfileEditRestore): void {
    if (this.busy) return;
    if (this.refreshBlocked) {
      this.notice("error", "Refresh failed. Close and reopen before editing.");
      return;
    }
    const declaration = declaredRouteForDraft(next);
    if (!declaration.valid) {
      this.notice("error", declaration.error);
      return;
    }
    const profile = this.profile();
    const { target, inspection: before } = this;
    const savedTo = target.kind === "profile-set" ? ` to ${qualifiedProfileSetLabel(target.set)}` : "";
    const field = this.rows()[this.fieldIndex]?.field ?? "model";
    this.remapSelection(this.draft(), next);
    this.optimisticDraft = next;
    this.optimisticProfile = profile;
    this.candidateIndex = preferredCandidateIndex;
    this.selectField(field);
    this.busy = true;
    this.pendingAction = undefined;
    this.notice("info", `${savedTo ? "Saving" : "Updating"} ${profile}${savedTo}…`);
    void Promise.resolve()
      .then(() => (restore ? this.options.saveDraft(target, profile, next, restore) : this.options.saveDraft(target, profile, next)))
      .then((result) => {
        if (this.disposed) return undefined;
        this.busy = false;
        this.candidateIndex = preferredCandidateIndex;
        if ("refreshError" in result) {
          this.refreshBlocked = true;
          this.setMessage("error", result.refreshError);
        } else {
          const { inspection, conflictMessage, receipt } = result;
          if (conflictMessage) this.editVisit.reconcile(inspection);
          else this.editVisit.recordSave(target, profile, before, inspection, next, receipt);
          this.inspection = inspection;
          this.options.onInspection?.(inspection);
          this.optimisticDraft = undefined;
          this.optimisticProfile = undefined;
          // A session edit applies to later launches; only a saved set's edit is saved.
          const done = `${savedTo ? "Saved" : "Updated"} ${profile}${savedTo}`;
          this.setMessage(
            conflictMessage ? "warning" : successNotice ? "info" : "success",
            conflictMessage ?? (successNotice ? `${done} · ${successNotice}` : done),
          );
        }
        this.selectField(field);
        this.renderSoon();
        return undefined;
      })
      .catch((cause: unknown) => {
        if (this.disposed) return;
        this.optimisticDraft = undefined;
        this.optimisticProfile = undefined;
        this.busy = false;
        this.refreshBlocked = true;
        const detail = cause instanceof Error ? cause.message : "Could not save profile settings.";
        this.notice("error", `${detail} Close and reopen the editor before another edit.`);
      });
  }

  protected applyCandidateUpdate(update: CandidateUpdate | undefined): void {
    if (!update) return;
    if (update.error || !update.candidate) {
      this.addingCandidate = false;
      this.notice("warning", update.error ?? "That change could not be applied.");
      return;
    }
    const candidates = [...this.draft().candidates];
    let index = this.candidateIndex;
    if (this.addingCandidate) {
      this.addingCandidate = false;
      if (candidates.length >= MAX_PROFILE_CANDIDATES) return;
      index = candidates.length;
      this.focusPane("fields");
      this.fieldIndex = 0;
    } else {
      const current = candidates[index];
      if (current && sameProfileCandidate(current, update.candidate)) return this.notice("info", "Nothing to change");
    }
    candidates[index] = update.candidate;
    this.persist(draftFromCandidates(candidates), index, Arr.join(update.notices, " "));
  }
}
