import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { resolveCustomAgents, type CustomAgent, type InvalidCustomAgent } from "../profiles/agents.ts";
import { BUILTIN_PROFILE_ROUTES } from "../profiles/definitions.ts";
import { mapProfileIds, normalizeDeclaredProfileRoute, PROFILE_IDS, type ProfileId, type ProfileRoute, type ProfileRouteSource } from "../profiles/model.ts";
import * as Config from "./schema.ts";

export type ResolvedProfileSetSelection =
  | { readonly scope: "builtin" }
  | { readonly scope: "global" | "project"; readonly name?: string | undefined; readonly invalid?: boolean | undefined };

interface ConfiguredWorktreeHook extends Config.WorktreeHook {
  readonly scope: "global" | "project";
}
/** Each event's hooks in run order: global ones first, then a trusted project's. */
interface ResolvedWorktreeHooks extends Readonly<Record<Config.WorktreeHookEvent, ReadonlyArray<ConfiguredWorktreeHook>>> {
  /** Diagnostics of invalid WorktreeCreate declarations; any one blocks every tree's setup. */
  readonly invalidWorktreeCreate: ReadonlyArray<string>;
}

export interface ResolvedSubagentConfig {
  readonly globalConfigPath: string;
  readonly projectConfigPath: string;
  readonly currentProfileSet: ResolvedProfileSetSelection;
  readonly nesting: Config.SubagentNestingPolicy;
  readonly writerWorkspaceMode: Config.WriterWorkspaceMode;
  readonly delegation: Config.DelegationMode;
  readonly sessionHost: Config.SessionHost;
  /** Untrusted project documents contribute none. */
  readonly hooks: ResolvedWorktreeHooks;
  readonly profiles: Readonly<Record<ProfileId, ProfileRoute>>;
  readonly profileSources: Readonly<Record<ProfileId, ProfileRouteSource>>;
  /** Global agents overlaid by trusted-project agents of the same name. */
  readonly agents: ReadonlyArray<CustomAgent>;
  readonly invalidAgents: ReadonlyArray<InvalidCustomAgent>;
  readonly diagnostics: ReadonlyArray<string>;
  /** Why the session's base configuration ignored `--subagents-profile-set` and kept the saved default, as a clause such as `no saved set is named review`. */
  readonly startupProfileSetIssue?: string | undefined;
}

interface ResolveSubagentConfigInput {
  readonly globalConfigPath: string;
  readonly projectConfigPath: string;
  readonly projectTrusted: boolean;
  readonly global: Config.DecodedSubagentConfig;
  readonly project?: Config.DecodedSubagentConfig | undefined;
}

type Scope = "global" | "project";
type ProfileLayer = Pick<ResolvedSubagentConfig, "profiles" | "profileSources">;
interface NamedSetInput extends Pick<ResolveSubagentConfigInput, "global" | "project"> {
  readonly scope: Scope;
  readonly name: string;
}

const BUILTIN_PROFILE_LAYER: ProfileLayer = { profiles: BUILTIN_PROFILE_ROUTES, profileSources: mapProfileIds(() => "builtin") };

/** Every route and its source move together, including routes failed closed by a bad layer. */
const overlay = (lower: ProfileLayer, scope: Scope, decoded: Config.DecodedSubagentConfig | undefined, name: string | undefined, invalidDefault = false) => {
  const sets = decoded?.file.profileSets;
  const malformed = name !== undefined && decoded?.invalidProfileSets.includes(name);
  const set = !invalidDefault && !malformed && name !== undefined && sets && Rec.has(sets, name) ? sets[name] : undefined;
  const invalid = name === undefined ? undefined : decoded?.invalidProfileSetRoutes[name];
  const profiles = { ...lower.profiles };
  const profileSources = { ...lower.profileSources };
  const invalidProfiles: ProfileId[] = [];
  for (const id of PROFILE_IDS) {
    const declaration = set?.profiles[id];
    if (!set || invalid?.includes(id)) {
      profiles[id] = { candidates: [] };
      profileSources[id] = `${scope}-invalid`;
    } else if (declaration !== undefined) {
      profiles[id] = normalizeDeclaredProfileRoute(declaration);
      profileSources[id] = scope;
    }
    const source = profileSources[id];
    if (source === "global-invalid" || source === "project-invalid") invalidProfiles.push(id);
  }
  const status = malformed ? "structurally-invalid" : !set ? "missing" : invalidProfiles.length ? "invalid-routes" : "resolved";
  return { layer: { profiles, profileSources }, status, invalidProfiles } as const;
};

