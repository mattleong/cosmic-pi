import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import type { ResolvedProfileSetSelection, ResolvedSubagentConfig } from "../config/options.ts";
import * as Config from "../config/schema.ts";
import { BUILTIN_PROFILE_ROUTES } from "./definitions.ts";
import * as Profiles from "./model.ts";

const MAX_SESSION_PROFILE_REVISION = Number.MAX_SAFE_INTEGER;
export type SessionProfileBaseline = typeof SessionProfileBaselineSchema.Type;
export type SessionProfileOverrideSeed = typeof SessionProfileOverrideSeedInputSchema.Type;

export interface SessionProfileSnapshot extends SessionProfileOverrideSeed {
  readonly baseline: SessionProfileBaseline;
  readonly baseConfig: ResolvedSubagentConfig;
  readonly effectiveConfig: ResolvedSubagentConfig;
}

/** Whether the session runs `profile` differently from the set it is based on, so that route is saved in no set. The dashboard marks it `●` and the footer `*`. */
export const sessionProfileChanged = (snapshot: SessionProfileSnapshot, profile: Profiles.ProfileId): boolean => {
  const override = snapshot.overrides[profile];
  return override !== undefined && !Profiles.sameProfileRoute(override, snapshot.baseline.profiles[profile]);
};

export const sessionChangedProfiles = (snapshot: SessionProfileSnapshot): ReadonlyArray<Profiles.ProfileId> =>
  Arr.filter(Profiles.PROFILE_IDS, (profile) => sessionProfileChanged(snapshot, profile));

interface RevisionCheck {
  readonly expectedRevision: number;
}
export interface SessionProfilePatch extends RevisionCheck {
  readonly profile: Profiles.ProfileId;
  readonly route?: Profiles.ProfileRoute | undefined;
}
export type SessionProfileSetPatch = SessionProfileBaseline & RevisionCheck;
export type SessionNestingPatch = Pick<SessionProfileOverrideSeed, "nesting"> & RevisionCheck;
export type SessionDelegationPatch = Pick<SessionProfileOverrideSeed, "delegation"> & RevisionCheck;

export class SessionProfileConflictError extends Schema.TaggedError<SessionProfileConflictError, { readonly brand: unique symbol }>()(
  "SessionProfileConflictError",
  { expectedRevision: Schema.Finite, actualRevision: Schema.Finite, message: Schema.String },
) {}

/** The edit itself cannot be applied; refreshing and retrying the same edit won't help. */
export class SessionProfileInvalidError extends Schema.TaggedError<SessionProfileInvalidError, { readonly brand: unique symbol }>()(
  "SessionProfileInvalidError",
  { message: Schema.String },
) {}

export type SessionProfileEditError = SessionProfileConflictError | SessionProfileInvalidError;

const SessionProfileRevisionSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_SESSION_PROFILE_REVISION }));

const SessionProfileBaselineSchema = Schema.Struct({
  origin: Schema.Union([
    Schema.Struct({ scope: Schema.Literal("builtin") }),
    Schema.Struct({ scope: Schema.Literals(["global", "project"]), name: Schema.optional(Schema.String), invalid: Schema.optional(Schema.Boolean) }),
  ]),
  profiles: Schema.Struct(Profiles.mapProfileIds(() => Config.ProfileRouteSchema)),
  profileSources: Schema.Record(Schema.Literals(Profiles.PROFILE_IDS), Schema.Literals(Profiles.PROFILE_ROUTE_SOURCES)),
});

const SessionProfileOverrideSeedInputSchema = Schema.Struct({
  revision: SessionProfileRevisionSchema,
  overrides: Schema.Struct(Profiles.mapProfileIds(() => Schema.optionalKey(Config.ProfileRouteSchema))),
  nesting: Schema.optional(Config.SubagentNestingOverridesSchema),
  delegation: Schema.optional(Config.DelegationModeSchema),
  baseline: Schema.optional(SessionProfileBaselineSchema),
});

const cloneOrigin = (origin: ResolvedProfileSetSelection): ResolvedProfileSetSelection => {
  if (origin.scope === "builtin") return { scope: "builtin" };
  return { scope: origin.scope, ...(origin.name !== undefined && { name: origin.name }), ...(origin.invalid === true && { invalid: true }) };
};

