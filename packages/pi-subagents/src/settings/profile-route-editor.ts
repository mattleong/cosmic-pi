import type { OpenAIFastMode } from "pi-better-openai/fast-models";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { resolveNamedProfileSet } from "../config/options.ts";
import type { SubagentConfigInspection, SubagentConfigScope } from "../config/store.ts";
import type { SessionProfileSnapshot } from "../profiles/session-overrides.ts";
import {
  cloneProfileCandidates as cloneCandidates,
  MAX_PROFILE_CANDIDATES,
  profileCandidateValidationIssues,
  supportsSubagentFastMode,
  type DeclaredProfileRoute,
  type ProfileCandidate,
  type ProfileId,
} from "../profiles/model.ts";
import { SUBAGENT_EFFORTS, type SubagentEffort } from "../domain/routing.ts";

export type ProfileSettingsScope = "session" | SubagentConfigScope;

export interface PersistentProfileSetRef {
  readonly scope: SubagentConfigScope;
  readonly name: string;
}

export type ProfileWorkspaceTarget = { readonly kind: "session" } | { readonly kind: "profile-set"; readonly set: PersistentProfileSetRef };

export const profileWorkspaceScope = (target: ProfileWorkspaceTarget): ProfileSettingsScope => (target.kind === "session" ? "session" : target.set.scope);

export const profileTargetKey = (target: ProfileWorkspaceTarget): string => (target.kind === "session" ? "session" : `${target.set.scope}:${target.set.name}`);

export const SCOPE_LABELS = { session: "Session", global: "Global", project: "Project" } as const satisfies Record<ProfileSettingsScope, string>;

export interface ProfileSettingsInspection extends SubagentConfigInspection {
  readonly session: SessionProfileSnapshot;
}

type ProfileRouteDraftKind = "explicit" | "disabled" | "reset" | "inherit" | "invalid";

export interface ProfileRouteDraft {
  readonly kind: ProfileRouteDraftKind;
  readonly candidates: ReadonlyArray<ProfileCandidate>;
}

export interface CandidateUpdate {
  readonly candidate?: ProfileCandidate | undefined;
  readonly notices: ReadonlyArray<string>;
  readonly error?: string | undefined;
}

export type ProfileFastModes = ReadonlyArray<Exclude<OpenAIFastMode, false>>;

/** Picker choices for one concrete, available model; an unresolved parent has none. */
export const profileFastModes = (model: string | undefined): ProfileFastModes =>
  model === undefined || model === "parent" ? [] : Arr.filter([true, "ultrafast"] as const, (mode) => supportsSubagentFastMode(model, mode));

export const fastModeName = (mode: OpenAIFastMode | undefined) => (mode === "ultrafast" ? "Ultrafast" : "Fast mode");

/** The model's reasoning levels when the catalog knows them, otherwise every level. */
export const candidateEfforts = (supportedModelEfforts?: ReadonlyArray<SubagentEffort>): ReadonlyArray<SubagentEffort> =>
  supportedModelEfforts ?? SUBAGENT_EFFORTS;

export const resolvedSet = (inspection: ProfileSettingsInspection, set: PersistentProfileSetRef) =>
  resolveNamedProfileSet({ ...set, global: inspection.global, project: inspection.project });

/** The editor shows invalid inherited routes; undo restores absence, not the inherited value. */
export function loadProfileRouteDraft(
  inspection: ProfileSettingsInspection,
  target: ProfileWorkspaceTarget,
  profile: ProfileId,
  declarationOnly = false,
): ProfileRouteDraft {
  const scope = profileWorkspaceScope(target);
  const layer = target.kind === "session" ? inspection.session.effectiveConfig : resolvedSet(inspection, target.set);
  const source = layer.profileSources[profile];
  const candidates = cloneCandidates(layer.profiles[profile].candidates);
  if (source === scope) return { kind: candidates.length ? "explicit" : "disabled", candidates };
  if (Fn.pipe(source, Str.endsWith("-invalid")) && (!declarationOnly || source === `${scope}-invalid`)) return { kind: "invalid", candidates };
  return { kind: scope === "global" ? "reset" : "inherit", candidates };
}

