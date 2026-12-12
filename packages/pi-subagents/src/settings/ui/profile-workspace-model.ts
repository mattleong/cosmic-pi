import { fastModeMark } from "pi-better-openai/fast-models";
import * as Str from "effect/String";
import * as Arr from "effect/Array";
import * as Match from "effect/Match";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import { managerNoticeGlyph } from "pi-cosmic-ui/manager";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { managerTone } from "pi-cosmic-ui/manager/style";
import { PROFILE_DEFINITIONS } from "../../profiles/definitions.ts";
import type { ProfileCandidate, ProfileId } from "../../profiles/model.ts";
import type { ProjectedPiModel } from "../profile-model-catalog.ts";
import { selectChoice } from "./profile-workspace-selectors.ts";
import * as RouteEditor from "../profile-route-editor.ts";

export type ProfileWorkspacePane = "profiles" | "fields";

export type ProfileWorkspaceField = keyof ProfileCandidate | "advanced";

interface ProfileWorkspaceFieldRow {
  readonly field: ProfileWorkspaceField;
  readonly label: string;
  readonly value: string;
  readonly fixed: boolean;
  readonly fixedReason?: string | undefined;
}

/** Model capabilities from the current catalog, resolving inherited and unavailable models. */
export interface ProfileEditorModels {
  readonly parentModel?: string | undefined;
  readonly availableModel: (selector: string) => Pick<ProjectedPiModel, "fastModes" | "supportedEfforts"> | undefined;
}

const draftKindLabel = (draft: RouteEditor.ProfileRouteDraft, scope: RouteEditor.ProfileSettingsScope): string => {
  switch (draft.kind) {
    case "explicit":
      return "custom";
    case "disabled":
      return "disabled";
    case "invalid":
      return `${managerNoticeGlyph("error")} invalid, won't run until fixed`;
    case "inherit":
      return scope === "session" ? "unchanged" : "uses Global or built-in default";
    case "reset":
      return scope === "global" ? "built-in default" : "default";
  }
  return Fn.absurd(draft.kind);
};

/** The reasoning level a candidate runs with, resolving the profile default. */
export const candidateEffortLevel = (profile: ProfileId, candidate: ProfileCandidate): string =>
  candidate.effort === "default" ? PROFILE_DEFINITIONS[profile].defaultEffort : candidate.effort;

/** An unpinned reasoning level reads as the level it inherits, such as `inherit (low)`. */
export const inheritedEffortLabel = (level: string): string => `inherit (${level})`;

export const candidateEffortLabel = (profile: ProfileId, candidate: ProfileCandidate): string =>
  candidate.effort === "default" ? inheritedEffortLabel(candidateEffortLevel(profile, candidate)) : candidate.effort;

/**
 * A candidate's model as the editor shows it: the `parent` choice reads as the inherited model it runs on, such as `inherit (anthropic/claude-opus-5-5)`, or
 * `inherit (claude-opus-5-5)` where a table column is short.
 */
export const candidateModelLabel = (candidate: Pick<ProfileCandidate, "model">, parentModel: string | undefined, short = false): string => {
  if (candidate.model !== "parent") return candidate.model;
  if (parentModel === undefined) return "inherit";
  const model = short ? (Str.split(parentModel, "/").at(-1) ?? parentModel) : parentModel;
  return `inherit (${model})`;
};

export const candidateFastMark = (candidate: ProfileCandidate, models: ProfileEditorModels): string => {
  const mode = candidate.openaiFastMode;
  return mode && models.availableModel(candidate.model)?.fastModes.includes(mode) ? ` ${fastModeMark(mode)}` : "";
};

/** The editor and saved-set preview share the same model and reasoning cells. */
export const candidateCells = (theme: Theme, models: ProfileEditorModels, profile: ProfileId, candidate: ProfileCandidate) => {
  const reasoning = (label: string) => theme.fg(candidate.effort === "default" ? "dim" : "text", label);
  return {
    model: theme.fg(candidate.model === "parent" ? "dim" : managerTone.value, candidateModelLabel(candidate, models.parentModel, true)),
    fast: theme.fg("warning", candidateFastMark(candidate, models)),
    effort: reasoning(candidateEffortLabel(profile, candidate)),
    short: reasoning(candidateEffortLevel(profile, candidate)),
  };
};

export const targetProfilePrimarySummary = (
  inspection: RouteEditor.ProfileSettingsInspection,
  target: RouteEditor.ProfileWorkspaceTarget,
  profile: ProfileId,
  parentModel?: string,
): string => {
  const draft = RouteEditor.loadProfileRouteDraft(inspection, target, profile);
  const kind = draftKindLabel(draft, RouteEditor.profileWorkspaceScope(target));
  const primary = draft.candidates[0];
  if (primary) return `${kind} · ${candidateModelLabel(primary, parentModel)}`;
  return draft.kind === "disabled" || draft.kind === "invalid" ? kind : `${kind} · disabled`;
};

const fastModeValue = (candidate: ProfileCandidate, fastModes: RouteEditor.ProfileFastModes): string => {
  const mode = candidate.openaiFastMode;
  const value = mode === "ultrafast" ? "ultrafast" : mode ? "on, fast" : "off";
  return (mode ? !fastModes.includes(mode) : fastModes.length === 0) ? `${value}, unavailable` : value;
};