const cloneBaseline = (baseline: SessionProfileBaseline): SessionProfileBaseline =>
  freezeSnapshot({
    origin: cloneOrigin(baseline.origin),
    profiles: Profiles.mapProfileIds((profile) => Profiles.cloneProfileRoute(baseline.profiles[profile])),
    profileSources: Profiles.mapProfileIds((profile) => baseline.profileSources[profile]),
  });

const baselineFromConfig = (config: ResolvedSubagentConfig): SessionProfileBaseline =>
  cloneBaseline({ origin: config.currentProfileSet, profiles: config.profiles, profileSources: config.profileSources });

const DETACHED_BASELINE_SOURCES = {
  builtin: ["builtin"],
  global: ["builtin", "global", "global-invalid"],
  project: ["builtin", "global", "project", "global-invalid", "project-invalid"],
} satisfies Readonly<Record<ResolvedProfileSetSelection["scope"], ReadonlyArray<Profiles.ProfileRouteSource>>>;

const validBaseline = (baseline: SessionProfileBaseline): boolean => {
  const { origin } = baseline;
  if (origin.scope !== "builtin" && (origin.name === undefined ? !origin.invalid : !Config.isProfileSetName(origin.name))) return false;
  const allowed: ReadonlyArray<Profiles.ProfileRouteSource> =
    origin.scope !== "builtin" && origin.invalid === true
      ? [origin.scope === "global" ? "global-invalid" : "project-invalid"]
      : DETACHED_BASELINE_SOURCES[origin.scope];
  return Arr.every(Profiles.PROFILE_IDS, (profile) => {
    const source = baseline.profileSources[profile];
    const route = baseline.profiles[profile];
    if (!allowed.includes(source)) return false;
    if (source === "global-invalid" || source === "project-invalid") return route.candidates.length === 0;
    if (source === "builtin") return Profiles.sameProfileRoute(route, BUILTIN_PROFILE_ROUTES[profile]);
    return true;
  });
};

export const emptySessionProfileOverrideSeed = (): SessionProfileOverrideSeed => freezeSnapshot({ revision: 0, overrides: {} });

export const cloneSessionProfileOverrideSeed = (seed: SessionProfileOverrideSeed): SessionProfileOverrideSeed => {
  const overrides: Partial<Record<Profiles.ProfileId, Profiles.ProfileRoute>> = {};
  for (const profile of Profiles.PROFILE_IDS) {
    const route = seed.overrides[profile];
    if (route) overrides[profile] = Profiles.cloneProfileRoute(route);
  }
  const revision = Number.isFinite(seed.revision) ? Math.min(MAX_SESSION_PROFILE_REVISION, Math.max(0, Math.floor(seed.revision))) : 0;
  return freezeSnapshot({
    revision,
    overrides,
    ...(seed.nesting !== undefined && { nesting: { ...seed.nesting } }),
    ...(seed.delegation !== undefined && { delegation: seed.delegation }),
    ...(seed.baseline !== undefined && { baseline: cloneBaseline(seed.baseline) }),
  });
};

const decodeSeedInput = decodeUnknownOrUndefined(SessionProfileOverrideSeedInputSchema, { onExcessProperty: "error" });

export const decodeSessionProfileOverrideSeed = Fn.flow(decodeSeedInput, (decoded): SessionProfileOverrideSeed | undefined => {
  if (!decoded || (decoded.baseline && !validBaseline(decoded.baseline))) return undefined;
  return cloneSessionProfileOverrideSeed(decoded);
});

/** A reload handoff decoded field by field: what still decodes, and what didn't. */
export interface SessionProfileRestore {
  readonly seed: SessionProfileOverrideSeed;
  readonly lost: {
    /** Nothing could be read, so every part fell back, failing closed. */
    readonly unreadable: boolean;
    /** Profiles whose saved route, an override or the baseline's, didn't decode, and whether it visibly admitted a writer. */
    readonly profiles: ReadonlyArray<{ readonly profile: Profiles.ProfileId; readonly from: "override" | "baseline"; readonly admittedWriter: boolean }>;
    readonly baseline: boolean;
    readonly delegation: boolean;
    readonly nesting: boolean;
  };
}

