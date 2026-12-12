import { INHERIT, inheritChoice, SCOPES, sessionValue, TASK_SETTING_DESCRIPTORS, TASK_SETTINGS_COMMAND } from "./task-settings-options.ts";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { findOrUndefined } from "pi-cosmic-core/array";
import { isProjectTrusted } from "pi-cosmic-core/host-session";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { type ExtensionSubcommand } from "pi-cosmic-core/host-command";
import { settingsStatusText, settingsSubcommand, withInvocationAuthority, type SettingsCommandOwner } from "pi-cosmic-ui/boundary/host-settings-command";
import { OwnedSurfaceOutcome } from "pi-cosmic-ui/boundary/host-surface";
import { DEFAULT_BACKGROUND_TASK_CONFIG, type BackgroundTaskConfig, type BackgroundTaskSettingId, type BackgroundTaskSettingValue } from "../config/schema.ts";
import { inheritChoiceValues, settingInherited, settingOnOff, type SettingsSurfaceItem } from "pi-cosmic-ui/manager/settings-surface";
import { joinInline } from "pi-cosmic-ui/manager";
import { BackgroundTaskConfigError, type BackgroundTaskSettingsLocation } from "../config/store.ts";
import { BACKGROUND_TASK_SETTINGS, formatSettingValue, type BackgroundTaskSetting } from "../config/options.ts";
import { saveFailureMessage } from "./save-failure.ts";

export interface TaskSettingsActions {
  readonly captureAuthority: () => () => boolean;
  readonly config: () => BackgroundTaskConfig | undefined;
  readonly read: (location: BackgroundTaskSettingsLocation) => Promise<Partial<BackgroundTaskConfig>>;
  readonly write: <Id extends BackgroundTaskSettingId>(
    location: BackgroundTaskSettingsLocation,
    id: Id,
    value: BackgroundTaskSettingValue<Id> | undefined,
  ) => Promise<void>;
}

type TaskSettingsScope = (typeof SCOPES)[number]["name"];

const isConfigError = Schema.is(BackgroundTaskConfigError);
const UNTRUSTED = "Trust this project before changing its background tasks settings";

type ScopeFile =
  | { readonly scope: TaskSettingsScope; readonly own: Partial<BackgroundTaskConfig> }
  | { readonly scope: TaskSettingsScope; readonly problem: string };

const scopeOf = (scope: string | undefined): TaskSettingsScope => (scope === "project" ? "project" : "global");
const rowKey = (scope: TaskSettingsScope, id: string) => `${scope}:${id}`;

const SCOPE_DESCRIPTIONS = {
  global: "Background tasks settings for every project. Changes apply after /reload.",
  project: "Background tasks settings for this trusted project, which win over global ones. Changes apply after /reload.",
} as const satisfies Record<TaskSettingsScope, string>;

// A group row has one line, so its summary names each value as briefly as it stays clear.
const SETTING_SUMMARIES = {
  enabled: (value) => value,
  maxRunning: (value) => `${value} running`,
  maxRetained: (value) => `${value} kept`,
  logBufferBytesPerTask: (value) => `${value} per task`,
  totalLogBufferBytes: (value) => `${value} total`,
  stopGraceMs: (value) => `${value} grace`,
  maxWaitSeconds: (value) => `${value} wait`,
  showFooterStatus: (value) => `footer ${value}`,
  shellPath: (value) => `shell ${value}`,
} as const satisfies Record<BackgroundTaskSettingId, (value: string) => string>;

// Every summary leads with these values in effect; a scope's own other values follow them.
const SUMMARY_LEAD: ReadonlyArray<BackgroundTaskSettingId> = ["enabled", "maxRunning", "logBufferBytesPerTask"];

/** How a setting row's description names the value this session started with. */
const sessionValueSentence = (setting: BackgroundTaskSetting, value: string) =>
  setting.kind === "switch"
    ? `${Str.capitalize(value)} in this session.`
    : // A no-break space keeps a value such as `1 MB` on one line when the description wraps.
      `This session uses ${Fn.pipe(value, Str.replaceAll(" ", "\u00a0"))}.`;

