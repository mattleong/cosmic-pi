import { MAX_PROFILE_CANDIDATES, type ProfileId } from "../../profiles/model.ts";
import { profileRouteOptionLabel, type ProfileSettingsScope } from "../profile-route-editor.ts";
import { selectChoice } from "./profile-workspace-selectors.ts";
import type { ProfileWorkspaceConfirmation } from "./profile-workspace-render.ts";

export type CandidateMenuAction = "clone" | "move-up" | "move-down" | "remove";

const action = (id: CandidateMenuAction, label: string, detail: string, enabled = true) => (enabled ? [selectChoice(id, label, detail, id)] : []);

export const profileWorkspaceActionChoices = (count: number, index: number) => {
  return [
    ...action("clone", "Duplicate", "Insert the copy after the selected choice", count < MAX_PROFILE_CANDIDATES),
    ...action("move-up", "Move up", "Move the selected choice earlier in the order", index > 0),
    ...action("move-down", "Move down", "Move the selected choice later in the order", index < count - 1),
    ...action("remove", "Delete", "Remove it and keep the remaining choices in order"),
  ];
};

export const profileWorkspaceConfirmation = (input: {
  readonly profile: ProfileId;
  readonly candidateIndex: number;
  readonly candidateCount: number;
  readonly scope: ProfileSettingsScope;
}): ProfileWorkspaceConfirmation => ({
  verb: "Remove",
  title: `Remove ${profileRouteOptionLabel(input.candidateIndex)} from ${input.profile}?`,
  detail:
    input.candidateCount === 1
      ? input.scope === "session"
        ? "This disables the profile for new runs in the current session. Active runs do not change."
        : "This disables the profile in this saved set. Current session does not change."
      : input.scope === "session"
        ? "This removes the selected choice for new runs in the current session. The remaining choices keep their order. Active runs do not change."
        : "This removes the selected choice from this saved set. The remaining choices keep their order. Current session does not change.",
});
