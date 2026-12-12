import * as Rec from "effect/Record";
import { isJsonObject, type JsonObject } from "pi-cosmic-core/platform/json-document";
import { subagentConfigDecoder } from "../config/schema.ts";
import { captureRestoreDeclaration, stableJson } from "../config/profile-restore.ts";
import { sameSessionBaseline, type SessionProfileSnapshot } from "../profiles/session-overrides.ts";
import { PROFILE_IDS, mapProfileIds, sameProfileRoute, type ProfileId } from "../profiles/model.ts";
import {
  declaredRouteForDraft,
  loadProfileRouteDraft,
  profileTargetKey as key,
  type ProfileRouteDraft,
  type ProfileSettingsInspection,
  type ProfileWorkspaceTarget,
} from "./profile-route-editor.ts";

export interface ProfileEditRestore {
  readonly declaration?: JsonObject[string] | undefined;
}
export type ProfileEditCommitReceipt =
  | { readonly kind: "session"; readonly snapshot: SessionProfileSnapshot }
  | { readonly kind: "saved"; readonly document: JsonObject };
interface ProfileEditUndoPlan {
  readonly draft: ProfileRouteDraft;
  readonly restore?: ProfileEditRestore;
}

const state = (target: ProfileWorkspaceTarget, profile: ProfileId, inspection: ProfileSettingsInspection): ProfileEditUndoPlan => {
  const draft = loadProfileRouteDraft(inspection, target, profile, true);
  if (target.kind === "session") return { draft };
  const sets = inspection[`${target.set.scope}Document` as const]?.profileSets;
  const set = isJsonObject(sets) ? sets[target.set.name] : undefined;
  const profiles = isJsonObject(set) ? set.profiles : undefined;
  const declaration = isJsonObject(profiles) ? profiles[profile] : undefined;
  return { draft, restore: { declaration: structuredClone(declaration) } };
};

const inherited = (draft: ProfileRouteDraft) => draft.kind === "inherit" || draft.kind === "reset";
const sameDeclaration = (a: ProfileRouteDraft, b: ProfileRouteDraft) => (inherited(a) ? inherited(b) : a.kind === b.kind && sameProfileRoute(a, b));

// A saved edit owns the exact declaration, not merely an equivalent resolved candidate list.
const unchanged = (a: ProfileEditUndoPlan, b: ProfileEditUndoPlan) =>
  a.restore && b.restore
    ? inherited(a.draft) === inherited(b.draft) && stableJson(a.restore.declaration) === stableJson(b.restore.declaration)
    : sameDeclaration(a.draft, b.draft);

const exists = (target: ProfileWorkspaceTarget, inspection: ProfileSettingsInspection) =>
  target.kind === "session" || Rec.has(inspection[target.set.scope]?.file.profileSets ?? {}, target.set.name);

interface Checkpoint {
  readonly opening: ProfileEditUndoPlan;
  observed: ProfileEditUndoPlan;
  owner: "none" | "editor" | "external";
}

const restorable = ({ opening }: Checkpoint): boolean =>
  opening.draft.kind !== "invalid" && (!opening.restore || captureRestoreDeclaration(opening.restore.declaration) !== undefined);

export class ProfileEditVisit {
  private readonly checkpoints = new Map<string, { target: ProfileWorkspaceTarget; profiles: Record<ProfileId, Checkpoint> }>();
  private baseline: SessionProfileSnapshot["baseline"];

  constructor(inspection: ProfileSettingsInspection) {
    this.baseline = inspection.session.baseline;
    this.capture({ kind: "session" }, inspection);
    for (const scope of ["global", "project"] as const)
      for (const name of Rec.keys(inspection[scope]?.file.profileSets ?? {})) this.capture({ kind: "profile-set", set: { scope, name } }, inspection);
  }

  private capture(target: ProfileWorkspaceTarget, inspection: ProfileSettingsInspection) {
    if (this.checkpoints.has(key(target)) || !exists(target, inspection)) return;
    const profiles = mapProfileIds((profile): Checkpoint => {
      const opening = state(target, profile, inspection);
      return { opening, observed: opening, owner: "none" };
    });
    this.checkpoints.set(key(target), { target, profiles });
  }

