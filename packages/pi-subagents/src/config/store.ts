import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import { JsonDocumentStore, type JsonObject } from "pi-cosmic-core/platform/json-document";
import { configDocumentErrorFactory } from "pi-cosmic-core/config/document-ops";
import { isProfileId, PROFILE_IDS, type DeclaredProfileRoute, type ProfileId, type ProfileRoute } from "../profiles/model.ts";
import { resolveSubagentConfig, type ResolvedSubagentConfig } from "./options.ts";
import { candidateJson, captureRestoreDeclaration, isRecord, routeJson, stableJson } from "./profile-restore.ts";
import * as Config from "./schema.ts";

export class SubagentConfigStoreError extends Schema.TaggedError<SubagentConfigStoreError, { readonly brand: unique symbol }>()("SubagentConfigStoreError", {
  operation: Schema.String,
  path: Schema.String,
  message: Schema.String,
}) {}

/** The document changed after the caller inspected it; the caller may refresh and retry. */
export class SubagentConfigConflictError extends Schema.TaggedError<SubagentConfigConflictError, { readonly brand: unique symbol }>()(
  "SubagentConfigConflictError",
  { path: Schema.String, message: Schema.String },
) {}

export interface SubagentConfigInspection {
  readonly config: ResolvedSubagentConfig;
  readonly globalDocument?: JsonObject | undefined;
  readonly projectDocument?: JsonObject | undefined;
  readonly global: Config.DecodedSubagentConfig;
  readonly project?: Config.DecodedSubagentConfig | undefined;
}

export type SubagentConfigScope = "global" | "project";

interface SubagentConfigPatchBase {
  readonly scope: SubagentConfigScope;
  readonly expectedExists: boolean;
  readonly expectedDocument?: JsonObject | undefined;
  readonly projectTrusted: boolean;
}

export interface SubagentProfilePatch extends SubagentConfigPatchBase {
  readonly profileSet: string;
  readonly profile: ProfileId;
  readonly route?: DeclaredProfileRoute | undefined;
}

export interface SubagentProfileRestorePatch extends SubagentConfigPatchBase {
  readonly profileSet: string;
  readonly profile: ProfileId;
  readonly declaration?: JsonObject[string] | undefined;
}

type SettingPatch<Key extends keyof Config.DecodedSubagentConfig["file"]> = SubagentConfigPatchBase & Pick<Config.DecodedSubagentConfig["file"], Key>;
export type SubagentDefaultProfileSetPatch = SettingPatch<"defaultProfileSet">;

export interface SubagentCreateProfileSetFromSnapshotPatch extends SubagentConfigPatchBase {
  readonly profileSet: string;
  readonly profiles: Readonly<Record<ProfileId, ProfileRoute>>;
}

export interface SubagentCopyProfileSetPatch extends SubagentConfigPatchBase {
  readonly sourceProfileSet: string;
  readonly profileSet: string;
}

export interface SubagentRenameProfileSetPatch extends SubagentConfigPatchBase {
  readonly profileSet: string;
  readonly nextProfileSet: string;
}

export interface SubagentDeleteProfileSetPatch extends SubagentConfigPatchBase {
  readonly profileSet: string;
}

export type SubagentNestingPatch = SettingPatch<"nesting">;
export type SubagentDelegationPatch = SettingPatch<"delegation">;

type ConfigRead<A> = (cwd: string, agentDirectory: string, projectTrusted: boolean) => Effect.Effect<A, SubagentConfigStoreError>;

type ConfigPatch<Patch, A = void> = (
  cwd: string,
  agentDirectory: string,
  patch: Patch,
) => Effect.Effect<A, SubagentConfigStoreError | SubagentConfigConflictError>;

export interface SubagentConfigStoreContract {
  readonly load: ConfigRead<ResolvedSubagentConfig>;
  readonly inspect: ConfigRead<SubagentConfigInspection>;
  readonly patchProfile: ConfigPatch<SubagentProfilePatch, JsonObject>;
  readonly restoreProfileDeclaration: ConfigPatch<SubagentProfileRestorePatch, JsonObject>;
  readonly patchDefaultProfileSet: ConfigPatch<SubagentDefaultProfileSetPatch>;
  readonly createProfileSetFromSnapshot: ConfigPatch<SubagentCreateProfileSetFromSnapshotPatch>;
  readonly copyProfileSet: ConfigPatch<SubagentCopyProfileSetPatch>;
  readonly renameProfileSet: ConfigPatch<SubagentRenameProfileSetPatch>;
  readonly deleteProfileSet: ConfigPatch<SubagentDeleteProfileSetPatch>;
  readonly patchWriterWorkspace: ConfigPatch<SettingPatch<"writerWorkspaceMode">>;
  readonly patchNesting: ConfigPatch<SubagentNestingPatch>;
  readonly patchDelegation: ConfigPatch<SubagentDelegationPatch>;
  readonly patchSessionHost: ConfigPatch<SettingPatch<"sessionHost">>;
}