const fieldRow = (field: ProfileWorkspaceField, label: string, value: string, fixedReason?: string): ProfileWorkspaceFieldRow => ({
  field,
  label,
  value,
  fixed: fixedReason !== undefined,
  ...(fixedReason && { fixedReason }),
});

const candidateFieldRows = (
  candidate: ProfileCandidate,
  profile: ProfileId,
  models: ProfileEditorModels,
  advancedExpanded = false,
): ReadonlyArray<ProfileWorkspaceFieldRow> => {
  const fastModes = models.availableModel(candidate.model)?.fastModes ?? [];
  const fast = fastModeValue(candidate, fastModes);
  const summary = Arr.join(Arr.filter([candidate.context === "fork" && "forked context", candidate.openaiFastMode && fast], Predicate.isString), ", ");
  const rows = [
    fieldRow("model", "Model", candidateModelLabel(candidate, models.parentModel)),
    fieldRow("effort", "Reasoning", candidateEffortLabel(profile, candidate)),
    fieldRow("writeIntent", "File access", candidate.writeIntent),
    fieldRow("advanced", advancedExpanded ? "Advanced ▾" : "Advanced ▸", advancedExpanded ? "" : summary || "all standard"),
  ];
  if (advancedExpanded)
    rows.push(
      fieldRow("context", "  Context", candidate.context),
      fieldRow(
        "openaiFastMode",
        "  OpenAI fast mode",
        fast,
        fastModes.length === 0 && !candidate.openaiFastMode ? "OpenAI fast mode is unavailable on the selected model." : undefined,
      ),
    );
  return rows;
};

export type ProfileWorkspaceRow = ProfileWorkspaceFieldRow &
  ({ readonly scope: "candidate"; readonly candidateIndex: number } | { readonly scope: "profile"; readonly candidateIndex?: undefined });

/**
 * The fields pane's rows: each candidate's settings, or, for a profile with no candidates, one `Add model…` row so the pane always offers a next step. Actions
 * on a candidate (Manage, Add fallback, Undo) are keys, not rows.
 */
export const profileWorkspaceRows = (
  draft: RouteEditor.ProfileRouteDraft,
  profile: ProfileId,
  models: ProfileEditorModels,
  expanded: ReadonlySet<number>,
): ReadonlyArray<ProfileWorkspaceRow> =>
  draft.candidates.length === 0
    ? [
        {
          scope: "profile",
          field: "model",
          label: "Add model…",
          value: Match.value(draft.kind).pipe(
            Match.when("invalid", () => "repair this profile"),
            Match.when("disabled", () => "enable this profile"),
            Match.orElse(() => ""),
          ),
          fixed: false,
        },
      ]
    : Arr.flatMap(draft.candidates, (candidate, candidateIndex) =>
        Arr.map(
          candidateFieldRows(candidate, profile, models, expanded.has(candidateIndex)),
          (row): ProfileWorkspaceRow => ({ ...row, scope: "candidate", candidateIndex }),
        ),
      );

export type SelectableCandidateField = Exclude<ProfileWorkspaceField, "model" | "advanced">;

/** Only choices offered by this model can be submitted. Carry the typed patch as the payload. */
type FieldPatch = Partial<Pick<ProfileCandidate, SelectableCandidateField>>;
export const fieldChoices = (
  field: SelectableCandidateField,
  profile: ProfileId,
  model: ReturnType<ProfileEditorModels["availableModel"]>,
): ReadonlyArray<ReturnType<typeof selectChoice<FieldPatch>>> => {
  const choice = (patch: FieldPatch, label: string, description: string) => selectChoice(String(patch[field]), label, description, patch);
  switch (field) {
    case "effort": {
      const level = PROFILE_DEFINITIONS[profile].defaultEffort;
      return [
        choice({ effort: "default" }, inheritedEffortLabel(level), "Follow the profile's default reasoning level instead of pinning an override."),
        ...Arr.map(RouteEditor.candidateEfforts(model?.supportedEfforts), (effort) => choice({ effort }, effort, `Use the ${effort} reasoning level`)),
      ];
    }
    case "context":
      return [choice({ context: "fresh" }, "Fresh", "Start without earlier context"), choice({ context: "fork" }, "Fork", "Copy the current Pi context")];
    case "writeIntent":
      return [
        choice({ writeIntent: "read-only" }, "Read-only", "Inspect and validate, but do not change project files"),
        choice({ writeIntent: "writer" }, "Writer", "May change files within its assigned safety restrictions"),
      ];
    case "openaiFastMode":
      return [
        choice({ openaiFastMode: false }, "Off", "Use standard service for this choice"),
        ...Arr.map(model?.fastModes ?? [], (openaiFastMode) =>
          choice(
            { openaiFastMode },
            openaiFastMode === "ultrafast" ? "Ultrafast" : "On, fast",
            `Request OpenAI ${openaiFastMode === "ultrafast" ? "ultrafast" : "priority"} service for this choice`,
          ),
        ),
      ];
  }
  return Fn.absurd(field);
};