  captureTarget(target: ProfileWorkspaceTarget, inspection: ProfileSettingsInspection): void {
    this.reconcile(inspection);
    this.capture(target, inspection);
  }

  reconcile(inspection: ProfileSettingsInspection): void {
    if (!sameSessionBaseline(this.baseline, inspection.session.baseline)) this.resetSession(inspection);
    for (const [id, { target, profiles }] of this.checkpoints) {
      if (!exists(target, inspection)) {
        this.checkpoints.delete(id);
        continue;
      }
      for (const profile of PROFILE_IDS) {
        const checkpoint = profiles[profile];
        const current = state(target, profile, inspection);
        if (!unchanged(current, checkpoint.observed)) {
          checkpoint.owner = "external";
          checkpoint.observed = current;
        }
      }
    }
  }

  isEdited(target: ProfileWorkspaceTarget, profile: ProfileId, inspection: ProfileSettingsInspection): boolean {
    this.reconcile(inspection);
    const checkpoint = this.checkpoints.get(key(target))?.profiles[profile];
    return checkpoint?.owner === "editor" && restorable(checkpoint) && !unchanged(checkpoint.opening, checkpoint.observed);
  }

  undoDraft(target: ProfileWorkspaceTarget, profile: ProfileId, inspection: ProfileSettingsInspection): ProfileEditUndoPlan | { error: string } {
    this.reconcile(inspection);
    const checkpoint = this.checkpoints.get(key(target))?.profiles[profile];
    if (!checkpoint) return { error: "This editing target is no longer available. Reopen it before editing." };
    if (checkpoint.owner === "external") return { error: "This profile changed outside this editor. Undo cannot overwrite those changes." };
    if (!restorable(checkpoint)) return { error: "The opening declaration was invalid and cannot be restored safely." };
    if (checkpoint.owner === "none") return { error: "There are no changes from this visit to undo." };
    return structuredClone(checkpoint.opening);
  }

  recordSave(
    target: ProfileWorkspaceTarget,
    profile: ProfileId,
    before: ProfileSettingsInspection,
    after: ProfileSettingsInspection,
    expected: ProfileRouteDraft,
    receipt?: ProfileEditCommitReceipt,
  ): boolean {
    this.captureTarget(target, before);
    const checkpoint = this.checkpoints.get(key(target))?.profiles[profile];
    let committed: ProfileSettingsInspection | undefined;
    if (receipt?.kind === "session" && target.kind === "session") {
      committed = { ...before, session: receipt.snapshot };
    } else if (receipt?.kind === "saved" && target.kind === "profile-set") {
      const { scope } = target.set;
      committed = { ...before, [scope]: subagentConfigDecoder(scope)(receipt.document), [`${scope}Document`]: receipt.document };
    }
    // Attribute only the exact write receipt. A later refresh can still revoke ownership.
    if (
      checkpoint &&
      committed &&
      exists(target, committed) &&
      declaredRouteForDraft(expected).valid &&
      sameSessionBaseline(before.session.baseline, committed.session.baseline)
    ) {
      const current = state(target, profile, committed);
      if (sameDeclaration(current.draft, expected)) {
        checkpoint.observed = current;
        if (checkpoint.owner !== "external") checkpoint.owner = "editor";
        this.reconcile(after);
        return checkpoint.owner === "editor";
      }
    }
    this.reconcile(after);
    return false;
  }

  resetSession(inspection: ProfileSettingsInspection): void {
    this.baseline = inspection.session.baseline;
    this.checkpoints.delete("session");
    this.captureTarget({ kind: "session" }, inspection);
  }

  renameTarget(previous: ProfileWorkspaceTarget, next: ProfileWorkspaceTarget, inspection: ProfileSettingsInspection): void {
    const checkpoint = this.checkpoints.get(key(previous));
    this.deleteTarget(previous);
    this.deleteTarget(next);
    if (checkpoint && exists(next, inspection)) this.checkpoints.set(key(next), { ...checkpoint, target: next });
    this.captureTarget(next, inspection);
  }

  deleteTarget(target: ProfileWorkspaceTarget): void {
    this.checkpoints.delete(key(target));
  }
}