export class SubagentConfigStore extends Context.Service<SubagentConfigStore, SubagentConfigStoreContract>()("pi-subagents/config/store/SubagentConfigStore") {}

const storeError = configDocumentErrorFactory(SubagentConfigStoreError, "Subagents");

const configError = (operation: string, path: string, message: string) => SubagentConfigStoreError.make({ operation, path, message });

const unsupportedVersionError = (path: string) =>
  configError("activate", path, `Subagents configuration must declare version ${Config.SUBAGENT_CONFIG_VERSION} and use that version's route contract.`);

const mutationError = (path: string, message: string) => configError("update", path, message);

const conflictError = (path: string) =>
  SubagentConfigConflictError.make({ path, message: "Subagents settings changed on disk; reopen /subagents profiles and try again." });

const trustError = (path: string) => mutationError(path, "Project subagent settings require a trusted project.");

/** Only an unsupported version fails activation; invalid fields degrade with diagnostics. */
const decodeDocument = (raw: JsonObject, scope: SubagentConfigScope, path: string): Effect.Effect<Config.DecodedSubagentConfig, SubagentConfigStoreError> => {
  const decoded = Config.subagentConfigDecoder(scope)(raw);
  return decoded.unsupportedVersion ? Effect.fail(unsupportedVersionError(path)) : Effect.succeed(decoded);
};

const withEntry = (container: JsonObject[string] | undefined, key: string, value: JsonObject[string] | undefined): JsonObject => {
  const next = isRecord(container) ? { ...container } : {};
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
};

const currentProfileSets = (document: JsonObject): JsonObject => (isRecord(document.profileSets) ? document.profileSets : {});

// Document edits are pure: either a proposed document or the reason the write was rejected.
// The serialized write owns validation of the precondition, path and typed failure.
type ApplyPatch<Patch> = (current: JsonObject, patch: Patch) => JsonObject | string;
const INVALID_NAME = "Invalid profile-set name.";
const MISSING_SET = "The selected profile set does not exist.";
const DUPLICATE_SET = "A profile set with that name exists.";

const editProfile =
  <P extends SubagentProfilePatch | SubagentProfileRestorePatch>(
    restore: boolean,
    declaration: (patch: P) => { readonly declaration?: JsonObject[string] | undefined } | string,
  ): ApplyPatch<P> =>
  (current, patch) => {
    const { profileSet, profile } = patch;
    if (!Config.isProfileSetName(profileSet) || !isProfileId(profile)) return restore ? "Invalid profile restore target." : "Invalid profile target.";
    const edit = declaration(patch);
    if (Predicate.isString(edit)) return edit;
    const sets = { ...currentProfileSets(current) };
    const set = sets[profileSet];
    if (!Rec.has(sets, profileSet) || !isRecord(set)) return !restore && edit.declaration === undefined ? current : MISSING_SET;
    if (restore && Rec.has<string, unknown>(set, "profiles") && !isRecord(set.profiles)) return "The selected profiles container is invalid.";
    sets[profileSet] = { ...(restore && set), profiles: withEntry(set.profiles, profile, edit.declaration) };
    return { ...current, profileSets: sets };
  };

const applyProfilePatch = editProfile<SubagentProfilePatch>(false, ({ route }) => {
  if (route === undefined) return {};
  const decoded = Config.decodeDeclaredProfileRoute(route);
  return decoded ? { declaration: routeJson(decoded) } : "Invalid profile route.";
});

const applyProfileRestore = editProfile<SubagentProfileRestorePatch>(
  true,
  ({ declaration }) => captureRestoreDeclaration(declaration) ?? "The opening profile declaration cannot be restored safely.",
);

