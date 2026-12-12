import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import { settingsCommandMetadata } from "pi-cosmic-core/settings-completion";
import {
  DELEGATION_MODES,
  NESTING_BOUNDS,
  SESSION_HOSTS,
  WRITER_WORKSPACE_MODES,
  type SubagentNestingOverrides,
} from "../config/schema.ts";

export type NestingField = keyof SubagentNestingOverrides;

export const WORKSPACE = "writerWorkspace";
export const WORKSPACE_LABEL = "Writer workspace";
export const SESSION_HOST = "sessionHost";
export const SESSION_HOST_LABEL = "Subagent sessions";
export const DELEGATION = "delegation";
export const DELEGATION_LABEL = "Delegation";
export const INHERIT = "inherit";

export const DELEGATION_DESCRIPTION =
  "How much the main agent delegates to subagents: normal leaves its prompt unchanged, encouraged prefers subagents, and orchestration delegates nearly all substantive work.";

export const NESTING_FIELDS = {
  maxDirectChildren: {
    label: "Max children",
    description: "How many subagents one subagent may start at a time.",
    ...NESTING_BOUNDS.maxDirectChildren,
    presets: ["4", "8", "12", "16", "32"],
  },
  maxDepth: {
    label: "Max depth",
    description: "How many levels of subagents may start further subagents.",
    ...NESTING_BOUNDS.maxDepth,
    presets: ["0", "1", "2", "3", "5", "8"],
  },
  maxActiveRuns: {
    label: "Max active",
    description: "How many subagents may run at once across the whole tree.",
    ...NESTING_BOUNDS.maxActiveRuns,
    presets: ["4", "8", "16", "32", "64"],
  },
} as const;

export const NESTING_FIELD_IDS = Rec.keys(NESTING_FIELDS);

export const isNestingField = Schema.is(Schema.Literals(NESTING_FIELD_IDS));

export const SCOPES = [
  { name: "session", description: "This session only" },
  { name: "global", description: "All new sessions" },
  { name: "project", description: "This trusted project" },
] as const;

/** Each setting's value in effect, as status's "In effect" section and help show it. */
export type SubagentSettingValues = Readonly<
  Record<typeof WORKSPACE | typeof SESSION_HOST | typeof DELEGATION | NestingField, string>
>;

export const WORKSPACE_DESCRIPTION =
  "Default for writers that don't set isolation. Saved for new sessions.";

export const SESSION_HOST_DESCRIPTION =
  "Enable Rex panes in Activity for interactive read-only sessions and live views of supervised writers. Headless disables panes for new runs. Rex panes require Pi to run inside Rex. Saved for new sessions.";

export const SCOPED_SETTINGS = {
  [DELEGATION]: {
    label: DELEGATION_LABEL,
    description: DELEGATION_DESCRIPTION,
    presets: DELEGATION_MODES,
  },
  ...NESTING_FIELDS,
};
export const SCOPED_SETTING_IDS = Rec.keys(SCOPED_SETTINGS);
const descriptor = <Id extends keyof SubagentSettingValues>(
  id: Id,
  label: string,
  description: string,
  values: readonly string[],
) => ({
  id,
  label,
  description,
  values: [...values],
  currentValue: (config: SubagentSettingValues) => config[id],
});

export const SUBAGENT_SETTING_DESCRIPTORS = [
  descriptor(WORKSPACE, WORKSPACE_LABEL, WORKSPACE_DESCRIPTION, WRITER_WORKSPACE_MODES),
  descriptor(SESSION_HOST, SESSION_HOST_LABEL, SESSION_HOST_DESCRIPTION, SESSION_HOSTS),
  ...Arr.map(SCOPED_SETTING_IDS, (id) => {
    const { label, description, presets } = SCOPED_SETTINGS[id];
    return {
      ...descriptor(id, label, description, [INHERIT, ...presets]),
      ...(id !== DELEGATION && { openValues: true }),
    };
  }),
];

export const SUBAGENT_SETTINGS_COMMAND = settingsCommandMetadata(
  "Delegation settings",
  SUBAGENT_SETTING_DESCRIPTORS,
  SCOPES,
);
