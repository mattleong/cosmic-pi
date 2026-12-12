import * as Arr from "effect/Array";
import type { SubagentCommandActions } from "./controller.ts";
import { PROFILE_IDS } from "../profiles/model.ts";
import {
  resolvedSet,
  SCOPE_LABELS,
  type ProfileSettingsInspection,
  type ProfileWorkspaceTarget,
} from "./profile-route-editor.ts";
import type { ProfileSetPickerAction } from "./profile-set-picker.ts";
import { profileSetPatchBase } from "./profile-write-context.ts";
import { qualifiedProfileSetLabel } from "./ui/profile-set-picker-model.ts";

export interface ProfileSetSaveDestination {
  readonly scope: "global" | "project";
  readonly name: string;
}
export interface ProfileSetActionHost {
  readonly actions: SubagentCommandActions;
  readonly inspection: () => ProfileSettingsInspection;
  readonly isCurrent: () => boolean;
  readonly trusted: () => boolean;
  readonly refresh: () => Promise<ProfileSettingsInspection>;
  /** Asks before an action; `verb` names what confirming does, such as `Delete`. */
  readonly confirm: (title: string, body: string, verb: string) => Promise<boolean>;
  readonly name: (title: string, initial: string, verb: string) => Promise<string | undefined>;
  readonly save: () => Promise<ProfileSetSaveDestination | undefined>;
  readonly used: (baseline: ProfileSettingsInspection, latest: ProfileSettingsInspection) => void;
  readonly renamed: (
    previous: ProfileWorkspaceTarget,
    next: ProfileWorkspaceTarget,
    inspection: ProfileSettingsInspection,
  ) => void;
  readonly deleted: (target: ProfileWorkspaceTarget) => void;
  readonly notify: (message: string) => void;
}
const invalidSession = (inspection: ProfileSettingsInspection): boolean =>
  Arr.some(PROFILE_IDS, (profile) =>
    ["global-invalid", "project-invalid"].includes(
      inspection.session.effectiveConfig.profileSources[profile],
    ),
  );

const ensureValidSession = (inspection: ProfileSettingsInspection) => {
  if (invalidSession(inspection))
    throw new Error("Fix or disable invalid profiles in the current session before saving a set.");
};

type Scope = ProfileSetSaveDestination["scope"];

const performAction = (host: ProfileSetActionHost, action: ProfileSetPickerAction) => {
  const guard = (scope?: Scope): void => {
    if (!host.isCurrent()) throw new Error("This profile dashboard is no longer active.");
    if (scope === "project" && !host.trusted())
      throw new Error("Trust this project before changing or using its saved profiles.");
  };
  const finish = (message: string, apply?: (latest: ProfileSettingsInspection) => void) => {
    guard();
    return host.refresh().then((latest) => {
      guard();
      apply?.(latest);
      host.notify(message);
      return undefined;
    });
  };
  guard();

  const inspection = host.inspection();
  const { actions } = host;
  if (action.action === "edit") return undefined;
  if (action.action === "save-session") {
    ensureValidSession(inspection);
    return host.save().then((destination) => {
      guard();
      if (!destination) return undefined;
      return host.refresh().then((latest) => {
        guard(destination.scope);
        if (latest.session.revision !== inspection.session.revision)
          throw new Error("Current session changed. Review the profiles and save again.");
        ensureValidSession(latest);
        return actions
          .createProfileSetFromSnapshot({
            ...profileSetPatchBase(latest, destination.scope, host.trusted()),
            profileSet: destination.name,
            expectedRevision: inspection.session.revision,
          })
          .then(() =>
            finish(
              `Saved the current session as ${qualifiedProfileSetLabel(destination)} · default unchanged`,
            ),
          );
      });
    });
  }

  const scope =
    action.action === "clear-scope-default"
      ? action.scope
      : (action.action === "copy" ? action.source : action.target).scope;
  guard(scope);
  const base = () => profileSetPatchBase(inspection, scope, host.trusted());
  const saved = (message: string, apply?: (latest: ProfileSettingsInspection) => void) =>
    finish(`${message} · current session unchanged`, apply);
  if (action.action === "clear-scope-default") {
    return actions
      .patchDefaultProfileSet(base())
      .then(() => saved(`${SCOPE_LABELS[scope]} default cleared`));
  }

  const set = action.action === "copy" ? action.source : action.target;
  const label = qualifiedProfileSetLabel(set);
  const profileSet = set.name;
  const target = { kind: "profile-set", set } as const;
  if (action.action === "copy" || action.action === "rename") {
    const copy = action.action === "copy";
    const verb = copy ? "Copy" : "Rename";
    return host
      .name(`${verb} ${label}`, copy ? `${profileSet} copy` : profileSet, verb)
      .then((name) => {
        guard(scope);
        if (!name) return undefined;
        const destination = { ...set, name };
        if (copy)
          return actions
            .copyProfileSet({ ...base(), sourceProfileSet: profileSet, profileSet: name })
            .then(() => saved(`Created ${qualifiedProfileSetLabel(destination)}`));
        return actions
          .renameProfileSet({ ...base(), profileSet, nextProfileSet: name })
          .then(() =>
            saved(`Renamed ${qualifiedProfileSetLabel(destination)}`, (latest) =>
              host.renamed(target, { kind: "profile-set", set: destination }, latest),
            ),
          );
      });
  }
  const decide = (verb: string, title: string, body: string, run: () => Promise<void>) =>
    host.confirm(title, body, verb).then((confirmed) => {
      guard(scope);
      return confirmed ? run() : undefined;
    });
  if (action.action === "delete")
    return decide(
      "Delete",
      `Delete ${label}?`,
      "This deletes the saved set. Current session will not change.",
      () =>
        actions.deleteProfileSet({ ...base(), profileSet }).then(() => {
          guard();
          host.deleted(target);
          return saved(`Deleted ${label}`);
        }),
    );

  const resolved = resolvedSet(inspection, set);
  if (resolved.status !== "resolved" || resolved.invalidProfiles.length > 0)
    throw new Error("Fix this invalid saved set before using it or making it default.");
  if (action.action === "make-default")
    return host.refresh().then((latest) => {
      guard(scope);
      const valid = resolvedSet(latest, set);
      if (valid.status !== "resolved" || valid.invalidProfiles.length > 0)
        throw new Error("Fix this invalid saved set before making it default.");
      return actions
        .patchDefaultProfileSet({ ...base(), defaultProfileSet: profileSet })
        .then(() => saved(`${SCOPE_LABELS[scope]} default updated`));
    });
  // The set's preview stays in view above the confirmation.
  const { origin, profiles, profileSources } = resolved;
  return decide(
    "Use",
    `Use ${label} in the current session?`,
    "Replaces all profiles. Active runs stay unchanged. Later edits stay in the session.",
    () =>
      actions
        .replaceSessionProfiles({
          origin,
          profiles,
          profileSources,
          expectedRevision: inspection.session.revision,
        })
        .then((session) =>
          finish(`Copied ${label} into the current session · active runs unchanged`, (latest) =>
            host.used({ ...latest, session }, latest),
          ),
        ),
  );
};

export function runProfileSetAction(
  host: ProfileSetActionHost,
  action: ProfileSetPickerAction,
): Promise<void> {
  return Promise.resolve().then(() => performAction(host, action));
}