const applyDefaultProfileSetPatch: ApplyPatch<SubagentDefaultProfileSetPatch> = (current, { defaultProfileSet: name }) => {
  if (name !== undefined) {
    if (!Config.isProfileSetName(name)) return INVALID_NAME;
    const sets = currentProfileSets(current);
    if (!Rec.has<string, unknown>(sets, name) || !isRecord(sets[name])) return MISSING_SET;
    const decoded = Config.subagentConfigDecoder("update")(current);
    if (!decoded.file.profileSets?.[name]) return "The selected profile set is structurally invalid.";
    if (decoded.invalidProfileSetRoutes[name]) return "The selected profile set contains an invalid profile route.";
  }
  return withEntry(current, "defaultProfileSet", name);
};

const insertProfileSet = (current: JsonObject, name: string, value: JsonObject | string) => {
  const sets = { ...currentProfileSets(current) };
  if (Rec.has(sets, name)) return DUPLICATE_SET;
  if (Predicate.isString(value)) return value;
  if (Rec.size(sets) >= Config.MAX_PROFILE_SETS) return `A document may contain at most ${Config.MAX_PROFILE_SETS} profile sets.`;
  sets[name] = value;
  return { ...current, profileSets: sets };
};

const applyCreateProfileSetFromSnapshot: ApplyPatch<SubagentCreateProfileSetFromSnapshotPatch> = (current, { profileSet, profiles: routes }) => {
  if (!Config.isProfileSetName(profileSet)) return INVALID_NAME;
  const keys = Rec.keys(routes);
  if (keys.length !== PROFILE_IDS.length || !Arr.every(keys, isProfileId)) return "A session snapshot must contain each profile exactly once.";
  const profiles: JsonObject = {};
  for (const profile of PROFILE_IDS) {
    const route = Config.decodeProfileRoute(routes[profile]);
    if (!route) return "The session snapshot contains an invalid profile route.";
    profiles[profile] = route.candidates.length ? Arr.map(route.candidates, candidateJson) : "disabled";
  }
  return insertProfileSet(current, profileSet, { profiles });
};

const applyCopyProfileSet: ApplyPatch<SubagentCopyProfileSetPatch> = (current, { sourceProfileSet, profileSet }) => {
  if (!Config.isProfileSetName(sourceProfileSet) || !Config.isProfileSetName(profileSet)) return INVALID_NAME;
  const source = currentProfileSets(current)[sourceProfileSet];
  return insertProfileSet(current, profileSet, isRecord(source) ? structuredClone(source) : "The source profile set does not exist.");
};

const applyRenameProfileSet: ApplyPatch<SubagentRenameProfileSetPatch> = (current, { profileSet, nextProfileSet }) => {
  if (!Config.isProfileSetName(profileSet) || !Config.isProfileSetName(nextProfileSet)) return INVALID_NAME;
  const sets = { ...currentProfileSets(current) };
  const source = sets[profileSet];
  if (!isRecord(source)) return MISSING_SET;
  if (profileSet === nextProfileSet) return current;
  if (Rec.has(sets, nextProfileSet)) return DUPLICATE_SET;
  delete sets[profileSet];
  sets[nextProfileSet] = source;
  return { ...current, profileSets: sets, ...(current.defaultProfileSet === profileSet && { defaultProfileSet: nextProfileSet }) };
};

const applyDeleteProfileSet: ApplyPatch<SubagentDeleteProfileSetPatch> = (current, { profileSet }) => {
  if (!Config.isProfileSetName(profileSet)) return INVALID_NAME;
  if (current.defaultProfileSet === profileSet) return "Choose another default profile set or inherit before deleting it.";
  const sets = currentProfileSets(current);
  if (!Rec.has<string, unknown>(sets, profileSet)) return current;
  const remaining = withEntry(sets, profileSet, undefined);
  return withEntry(current, "profileSets", Rec.isEmptyReadonlyRecord(remaining) ? undefined : remaining);
};

const applyNestingPatch: ApplyPatch<SubagentNestingPatch> = (current, patch) => {
  const nesting = patch.nesting === undefined ? undefined : Config.decodeSubagentNestingOverrides(patch.nesting);
  if (patch.nesting !== undefined && !nesting) return "Invalid nesting policy.";
  return withEntry(current, "nesting", nesting && Rec.size<string, unknown>(nesting) > 0 ? { ...nesting } : undefined);
};

const choicePatch =
  <K extends "writerWorkspaceMode" | "sessionHost" | "delegation">(key: K, valid: (value: string) => boolean, label: string): ApplyPatch<SettingPatch<K>> =>
  (current, patch) => {
    const value = patch[key];
    return value !== undefined && !valid(value) ? `Invalid ${label}.` : withEntry(current, key, value);
  };