/** Session settings a restore reset, for the user's notice. */
export interface SessionProfileRestoreResets {
  /** Nothing could be read, so the configuration applies with writers read-only. */
  readonly unreadable: boolean;
  /** Profiles whose session route was dropped for the configuration's. */
  readonly routes: ReadonlyArray<Profiles.ProfileId>;
  /** Profiles kept read-only because the route they lost admitted no writer. */
  readonly readOnly: ReadonlyArray<Profiles.ProfileId>;
  readonly profileSet: boolean;
  readonly delegation: boolean;
  /** Invalid nesting limits were clamped, or took their most restrictive value. */
  readonly nesting: boolean;
}

const UnknownRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const decodeUnknownRecord = decodeUnknownOrUndefined(UnknownRecordSchema);
const decodeRevision = decodeUnknownOrUndefined(SessionProfileRevisionSchema);
const decodeDelegation = decodeUnknownOrUndefined(Config.DelegationModeSchema);
const decodeBaseline = Fn.flow(
  decodeUnknownOrUndefined(SessionProfileBaselineSchema, { onExcessProperty: "error" }),
  (baseline): SessionProfileBaseline | undefined => (baseline && validBaseline(baseline) ? cloneBaseline(baseline) : undefined),
);
const decodeCandidateList = decodeUnknownOrUndefined(Schema.Struct({ candidates: Schema.Array(Schema.Unknown) }));
const isWriterCandidate = Schema.is(Schema.Struct({ writeIntent: Schema.Literal("writer") }));

/** Reads only write intent from a route that no longer decodes. */
const admitsWriter = Fn.flow(decodeCandidateList, (route): boolean => Arr.some(route?.candidates ?? [], isWriterCandidate));

/**
 * Keeps each part of a reload handoff that still decodes. Nesting limits are safety controls, so invalid ones, or a seed too damaged to show them, take their
 * most restrictive values.
 */
export const decodeSessionProfileRestore = Fn.flow(decodeUnknownRecord, (fields): SessionProfileRestore => {
  const savedOverrides = decodeUnknownRecord(fields?.overrides);
  const savedBaselineProfiles = decodeUnknownRecord(decodeUnknownRecord(fields?.baseline)?.profiles);
  const baseline = decodeBaseline(fields?.baseline);
  const overrides: Partial<Record<Profiles.ProfileId, Profiles.ProfileRoute>> = {};
  const profiles: Array<SessionProfileRestore["lost"]["profiles"][number]> = [];
  for (const profile of Profiles.PROFILE_IDS) {
    if (savedOverrides && !Rec.has(savedOverrides, profile)) {
      if (!baseline) profiles.push({ profile, from: "baseline", admittedWriter: admitsWriter(savedBaselineProfiles?.[profile]) });
      continue;
    }
    const saved = savedOverrides?.[profile];
    const route = Config.decodeProfileRoute(saved);
    if (route) overrides[profile] = route;
    else profiles.push({ profile, from: "override", admittedWriter: admitsWriter(saved) });
  }
  const nestingDiagnostics: string[] = [];
  const nesting = fields && !Rec.has(fields, "nesting") ? undefined : Config.decodeDocumentNesting(fields?.nesting, "nesting", nestingDiagnostics);
  // An unknown key changes no limit.
  const nestingChanged = Arr.some(nestingDiagnostics, (path) => path !== "nesting.<unknown>");
  const delegation = decodeDelegation(fields?.delegation);
  return {
    seed: cloneSessionProfileOverrideSeed({ revision: decodeRevision(fields?.revision) ?? 0, overrides, nesting, delegation, baseline }),
    lost: {
      unreadable: fields === undefined,
      profiles,
      baseline: !baseline,
      delegation: fields?.delegation !== undefined && !delegation,
      nesting: nestingChanged,
    },
  };
});

