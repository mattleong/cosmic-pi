import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Str from "effect/String";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { resolveNamedProfileSet, type ResolvedSubagentConfig } from "./options.ts";
import { isProfileSetName, type DecodedSubagentConfig } from "./schema.ts";

/** Pi's CLI flag naming a saved set to start the session from. */
export const STARTUP_PROFILE_SET_FLAG = "subagents-profile-set";

type StartupProfileSetScope = "global" | "project";

const SCOPES: ReadonlyArray<StartupProfileSetScope> = ["project", "global"];
const SCOPE_LABELS = {
  global: "Global",
  project: "Project",
} as const satisfies Record<StartupProfileSetScope, string>;

type StartupProfileSetRequest =
  | {
      readonly kind: "set";
      /** Absent for a bare name, which may name a set in either scope. */
      readonly scope?: StartupProfileSetScope | undefined;
      readonly name: string;
    }
  | { readonly kind: "invalid"; readonly value: string };

const isScope = (value: string): value is StartupProfileSetScope =>
  Arr.some(SCOPES, (scope) => scope === value);

/**
 * Reads `name`, `project:name`, or `global:name`. Set names can't contain `:`, so the prefix is
 * unambiguous. A blank value is no request.
 */
const parseStartupProfileSet = (raw: string | undefined): StartupProfileSetRequest | undefined => {
  const value = Str.trim(raw ?? "");
  if (Str.isEmpty(value)) return undefined;
  const parts = Arr.map(Str.split(value, ":"), (part) => Str.trim(part));
  const [first, second] = parts;
  if (parts.length === 1 && isProfileSetName(first)) return { kind: "set", name: first };
  if (parts.length === 2 && second !== undefined && isScope(first) && isProfileSetName(second))
    return { kind: "set", scope: first, name: second };
  return { kind: "invalid", value };
};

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

type ScopeChoice =
  | { readonly scope: StartupProfileSetScope }
  | { readonly issue: string; readonly scope?: undefined };

const chooseScope = (
  request: Extract<StartupProfileSetRequest, { readonly kind: "set" }>,
  inspection: StartupProfileSetInspection,
): ScopeChoice => {
  const { name } = request;
  const project = inspection.projectTrusted ? inspection.project : undefined;
  if (request.scope === "project" && !inspection.projectTrusted)
    return { issue: `this project isn't trusted, so project:${name} can't apply` };
  if (request.scope !== undefined)
    return declares(request.scope === "project" ? project : inspection.global, name)
      ? { scope: request.scope }
      : {
          issue: `no ${SCOPE_LABELS[request.scope]} set is named ${name}; /subagents profiles lists saved sets`,
        };
  const found = Arr.filter(SCOPES, (scope) =>
    declares(scope === "project" ? project : inspection.global, name),
  );
  const [scope] = found;
  if (found.length > 1)
    return {
      issue: `${name} is saved in both Project and Global; use project:${name} or global:${name}`,
    };
  return scope
    ? { scope }
    : { issue: `no saved set is named ${name}; /subagents profiles lists saved sets` };
};

/**
 * The session's base configuration with the flagged set as its starting baseline, resolved as
 * the saved set Use action does: a Global set over built-ins, a Project set over the Global
 * default. A set that can't be used keeps the saved default and records why in
 * `startupProfileSetIssue`.
 */
export const resolveStartupProfileSet = (
  config: ResolvedSubagentConfig,
  inspection: StartupProfileSetInspection,
  raw: string | undefined,
): ResolvedSubagentConfig => {
  const request = parseStartupProfileSet(raw);
  if (!request) return config;
  const ignored = (issue: string): ResolvedSubagentConfig =>
    freezeSnapshot({ ...config, startupProfileSetIssue: issue });
  if (request.kind === "invalid")
    return ignored(
      `${request.value} isn't a valid set name; use name, project:name, or global:name`,
    );
  const choice = chooseScope(request, inspection);
  if (choice.scope === undefined) return ignored(choice.issue);
  const resolved = resolveNamedProfileSet({
    scope: choice.scope,
    name: request.name,
    global: inspection.global,
    project: inspection.projectTrusted ? inspection.project : undefined,
  });
  if (resolved.status !== "resolved" || resolved.invalidProfiles.length > 0)
    return ignored(
      `${SCOPE_LABELS[choice.scope]}/${request.name} has invalid routes; fix it in /subagents profiles`,
    );
  return freezeSnapshot({
    ...config,
    currentProfileSet: resolved.origin,
    profiles: resolved.profiles,
    profileSources: resolved.profileSources,
  });
};