export const disableRouteDraft = (): ProfileRouteDraft => ({ kind: "disabled", candidates: [] });

export const draftFromCandidates = (candidates: ReadonlyArray<ProfileCandidate>): ProfileRouteDraft =>
  candidates.length ? { kind: "explicit", candidates: cloneCandidates(candidates) } : disableRouteDraft();

export const profileRouteOptionLabel = (index: number): string => (index <= 0 ? "Primary" : `Fallback ${index}`);

export const CANDIDATE_LIMIT_ERROR = `A profile can have at most ${MAX_PROFILE_CANDIDATES} Primary/Fallback choices.`;
export const CANDIDATE_LIMIT_REACHED = `The ${MAX_PROFILE_CANDIDATES}-candidate limit has been reached.`;

const candidateValidationError = (candidate: ProfileCandidate): string | undefined => {
  const issue = profileCandidateValidationIssues(candidate)[0];
  if (!issue) return undefined;
  return issue.code === "model_selector_invalid"
    ? "Model is not a valid Pi model name."
    : `${fastModeName(candidate.openaiFastMode)} is not available with ${candidate.model}.`;
};

export function updateCandidateControls(candidate: ProfileCandidate, patch: Partial<Pick<ProfileCandidate, "writeIntent">>): CandidateUpdate {
  const next: ProfileCandidate = { ...candidate, ...patch };
  const issue = profileCandidateValidationIssues(next)[0]?.code;
  if (issue === "model_selector_invalid") return { notices: [], error: candidateValidationError(next) };
  return issue === "fast_mode_unsupported"
    ? { candidate: { ...next, openaiFastMode: false }, notices: [`${fastModeName(next.openaiFastMode)} turned off: unavailable on ${next.model}.`] }
    : { candidate: next, notices: [] };
}

export function updateCandidateModel(
  candidate: ProfileCandidate,
  model: string,
  supportedEfforts?: ReadonlyArray<SubagentEffort>,
  fastModes = profileFastModes(model),
): CandidateUpdate {
  let next = { ...candidate, model };
  const notices: string[] = [];
  if (next.effort !== "default" && supportedEfforts !== undefined && !supportedEfforts.includes(next.effort)) {
    next = { ...next, effort: "default" };
    notices.push(`${model} does not support the ${candidate.effort} reasoning level. Reasoning changed to inherit.`);
  }
  if (next.openaiFastMode && !fastModes.includes(next.openaiFastMode)) {
    const selected = model === "parent" ? "the inherited model" : model;
    notices.push(`${fastModeName(next.openaiFastMode)} turned off: unavailable on ${selected}.`);
    next = { ...next, openaiFastMode: false };
  }
  const error = candidateValidationError(next);
  return error ? { notices, error } : { candidate: next, notices };
}

type RouteDeclarationResult = { readonly valid: true; readonly route?: DeclaredProfileRoute | undefined } | { readonly valid: false; readonly error: string };

export function declaredRouteForDraft(draft: ProfileRouteDraft): RouteDeclarationResult {
  if (draft.kind === "reset" || draft.kind === "inherit") return { valid: true };
  if (draft.kind === "disabled") return { valid: true, route: "disabled" };
  if (draft.candidates.length > MAX_PROFILE_CANDIDATES) return { valid: false, error: CANDIDATE_LIMIT_ERROR };
  if (draft.kind === "invalid" || draft.candidates.length === 0)
    return { valid: false, error: "This profile won't run until you fix it, disable it, or undo your changes." };
  for (const [index, candidate] of draft.candidates.entries()) {
    const error = candidateValidationError(candidate);
    if (error) return { valid: false, error: `${profileRouteOptionLabel(index)}: ${error}` };
  }
  const candidates = cloneCandidates(draft.candidates);
  return { valid: true, route: candidates.length === 1 ? candidates[0] : candidates };
}
