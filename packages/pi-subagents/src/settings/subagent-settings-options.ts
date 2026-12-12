import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Schema from "effect/Schema";
import { settingsCommandMetadata } from "pi-cosmic-core/settings-completion";
import { DELEGATION_MODES, NESTING_BOUNDS, SESSION_HOSTS, WRITER_WORKSPACE_MODES, type SubagentNestingOverrides } from "../config/schema.ts";

export type NestingField = keyof SubagentNestingOverrides;

export const WORKSPACE = "writerWorkspace";
export const SESSION_HOST = "sessionHost";
export const DELEGATION = "delegation";
export const INHERIT = "inherit";

export const WORKSPACE_SETTING = {
  id: WORKSPACE,
  label: "Writer workspace",
  description: "Default for writers that don't set isolation. Saved for new sessions.",
  values: WRITER_WORKSPACE_MODES,
} as const;
export const HOST_SETTING = {
  id: SESSION_HOST,
  label: "Subagent sessions",
  description:
    "Enable Rex panes in Activity for interactive read-only sessions and live views of supervised writers. Headless disables panes for new runs. Rex panes require Pi to run inside Rex. Saved for new sessions.",
  values: SESSION_HOSTS,
} as const;

export const SCOPED_SETTINGS = {
  [DELEGATION]: {
    label: "Delegation",
    description:
      "How much the main agent delegates to subagents: normal leaves its prompt unchanged, encouraged prefers subagents, and orchestration delegates nearly all substantive work.",
    presets: DELEGATION_MODES,
    summary: (value: string) => value,
  },

  maxDirectChildren: {
    label: "Max children",
    description: "How many subagents one subagent may start at a time.",
    summary: (value: string) => `${value} children`,
    presets: ["4", "8", "12", "16", "32"],
  },
  maxDepth: {
    label: "Max depth",
    description: "How many levels of subagents may start further subagents.",
    summary: (value: string) => `depth ${value}`,
    presets: ["0", "1", "2", "3", "5", "8"],
  },
  maxActiveRuns: {
    label: "Max active",
    description: "How many subagents may run at once across the whole tree.",
    summary: (value: string) => `${value} active`,
    presets: ["4", "8", "16", "32", "64"],
  },
} as const;

export const SCOPED_SETTING_IDS = Rec.keys(SCOPED_SETTINGS);
export const NESTING_FIELD_IDS = Rec.keys(NESTING_BOUNDS);

export const isNestingField = Schema.is(Schema.Literals(NESTING_FIELD_IDS));

export const SCOPES = [
  { name: "session", description: "This session only" },
  { name: "global", description: "All new sessions" },
  { name: "project", description: "This trusted project" },
] as const;

/** Each setting's value in effect, as status's "In effect" section and help show it. */
export type SubagentSettingValues = Readonly<Record<typeof WORKSPACE | typeof SESSION_HOST | typeof DELEGATION | NestingField, string>>;

export const SUBAGENT_SETTING_DESCRIPTORS = Arr.map(
  [
    WORKSPACE_SETTING,
    HOST_SETTING,
    ...Arr.map(SCOPED_SETTING_IDS, (id) => {
      const { label, description, presets } = SCOPED_SETTINGS[id];
      return { id, label, description, values: [INHERIT, ...presets], ...(id !== DELEGATION && { openValues: true }) };
    }),
  ],
  (setting) => ({ ...setting, values: [...setting.values], currentValue: (config: SubagentSettingValues) => config[setting.id] }),
);

export const SUBAGENT_SETTINGS_COMMAND = settingsCommandMetadata("Delegation settings", SUBAGENT_SETTING_DESCRIPTORS, SCOPES);