const defaults = (lower: ProfileLayer, scope: Scope, decoded: Config.DecodedSubagentConfig): ProfileLayer => {
  const { defaultProfileSet: name } = decoded.file;
  return name === undefined && !decoded.invalidDefaultProfileSet ? lower : overlay(lower, scope, decoded, name, decoded.invalidDefaultProfileSet).layer;
};

export function resolveNamedProfileSet(input: NamedSetInput) {
  const { scope, name } = input;
  const lower = scope === "project" ? defaults(BUILTIN_PROFILE_LAYER, "global", input.global) : BUILTIN_PROFILE_LAYER;
  const { layer, status, invalidProfiles } = overlay(lower, scope, input[scope], name);
  return freezeSnapshot({ origin: { scope, name }, status, invalidProfiles, ...layer });
}

export function resolveSubagentConfig(input: ResolveSubagentConfigInput): ResolvedSubagentConfig {
  const { globalConfigPath, projectConfigPath, global } = input;
  const project = input.projectTrusted ? input.project : undefined;
  // The same trusted layers feed defaults, hooks, diagnostics, and agent shadowing.
  const layers = [{ scope: "global" as const, decoded: global }, ...(project ? [{ scope: "project" as const, decoded: project }] : [])];
  let effective = BUILTIN_PROFILE_LAYER;
  let currentProfileSet: ResolvedProfileSetSelection = { scope: "builtin" };
  let nesting = Config.DEFAULT_SUBAGENT_NESTING_POLICY;
  for (const { scope, decoded } of layers) {
    effective = defaults(effective, scope, decoded);
    nesting = Config.mergeSubagentNesting(nesting, decoded.file.nesting);
    const name = decoded.file.defaultProfileSet;
    if (name !== undefined || decoded.invalidDefaultProfileSet)
      currentProfileSet = { scope, ...(name !== undefined && { name }), ...(decoded.invalidDefaultProfileSet && { invalid: true }) };
  }
  const forEvent = (event: Config.WorktreeHookEvent) =>
    Arr.flatMap(layers, ({ scope, decoded }) => Arr.map(decoded.file.hooks?.[event] ?? [], (hook): ConfiguredWorktreeHook => Object.assign({ scope }, hook)));
  return freezeSnapshot({
    globalConfigPath,
    projectConfigPath,
    currentProfileSet,
    nesting,
    writerWorkspaceMode: project?.file.writerWorkspaceMode ?? global.file.writerWorkspaceMode ?? Config.DEFAULT_WRITER_WORKSPACE_MODE,
    delegation: project?.file.delegation ?? global.file.delegation ?? Config.DEFAULT_DELEGATION_MODE,
    sessionHost: project?.file.sessionHost ?? global.file.sessionHost ?? Config.DEFAULT_SESSION_HOST,
    hooks: {
      WorktreeCreate: forEvent("WorktreeCreate"),
      WorktreeRemove: forEvent("WorktreeRemove"),
      invalidWorktreeCreate: Arr.flatMap(layers, ({ decoded }) => decoded.invalidWorktreeCreate),
    },
    ...effective,
    ...resolveCustomAgents(layers),
    diagnostics: Arr.flatMap(layers, ({ decoded }) => decoded.diagnostics),
  });
}