export interface RestoredSessionProfile {
  readonly snapshot: SessionProfileSnapshot;
  /** Present when the restore reset anything. */
  readonly resets?: SessionProfileRestoreResets | undefined;
}

/**
 * Builds the restored snapshot over the current configuration. A lost route falls back to the configuration's, but stays read-only when the lost one admitted
 * no writer, so a reset never widens what the session let a profile do.
 */
export const restoredSessionProfileSnapshot = (baseConfig: ResolvedSubagentConfig, restore: SessionProfileRestore): RestoredSessionProfile => {
  const fallback = sessionProfileSnapshot(baseConfig, restore.seed);
  const overrides: Partial<Record<Profiles.ProfileId, Profiles.ProfileRoute>> = { ...fallback.overrides };
  const readOnly: Profiles.ProfileId[] = [];
  for (const { profile, admittedWriter } of restore.lost.profiles) {
    const { candidates } = fallback.effectiveConfig.profiles[profile];
    if (admittedWriter || !Arr.some(candidates, (candidate) => candidate.writeIntent === "writer")) continue;
    overrides[profile] = { candidates: Arr.map(candidates, (candidate) => ({ ...candidate, writeIntent: "read-only" })) };
    readOnly.push(profile);
  }
  const resets: SessionProfileRestoreResets = {
    unreadable: restore.lost.unreadable,
    routes: Arr.flatMap(restore.lost.profiles, ({ profile, from }) => (from === "override" ? [profile] : [])),
    readOnly,
    profileSet: restore.lost.baseline,
    delegation: restore.lost.delegation,
    nesting: restore.lost.nesting,
  };
  const changed = resets.routes.length || readOnly.length || resets.unreadable || resets.profileSet || resets.delegation || resets.nesting;
  return { snapshot: readOnly.length > 0 ? sessionProfileSnapshot(baseConfig, { ...restore.seed, overrides }) : fallback, ...(changed && { resets }) };
};

export const sessionProfileSnapshot = (
  baseConfig: ResolvedSubagentConfig,
  seed: SessionProfileOverrideSeed = emptySessionProfileOverrideSeed(),
): SessionProfileSnapshot => {
  const cloned = cloneSessionProfileOverrideSeed(seed);
  const { overrides, nesting, delegation, baseline = baselineFromConfig(baseConfig) } = cloned;
  return freezeSnapshot({
    ...cloned,
    baseline,
    baseConfig,
    effectiveConfig: {
      ...baseConfig,
      currentProfileSet: baseline.origin,
      profiles: Profiles.mapProfileIds((id) => overrides[id] ?? baseline.profiles[id]),
      profileSources: Profiles.mapProfileIds((id) => (overrides[id] ? "session" : baseline.profileSources[id])),
      nesting: Config.mergeSubagentNesting(baseConfig.nesting, nesting),
      delegation: delegation ?? baseConfig.delegation,
    },
  });
};

export const sessionProfileSeed = (snapshot: SessionProfileSnapshot): SessionProfileOverrideSeed => cloneSessionProfileOverrideSeed(snapshot);

export const conflict = (snapshot: SessionProfileSnapshot, expectedRevision: number, message: string): Effect.Effect<never, SessionProfileConflictError> =>
  Effect.fail(SessionProfileConflictError.make({ expectedRevision, actualRevision: snapshot.revision, message }));

const STALE_PROFILES = "Session profile settings changed while this page was open; refresh the profile workspace and try again.";
const STALE_SETTINGS = "Session subagent settings changed while this page was open; refresh and try again.";

const editSnapshot = (
  snapshot: SessionProfileSnapshot,
  expectedRevision: number,
  staleMessage: string,
  edit: () => Partial<SessionProfileOverrideSeed> | string | undefined,
): Effect.Effect<SessionProfileSnapshot, SessionProfileEditError> => {
  if (expectedRevision !== snapshot.revision) return conflict(snapshot, expectedRevision, staleMessage);
  const changes = edit();
  if (Predicate.isString(changes)) return Effect.fail(SessionProfileInvalidError.make({ message: changes }));
  if (changes === undefined) return Effect.succeed(snapshot);
  if (snapshot.revision >= MAX_SESSION_PROFILE_REVISION)
    return Effect.fail(
      SessionProfileInvalidError.make({
        message: `Session profile revision reached the exact-integer limit ${MAX_SESSION_PROFILE_REVISION}; restart the Pi session before making another change.`,
      }),
    );
  return Effect.succeed(sessionProfileSnapshot(snapshot.baseConfig, { ...snapshot, ...changes, revision: snapshot.revision + 1 }));
};