const settingDescriptor = (id: string) => findOrUndefined(BACKGROUND_TASK_SETTINGS, (entry) => entry.id === id);

export function taskSettingsSubcommand(actions: TaskSettingsActions): ExtensionSubcommand {
  return withInvocationAuthority(actions.captureAuthority, (isCurrent, owner) => createTaskSettingsSubcommand(actions, isCurrent, owner));
}

function createTaskSettingsSubcommand(actions: TaskSettingsActions, isCurrent: () => boolean, owner: SettingsCommandOwner): ExtensionSubcommand {
  // Each scope's own values as the list shows them, such as `16` or `inherit`, kept current by
  // every save so inherited labels and summaries derive from the latest values.
  const known = new Map<string, string>();
  // Only the picker reads every scope, so only it can name what an inherited value resolves to.
  let scopesRead = false;

  // Derive each row on demand: a global save also changes what project inheritance means.
  const values = (scope: TaskSettingsScope, setting: BackgroundTaskSetting) => {
    const ownValue = (key: TaskSettingsScope) => {
      const own = known.get(rowKey(key, setting.id));
      return own === undefined || inheritChoice(own) === INHERIT ? undefined : own;
    };
    const own = ownValue(scope);
    const inherited = (scope === "project" ? ownValue("global") : undefined) ?? sessionValue(DEFAULT_BACKGROUND_TASK_CONFIG, setting);
    const inherit = settingInherited(inherited);
    return { own, effective: own ?? inherited, inherit, currentValue: own ?? inherit };
  };

  const pickerItems = (config: BackgroundTaskConfig, files: ReadonlyArray<ScopeFile>): SettingsSurfaceItem[] => {
    scopesRead = true;
    for (const file of files) {
      if (!("own" in file)) continue;
      for (const setting of BACKGROUND_TASK_SETTINGS) {
        const stored = file.own[setting.id];
        known.set(rowKey(file.scope, setting.id), stored === undefined ? INHERIT : formatSettingValue(setting.kind, stored));
      }
    }
    // Derived when its group opens and again whenever a save settles, so a project row names the
    // global value saved last, even if that save landed after the group opened.
    // The group already says changes apply after /reload; a row doesn't repeat it.
    const settingRow = (scope: TaskSettingsScope, setting: BackgroundTaskSetting): SettingsSurfaceItem => {
      const { inherit, currentValue } = values(scope, setting);
      const { id, label } = setting;
      const description = `${setting.description} ${sessionValueSentence(setting, sessionValue(config, setting))}`;
      const row = { id: rowKey(scope, id), label, description, currentValue };
      // A path has no choices, so name the command that sets it with its argument kept together.
      return setting.values.length
        ? { ...row, values: inheritChoiceValues(inherit, setting.values, currentValue) }
        : { ...row, description: `${description} Set it with /tasks settings ${scope === "project" ? "project " : ""}${id}\u00a0<path>.` };
    };
    // A scope's value: the values in effect that matter most, then the others it sets itself, such
    // as `on · 16 running · 1 MB per task · 5s grace`.
    const summary = (scope: TaskSettingsScope) => () => {
      const lead: string[] = [],
        others: string[] = [];
      for (const setting of BACKGROUND_TASK_SETTINGS) {
        const { id } = setting;
        const { own, effective } = values(scope, setting);
        // A disabled scope reads just `off`: no other value matters while tasks can't start.
        if (id === "enabled" && effective === settingOnOff(false)) return effective;
        const label = SETTING_SUMMARIES[id](effective);
        if (Arr.contains(SUMMARY_LEAD, id)) lead.push(label);
        else if (own !== undefined) others.push(label);
      }
      return joinInline([...lead, ...others]);
    };
    // Each scope is one group row, so the list reads by scope instead of repeating it.
    return Arr.map(files, (file): SettingsSurfaceItem => {
      const label = Str.capitalize(file.scope);
      if ("problem" in file) return { id: rowKey(file.scope, "file"), label, description: file.problem, currentValue: "unavailable" };
      const children = () => Arr.map(BACKGROUND_TASK_SETTINGS, (setting) => settingRow(file.scope, setting));
      const scopeSummary = summary(file.scope);
      return {
        id: `group:${file.scope}`,
        label,
        kind: "group",
        description: SCOPE_DESCRIPTIONS[file.scope],
        currentValue: scopeSummary(),
        children,
        summary: scopeSummary,
      };
    });
  };

  return settingsSubcommand<BackgroundTaskConfig>({
    owner,
    root: "tasks",
    description: TASK_SETTINGS_COMMAND.description,
    title: "Background tasks",
    isCurrent,
    descriptors: TASK_SETTING_DESCRIPTORS,
    examples: ["maxRunning 16", "logBufferBytesPerTask 1MB", "project maxWaitSeconds 1m", `project maxRunning ${INHERIT}`],
    notes: () => [`Scope defaults to global; ${INHERIT} removes a scope's own value.`, "Changes apply after /reload."],
    // The picker's groups already say so; a command-line change's confirmation does too.
    confirmationNote: "applies after /reload",
    scopes: SCOPES,
    scopeBlocked: (ctx, scope) => (scope === "project" && !isProjectTrusted(ctx) ? UNTRUSTED : undefined),
    config: () => actions.config(),
    status: () => {
      const config = actions.config();
      if (!config) throw new Error("Background tasks haven't started");
      return settingsStatusText({
        title: "Background tasks settings",
        sections: [{ rows: Arr.map(BACKGROUND_TASK_SETTINGS, (setting) => ({ id: setting.id, label: setting.label, value: sessionValue(config, setting) })) }],
        notes: ["Values as this session started; changes apply after /reload."],
      });
    },
    apply: (ctx, id, value, _signal, requested) => {
      const setting = settingDescriptor(id);
      if (!setting) return Promise.resolve(Result.fail({ message: `Unknown setting: ${id}` }));
      const scope = scopeOf(requested);
      // A checked value, or undefined to remove the scope's own value for inherit.
      const inherit = inheritChoice(value) === INHERIT;
      const parsed = inherit ? undefined : setting.parse(value);
      if (!inherit && parsed === undefined) return Promise.resolve(Result.fail({ message: setting.invalid }));
      return actions.write({ cwd: ctx.cwd, scope }, setting.id, parsed).then(
        () => {
          known.set(rowKey(scope, setting.id), parsed === undefined ? value : formatSettingValue(setting.kind, parsed));
          return Result.succeed(undefined);
        },
        (cause: unknown) => Result.fail({ message: saveFailureMessage(cause, ctx.cwd) }),
      );
    },
    displayValue: (_ctx, id, scope) => {
      const setting = settingDescriptor(id);
      const key = rowKey(scopeOf(scope), id);
      return setting && scopesRead && known.has(key) ? values(scopeOf(scope), setting).currentValue : known.get(key);
    },
    open: (ctx, session) => {
      const config = actions.config();
      if (!config) return Promise.resolve(OwnedSurfaceOutcome.Blocked());
      const scopes: readonly TaskSettingsScope[] = isProjectTrusted(ctx) ? ["global", "project"] : ["global"];
      const readScope = (scope: TaskSettingsScope): Promise<ScopeFile> =>
        actions.read({ cwd: ctx.cwd, scope }).then(
          (own) => ({ scope, own }),
          (cause: unknown) => {
            if (!isConfigError(cause)) throw cause;
            return { scope, problem: `${sanitizeTerminalLine(formatDisplayPath(cause.path, ctx.cwd))} can't be read or isn't a JSON object` };
          },
        );
      return Promise.all(Arr.map(scopes, readScope)).then(
        (files) => (isCurrent() ? session.picker(pickerItems(config, files)) : OwnedSurfaceOutcome.Blocked()),
        () => OwnedSurfaceOutcome.Blocked(),
      );
    },
  });
}
