import * as Rec from "effect/Record";
import type { JsonValue } from "pi-cosmic-core";
import { findOrUndefined } from "pi-cosmic-core/array";

// Write intent is a boundary, so it, like fast mode, stays with the route; a launch chooses only
// its model and context.
const DISALLOWED_LAUNCH_OVERRIDE_FIELDS = [
  "execution",
  "writeIntent",
  "openaiFastMode",
  "effort",
  "backend",
  "routeContinuation",
  "supersedes",
] as const;

type DisallowedLaunchOverrideField = (typeof DISALLOWED_LAUNCH_OVERRIDE_FIELDS)[number];

type LaunchSpecFields = Readonly<
  { task?: JsonValue } & Partial<Record<DisallowedLaunchOverrideField, JsonValue>>
>;

export const firstDisallowedLaunchOverride = (
  value: LaunchSpecFields,
): DisallowedLaunchOverrideField | undefined =>
  findOrUndefined(DISALLOWED_LAUNCH_OVERRIDE_FIELDS, (field) =>
    Rec.has<string, unknown>(value, field),
  );

export const disallowedLaunchOverrideMessage = (
  field: DisallowedLaunchOverrideField,
  target = "agent_start",
): string =>
  `[launch_override_not_allowed] ${target} does not accept ${field}. Write intent and openaiFastMode come from the selected profile-set route or agent; pick a profile or agent with the access you need. A launch may set only its model, as model: { model, effort }, and context.`;