export const patchSessionProfileSnapshot = (
  snapshot: SessionProfileSnapshot,
  patch: SessionProfilePatch,
): Effect.Effect<SessionProfileSnapshot, SessionProfileEditError> =>
  editSnapshot(snapshot, patch.expectedRevision, STALE_PROFILES, () => {
    const route = patch.route === undefined ? undefined : Config.decodeProfileRoute(patch.route);
    if (!Profiles.isProfileId(patch.profile) || (patch.route !== undefined && !route)) return "The profile route is invalid and was not applied.";
    const current = snapshot.overrides[patch.profile];
    if (route === undefined ? current === undefined : current && Profiles.sameProfileRoute(current, route)) return undefined;
    const overrides = { ...snapshot.overrides };
    if (route === undefined) delete overrides[patch.profile];
    else overrides[patch.profile] = route;
    return { overrides };
  });

const sameOrigin = (left: ResolvedProfileSetSelection, right: ResolvedProfileSetSelection) =>
  left.scope === right.scope &&
  (left.scope === "builtin" || right.scope === "builtin" || (left.name === right.name && (left.invalid ?? false) === (right.invalid ?? false)));

export const sameSessionBaseline = (left: SessionProfileBaseline, right: SessionProfileBaseline) =>
  sameOrigin(left.origin, right.origin) &&
  Arr.every(
    Profiles.PROFILE_IDS,
    (id) => left.profileSources[id] === right.profileSources[id] && Profiles.sameProfileRoute(left.profiles[id], right.profiles[id]),
  );

export const replaceSessionProfileSnapshot = (
  snapshot: SessionProfileSnapshot,
  patch: SessionProfileSetPatch,
): Effect.Effect<SessionProfileSnapshot, SessionProfileEditError> =>
  editSnapshot(snapshot, patch.expectedRevision, STALE_PROFILES, () => {
    const baseline = decodeBaseline({ origin: patch.origin, profiles: patch.profiles, profileSources: patch.profileSources });
    if (!baseline) return "The replacement profile baseline has invalid routes or provenance and was not applied.";
    const unchanged = Rec.isEmptyReadonlyRecord<string, unknown>(snapshot.overrides) && sameSessionBaseline(snapshot.baseline, baseline);
    return unchanged ? undefined : { overrides: {}, baseline };
  });

export const patchSessionNestingSnapshot = (
  snapshot: SessionProfileSnapshot,
  patch: SessionNestingPatch,
): Effect.Effect<SessionProfileSnapshot, SessionProfileEditError> =>
  editSnapshot(snapshot, patch.expectedRevision, STALE_SETTINGS, () => {
    const decoded = patch.nesting === undefined ? undefined : Config.decodeSubagentNestingOverrides(patch.nesting);
    // An override without fields inherits the whole policy.
    const nesting = decoded && Rec.size<string, unknown>(decoded) > 0 ? decoded : undefined;
    if (patch.nesting !== undefined && !decoded) return "The nesting policy is invalid and was not applied.";
    return Arr.every(Rec.keys(Config.NESTING_BOUNDS), (id) => snapshot.nesting?.[id] === nesting?.[id]) ? undefined : { nesting };
  });

export const patchSessionDelegationSnapshot = (
  snapshot: SessionProfileSnapshot,
  patch: SessionDelegationPatch,
): Effect.Effect<SessionProfileSnapshot, SessionProfileEditError> =>
  editSnapshot(snapshot, patch.expectedRevision, STALE_SETTINGS, () => {
    if (patch.delegation !== undefined && !Config.isDelegationMode(patch.delegation)) return "The delegation mode is invalid and was not applied.";
    return snapshot.delegation === patch.delegation ? undefined : { delegation: patch.delegation };
  });
