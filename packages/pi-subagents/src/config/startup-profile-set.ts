import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { resolveNamedProfileSet, type ResolvedSubagentConfig } from "./options.ts";
import { isProfileSetName, type DecodedSubagentConfig } from "./schema.ts";

/** Pi's CLI flag naming a saved set to start the session from. */
export const STARTUP_PROFILE_SET_FLAG = "subagents-profile-set";

const SCOPES = ["project", "global"] as const;
const SCOPE_LABELS = { global: "Global", project: "Project" } as const;

export interface StartupProfileSetInspection {
  readonly global: DecodedSubagentConfig;
  /** The trusted project's decoded document, when it has one. */
  readonly project?: DecodedSubagentConfig | undefined;
  readonly projectTrusted: boolean;
}

/** Whether `decoded` declares `name`, including a set too malformed to use. */
const declares = (decoded: DecodedSubagentConfig | undefined, name: string): boolean => {
  if (!decoded) return false;
  const sets = decoded.file.profileSets;
  return decoded.invalidProfileSets.includes(name) || (sets !== undefined && Rec.has(sets, name));
};

/**
 * The session's base configuration with the flagged set as its starting baseline, resolved as the saved set Use action does: a Global set over built-ins, a
 * Project set over the Global default. A set that can't be used keeps the saved default and records why in `startupProfileSetIssue`.
 */
export const resolveStartupProfileSet = (
  config: ResolvedSubagentConfig,
  inspection: StartupProfileSetInspection,
  raw: string | undefined,
): ResolvedSubagentConfig => {
  const value = Str.trim(raw ?? "");
  if (!value) return config;
  const ignored = (issue: string): ResolvedSubagentConfig => freezeSnapshot({ ...config, startupProfileSetIssue: issue });
  // A blank value means no request. A set name cannot contain ':', so a prefix is unambiguous.
  const [first, second, ...rest] = Arr.map(Str.split(value, ":"), (part) => Str.trim(part));
  const name = second ?? first;
  const requested = second !== undefined ? first : undefined;
  if (rest.length || !isProfileSetName(name) || (requested !== undefined && requested !== "project" && requested !== "global"))
    return ignored(`${value} isn't a valid set name; use name, project:name, or global:name`);
  const { global, projectTrusted } = inspection;
  const project = projectTrusted ? inspection.project : undefined;
  if (requested === "project" && !projectTrusted) return ignored(`this project isn't trusted, so project:${name} can't apply`);
  const [scope, other] = Arr.filter(SCOPES, (key) => (!requested || key === requested) && declares(key === "project" ? project : global, name));
  if (other) return ignored(`${name} is saved in both Project and Global; use project:${name} or global:${name}`);
  if (!scope) return ignored(`no ${requested ? SCOPE_LABELS[requested] : "saved"} set is named ${name}; /subagents profiles lists saved sets`);
  const resolved = resolveNamedProfileSet({ scope, name, global, project });
  if (resolved.status !== "resolved") return ignored(`${SCOPE_LABELS[scope]}/${name} has invalid routes; fix it in /subagents profiles`);
  return freezeSnapshot({ ...config, currentProfileSet: resolved.origin, profiles: resolved.profiles, profileSources: resolved.profileSources });
};
