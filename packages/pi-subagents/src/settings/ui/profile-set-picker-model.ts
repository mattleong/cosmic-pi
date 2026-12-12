import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import { PROFILE_IDS, type ProfileRouteSource } from "../../profiles/model.ts";
import type { SubagentConfigScope } from "../../config/store.ts";
import { resolvedSet, SCOPE_LABELS, type ProfileSettingsInspection, type PersistentProfileSetRef } from "../profile-route-editor.ts";
import { countLabel } from "pi-cosmic-core/display";
import { joinInline } from "pi-cosmic-ui/manager";

type SavedEntry = ReturnType<typeof savedEntry>;
interface LibraryEntry {
  readonly key: string;
  readonly scope: SubagentConfigScope;
  readonly label: string;
  readonly description: string;
}
export type ProfileSetPickerEntry =
  | SavedEntry
  | (LibraryEntry & ({ readonly kind: "invalid-default"; readonly scopeDefault: true } | { readonly kind: "scope-note" }));

/** Where a profile a set doesn't declare comes from, such as `built-in` or `from Global`. */
export const profileSourceLabel = (source: ProfileRouteSource): string => {
  const scope = Fn.pipe(source, Str.replace("-invalid", ""));
  return scope === "builtin" ? "built-in" : scope === "global" || scope === "project" ? `from ${SCOPE_LABELS[scope]}` : `from ${scope}`;
};

/** Whether a set of `scope` declares the profile itself, validly or not. */
export const ownSource = (scope: SubagentConfigScope, source: ProfileRouteSource): boolean => source === scope || source === `${scope}-invalid`;

/** What a set holds: `all built-in`, `2 profiles set here, rest built-in`, or `all profiles set`. */
const setContents = (scope: SubagentConfigScope, sources: ReadonlyArray<ProfileRouteSource>): string => {
  const inherited = Arr.dedupe(Arr.filterMap(sources, (source) => (ownSource(scope, source) ? Result.failVoid : Result.succeed(profileSourceLabel(source)))));
  const own = Arr.filter(sources, (source) => ownSource(scope, source)).length;
  const rest = inherited.length === 1 ? (inherited[0] ?? "inherited") : "inherited";
  if (own === 0) return `all ${rest}`;
  if (inherited.length === 0) return "all profiles set here";
  return `${countLabel(own, "profile")} set here, rest ${rest}`;
};

const savedEntry = (inspection: ProfileSettingsInspection, scope: SubagentConfigScope, name: string) => {
  const { profileSources, profiles, invalidProfiles, status, origin: ref } = resolvedSet(inspection, { scope, name });
  const scopeDefault = inspection[scope]?.file.defaultProfileSet === name;
  const origin = inspection.session.baseline.origin;
  const inUse = origin.scope === scope && origin.name === name;
  const repairable = status === "invalid-routes";
  const preview = Arr.map(PROFILE_IDS, (id) => {
    const { candidates } = profiles[id];
    return {
      id,
      source: profileSources[id],
      status: invalidProfiles.includes(id) ? "invalid" : candidates.length ? "configured" : "disabled",
      candidates,
    } as const;
  });
  const description = joinInline([
    scopeDefault && "default for new sessions",
    inUse && "in use",
    status === "resolved"
      ? setContents(
          scope,
          Arr.map(preview, (item) => item.source),
        )
      : repairable
        ? `${countLabel(invalidProfiles.length, "invalid profile")}, fix before use`
        : "invalid structure, delete and create a new set",
  ]);
  return {
    kind: "set",
    key: `${scope}:${name}`,
    scope,
    ref,
    scopeDefault,
    inUse,
    invalid: status !== "resolved",
    repairable,
    preview,
    label: name,
    description,
  } as const;
};

const scopeEntries = (inspection: ProfileSettingsInspection, scope: SubagentConfigScope): ReadonlyArray<ProfileSetPickerEntry> => {
  const decoded = inspection[scope];
  if (!decoded) return [];
  const names = new Set([
    ...Rec.keys(decoded.file.profileSets ?? {}),
    ...decoded.invalidProfileSets,
    ...(decoded.file.defaultProfileSet ? [decoded.file.defaultProfileSet] : []),
  ]);
  const sorted = Arr.sort([...names], (left: string, right: string) => Fn.pipe(left, Str.localeCompare(right)));
  const sets = Arr.map(sorted, (name) => savedEntry(inspection, scope, name));
  return decoded.invalidDefaultProfileSet && decoded.file.defaultProfileSet === undefined
    ? [
        {
          kind: "invalid-default",
          key: `${scope}/invalid-default`,
          scope,
          scopeDefault: true,
          label: "Invalid default setting",
          description: `Clear the invalid ${SCOPE_LABELS[scope]} default setting`,
        },
        ...sets,
      ]
    : sets;
};

export const profileSetPickerEntries = (inspection: ProfileSettingsInspection, projectTrusted: boolean): ReadonlyArray<ProfileSetPickerEntry> =>
  Arr.flatMap(["project", "global"] as const, (scope): ReadonlyArray<ProfileSetPickerEntry> => {
    if (scope === "project" && !projectTrusted)
      return [
        {
          kind: "scope-note",
          key: "project:locked",
          scope,
          label: "Project sets unavailable",
          description: "Trust this project to view or edit its saved profile sets",
        },
      ];
    const sets = scopeEntries(inspection, scope);
    return sets.length
      ? sets
      : [
          {
            kind: "scope-note",
            key: `${scope}:empty`,
            scope,
            label: `No ${Str.toLowerCase(SCOPE_LABELS[scope])} sets saved`,
            description: "Save the current session here to add one",
          },
        ];
  });

/** A saved set, or a repair row for an invalid default: the entries a reader can select. */
export type SelectableProfileSetEntry = Exclude<ProfileSetPickerEntry, { readonly kind: "scope-note" }>;

export const isSelectableProfileSetEntry = (entry: ProfileSetPickerEntry): entry is SelectableProfileSetEntry => entry.kind !== "scope-note";

/** The default set, else the first, among selectable `entries`. */
export const initialProfileSetPickerIndex = (entries: ReadonlyArray<SelectableProfileSetEntry>) =>
  Option.getOrElse(
    Arr.findFirstIndex(entries, (entry) => entry.scopeDefault),
    () => 0,
  );

export const qualifiedProfileSetLabel = (ref: PersistentProfileSetRef): string => `${SCOPE_LABELS[ref.scope]}/${ref.name}`;