export const subagentConfigStoreLayer = Layer.effect(
  SubagentConfigStore,
  Effect.gen(function* () {
    const documents = yield* JsonDocumentStore;
    const path = yield* Path.Path;
    const paths = (cwd: string, agentDirectory: string) => ({
      global: path.join(agentDirectory, Config.SUBAGENT_CONFIG_BASENAME),
      project: path.join(cwd, CONFIG_DIR_NAME, Config.SUBAGENT_CONFIG_BASENAME),
    });

    const inspect = Effect.fn("SubagentConfigStore.inspect")(function* (cwd: string, agentDirectory: string, projectTrusted: boolean) {
      const locations = paths(cwd, agentDirectory);
      const read = (target: string) => documents.readObject(target).pipe(Effect.mapError(storeError("read", target)));
      const globalRaw = yield* read(locations.global);
      const projectRaw = projectTrusted ? yield* read(locations.project) : undefined;
      const global = yield* decodeDocument(globalRaw ?? { version: Config.SUBAGENT_CONFIG_VERSION }, "global", locations.global);
      const project = projectRaw === undefined ? undefined : yield* decodeDocument(projectRaw, "project", locations.project);
      return {
        config: resolveSubagentConfig({ globalConfigPath: locations.global, projectConfigPath: locations.project, projectTrusted, global, project }),
        ...(globalRaw !== undefined && { globalDocument: globalRaw }),
        ...(projectRaw !== undefined && { projectDocument: projectRaw }),
        global,
        ...(project !== undefined && { project }),
      };
    });

    const patchWithReceipt = <Patch extends SubagentConfigPatchBase>(apply: ApplyPatch<Patch>): ConfigPatch<Patch, JsonObject> =>
      Effect.fn("SubagentConfigStore.patch")(function* (cwd: string, agentDirectory: string, patch: Patch) {
        const locations = paths(cwd, agentDirectory);
        const target = patch.scope === "global" ? locations.global : locations.project;
        if (patch.scope === "project" && !patch.projectTrusted) return yield* trustError(target);
        return yield* documents
          .modifyObject(target, (current) =>
            Effect.gen(function* () {
              const currentExists = yield* documents.exists(target);
              const currentIsEmpty = Rec.isEmptyReadonlyRecord(current);
              if (currentExists !== patch.expectedExists || (patch.expectedExists && stableJson(current) !== stableJson(patch.expectedDocument ?? {})))
                return yield* conflictError(target);
              if (!currentIsEmpty && !Config.isSupportedConfigVersion(current.version)) return yield* unsupportedVersionError(target);
              const base = currentIsEmpty ? { version: Config.SUBAGENT_CONFIG_VERSION } : current;
              const next = apply(base, patch);
              if (Predicate.isString(next)) return yield* mutationError(target, next);
              return stableJson(next) === stableJson(currentExists ? current : base)
                ? { value: structuredClone(current), document: current, write: false }
                : { value: structuredClone(next), document: next };
            }),
          )
          .pipe(Effect.catchTag("JsonDocumentError", () => Effect.fail(storeError("update", target)())));
      });

    const patchVoid = <Patch extends SubagentConfigPatchBase>(apply: ApplyPatch<Patch>): ConfigPatch<Patch> => Fn.flow(patchWithReceipt(apply), Effect.asVoid);

    return SubagentConfigStore.of({
      load: (cwd, agentDirectory, projectTrusted) => inspect(cwd, agentDirectory, projectTrusted).pipe(Effect.map((result) => result.config)),
      inspect,
      patchProfile: patchWithReceipt(applyProfilePatch),
      restoreProfileDeclaration: patchWithReceipt(applyProfileRestore),
      patchDefaultProfileSet: patchVoid(applyDefaultProfileSetPatch),
      createProfileSetFromSnapshot: patchVoid(applyCreateProfileSetFromSnapshot),
      copyProfileSet: patchVoid(applyCopyProfileSet),
      renameProfileSet: patchVoid(applyRenameProfileSet),
      deleteProfileSet: patchVoid(applyDeleteProfileSet),
      patchWriterWorkspace: patchVoid(choicePatch("writerWorkspaceMode", Config.isWriterWorkspaceMode, "writer workspace mode")),
      patchNesting: patchVoid(applyNestingPatch),
      patchDelegation: patchVoid(choicePatch("delegation", Config.isDelegationMode, "delegation mode")),
      patchSessionHost: patchVoid(choicePatch("sessionHost", Config.isSessionHost, "session host")),
    });
  }),
);
