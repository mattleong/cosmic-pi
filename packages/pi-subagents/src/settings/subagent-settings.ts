import {
  DELEGATION,
  SCOPED_SETTINGS,
  SCOPED_SETTING_IDS,
  INHERIT,
  isNestingField,
  NESTING_FIELDS,
  NESTING_FIELD_IDS,
  SCOPES,
  SUBAGENT_SETTING_DESCRIPTORS,
  SUBAGENT_SETTINGS_COMMAND,
  WORKSPACE,
  SESSION_HOST,
  SESSION_HOST_DESCRIPTION,
  SESSION_HOST_LABEL,
  WORKSPACE_DESCRIPTION,
  WORKSPACE_LABEL,
  type NestingField,
  type SubagentSettingValues,
} from "./subagent-settings-options.ts";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Match from "effect/Match";
import * as Predicate from "effect/Predicate";
import * as Rec from "effect/Record";
import * as Result from "effect/Result";
import { joinInline } from "pi-cosmic-ui/manager";
import {
  inheritChoiceValues,
  isInheritedSettingValue,
  settingInherited,
  type SettingsSurfaceItem,
} from "pi-cosmic-ui/manager/settings-surface";
import { failureMessage } from "pi-cosmic-core/message-text";
import { isProjectTrusted } from "pi-cosmic-core/host-session";
import { type ExtensionSubcommand } from "pi-cosmic-core/host-command";
import { dispatchSettingsCommand } from "pi-cosmic-core/settings-dispatch";
import { hasCustomSurface, OwnedSurfaceOutcome } from "pi-cosmic-ui/boundary/host-surface";
import { countLabel } from "pi-cosmic-core/display";
import {
  settingsStatusText,
  settingsSubcommand,
  withInvocationAuthority,
  type SettingsCommandOwner,
  type SettingsSession,
} from "pi-cosmic-ui/boundary/host-settings-command";
import {
  DELEGATION_MODES,
  isDelegationMode,
  isSessionHost,
  SESSION_HOSTS,
  type SessionHost,
  DEFAULT_DELEGATION_MODE,
  DEFAULT_MAX_ACTIVE_RUNS,
  DEFAULT_SUBAGENT_NESTING_POLICY,
  WRITER_WORKSPACE_MODES,
  type SubagentNestingOverrides,
} from "../config/schema.ts";
import type { WriterWorkspaceInspection } from "../run/workspace-control.ts";
import type { SubagentCommandActions } from "./controller.ts";
import {
  SCOPE_LABELS,
  type ProfileSettingsInspection,
  type ProfileSettingsScope,
} from "./profile-route-editor.ts";
import { profileSetPatchBase } from "./profile-write-context.ts";
import { WRITER_WORKSPACE_LABELS, writerWorkspaceModeOf } from "../ui/run-facts.ts";

type SettingsResult = Result.Result<
  undefined,
  { readonly message: string; readonly stale?: boolean }
>;
const UNTRUSTED = "Trust this project before changing its subagent settings";

/** Worktrees in this checkout still waiting on apply or discard, and what to do about them. */
const unresolvedSummary = ({ unresolvedWorkspaceCount: count }: WriterWorkspaceInspection) =>
  count === undefined
    ? undefined
    : `${countLabel(count, "worktree")} in this checkout ${count === 1 ? "isn't" : "aren't"} applied or discarded yet; ask the agent to review ${count === 1 ? "it" : "them"}.`;

const settingScope = (scope: string | undefined): ProfileSettingsScope =>
  scope === "global" || scope === "project" ? scope : "session";

const editableScopes = (trusted: boolean): readonly ProfileSettingsScope[] =>
  trusted ? ["session", "global", "project"] : ["session", "global"];

const scopeConfig = (inspection: ProfileSettingsInspection, scope: ProfileSettingsScope) =>
  scope === "session" ? inspection.session : inspection[scope]?.file;

type ScopedId = keyof typeof SCOPED_SETTINGS;
const rowId = (id: string, scope: string | undefined) =>
  id === WORKSPACE || id === SESSION_HOST ? id : `${settingScope(scope)}:${id}`;

const ownValue = (
  inspection: ProfileSettingsInspection,
  scope: ProfileSettingsScope,
  id: ScopedId,
) => {
  const own = scopeConfig(inspection, scope);
  return String((id === DELEGATION ? own?.delegation : own?.nesting?.[id]) ?? INHERIT);
};

/**
 * A scope's own limits after one field changes: its other limits stay, an inheriting field is
 * dropped, and the scope inherits the whole policy (undefined) once it declares none.
 */
const withNestingField = (
  own: SubagentNestingOverrides | undefined,
  field: NestingField,
  limit: number | undefined,
): SubagentNestingOverrides | undefined => {
  const fields = Arr.flatMap(NESTING_FIELD_IDS, (id) => {
    const value = id === field ? limit : own?.[id];
    return value === undefined ? [] : [[id, value] as const];
  });
  return fields.length === 0 ? undefined : Rec.fromEntries(fields);
};

const parseLimit = (field: NestingField, value: string): number | undefined => {
  const { minimum, maximum } = NESTING_FIELDS[field];
  const parsed = /^(?:0|[1-9][0-9]*)$/u.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum
    ? parsed
    : undefined;
};

const failed = (message: string): SettingsResult => Result.fail({ message });
const succeeded: SettingsResult = Result.succeed(undefined);

const saveFailure =
  (what: string) =>
  (error: Error | string): SettingsResult =>
    failed(
      `Couldn't ${what}: ${failureMessage(error instanceof Error ? error.message : "", "unknown error")}`,
    );

/** `inherit (12)` and other inherited labels mean `inherit` when chosen. */
const inheritChoice = (value: string): string => (isInheritedSettingValue(value) ? INHERIT : value);

// Where `inherit` takes a scope's value from: the session from the files it started with, the
// project from global settings, and global from the defaults.
const INHERITED_FROM = {
  session: "the global and project settings this session started with",
  project: "global settings",
  global: "the default",
} as const satisfies Record<ProfileSettingsScope, string>;

const defaultLimit = (id: NestingField): string =>
  String(DEFAULT_SUBAGENT_NESTING_POLICY[id] ?? DEFAULT_MAX_ACTIVE_RUNS);

/** Status uses saved values. In the picker, Project follows Global's live choices. */
const scopedValue = (
  inspection: ProfileSettingsInspection,
  scope: ProfileSettingsScope,
  id: ScopedId,
  choices?: ReadonlyMap<string, string>,
) => {
  const chosen = (from: ProfileSettingsScope) =>
    choices?.get(rowId(id, from)) ?? ownValue(inspection, from, id);
  const base = scope === "session" ? inspection.session.baseConfig : undefined;
  const global = scope === "project" ? chosen("global") : INHERIT;
  const inherited =
    global !== INHERIT
      ? global
      : id === DELEGATION
        ? (base?.delegation ?? DEFAULT_DELEGATION_MODE)
        : String(base?.nesting?.[id] ?? defaultLimit(id));
  const own = chosen(scope);
  const inheritedLabel = settingInherited(inherited);
  return {
    id,
    inheritedLabel,
    currentValue: own === INHERIT ? inheritedLabel : own,
    applied: own === INHERIT ? inherited : own,
  } as const;
};

const SCOPE_GROUP_DESCRIPTIONS = {
  session: "Delegation and nesting limits for this session only. Changes apply now.",
  global: "Delegation and nesting limits for new sessions everywhere. Changes apply after /reload.",
  project:
    "Delegation and nesting limits for this trusted project, which win over global ones. Changes apply after /reload.",
} as const satisfies Record<ProfileSettingsScope, string>;

// A group row has one line, so its summary names each value as briefly as it stays clear.
const SCOPED_SETTING_SUMMARIES = {
  [DELEGATION]: (value) => value,
  maxDirectChildren: (value) => `${value} children`,
  maxDepth: (value) => `depth ${value}`,
  maxActiveRuns: (value) => `${value} active`,
} satisfies Record<ScopedId, (value: string) => string>;

/** Rows and summary derive on demand, including rollback after a failed optimistic save. */
const scopeGroup = (
  inspection: ProfileSettingsInspection,
  scope: ProfileSettingsScope,
  choices: ReadonlyMap<string, string>,
): SettingsSurfaceItem => {
  const values = () =>
    Arr.map(SCOPED_SETTING_IDS, (id) => scopedValue(inspection, scope, id, choices));
  const reloadNote = scope === "session" ? "" : " Changes apply after /reload.";
  // Keep the group narrow: show delegation and only non-default limits.
  const summary = () =>
    joinInline(
      Arr.flatMap(values(), ({ id, applied }) =>
        id !== DELEGATION && applied === defaultLimit(id)
          ? []
          : [SCOPED_SETTING_SUMMARIES[id](applied)],
      ),
    );
  return {
    id: `group:${scope}`,
    label: SCOPE_LABELS[scope],
    kind: "group",
    description: SCOPE_GROUP_DESCRIPTIONS[scope],
    currentValue: summary(),
    summary,
    children: () =>
      Arr.map(values(), ({ id, currentValue, inheritedLabel }) => {
        const { label, description, presets } = SCOPED_SETTINGS[id];
        return {
          id: rowId(id, scope),
          label,
          description: `${description} Inherit uses ${INHERITED_FROM[scope]}.${reloadNote}`,
          currentValue,
          values: inheritChoiceValues(inheritedLabel, presets, currentValue),
        };
      }),
  };
};

/** A saved writer workspace as its row shows it: by its label. */
const shownWorkspace = (value: string): string => {
  const mode = writerWorkspaceModeOf(value);
  return mode === undefined ? value : WRITER_WORKSPACE_LABELS[mode];
};

/** Each setting's value in effect for this session. */
const inEffectValues = (
  workspace: WriterWorkspaceInspection,
  inspection: ProfileSettingsInspection,
  sessionHost: SessionHost,
): SubagentSettingValues => {
  const effective = inspection.session.effectiveConfig;
  return {
    [WORKSPACE]: WRITER_WORKSPACE_LABELS[workspace.mode],
    [SESSION_HOST]: sessionHost,
    [DELEGATION]: effective.delegation,
    maxDirectChildren: String(effective.nesting.maxDirectChildren),
    maxDepth: String(effective.nesting.maxDepth),
    maxActiveRuns: String(effective.nesting.maxActiveRuns ?? DEFAULT_MAX_ACTIVE_RUNS),
  };
};

/** Whether the shared shell answers with help: `help`, or a bare call without a custom surface. */
const showsHelp = (args: string, ctx: ExtensionCommandContext) =>
  Match.value(dispatchSettingsCommand(args, SUBAGENT_SETTING_DESCRIPTORS, [])).pipe(
    Match.tag("Help", () => true),
    Match.tag("OpenInteractive", () => !hasCustomSurface(ctx)),
    Match.orElse(() => false),
  );

export function subagentSettingsSubcommand(actions: SubagentCommandActions): ExtensionSubcommand {
  return withInvocationAuthority(actions.captureAuthority, (isCurrent, owner) =>
    subagentSettingsCommand(actions, isCurrent, owner),
  );
}

function subagentSettingsCommand(
  actions: SubagentCommandActions,
  isCurrent: () => boolean,
  saveOwner: SettingsCommandOwner,
): ExtensionSubcommand {
  const current = (
    run: (stillCurrent: () => boolean) => Promise<SettingsResult>,
  ): Promise<SettingsResult> => {
    if (!actions.isAvailable()) return Promise.reject(new Error("Subagents are not active"));
    const owner = actions.captureModelRefresh();
    const stillCurrent = () => owner.isCurrent() && actions.isAvailable();
    return run(stillCurrent).then((result) =>
      stillCurrent() ? result : Result.fail({ message: "", stale: true }),
    );
  };

  const saveToScope = <Payload extends object>(
    ctx: ExtensionCommandContext,
    scope: ProfileSettingsScope,
    what: string,
    payload: (inspection: ProfileSettingsInspection) => Payload,
    write: {
      readonly session: (patch: Payload & { readonly expectedRevision: number }) => Promise<void>;
      readonly saved: (patch: Payload & ReturnType<typeof profileSetPatchBase>) => Promise<void>;
    },
  ): Promise<SettingsResult> =>
    current((stillCurrent) =>
      actions
        .inspectProfiles(isProjectTrusted(ctx))
        .then((inspection): SettingsResult | Promise<SettingsResult> => {
          if (!stillCurrent()) return succeeded;
          const projectTrusted = isProjectTrusted(ctx);
          if (scope === "project" && !projectTrusted) return failed(UNTRUSTED);
          return (
            scope === "session"
              ? write.session({
                  ...payload(inspection),
                  expectedRevision: inspection.session.revision,
                })
              : write.saved({
                  ...profileSetPatchBase(inspection, scope, projectTrusted),
                  ...payload(inspection),
                })
          ).then(() => succeeded, saveFailure(what));
        }),
    );

  const applyWorkspace = (value: string): Promise<SettingsResult> =>
    current((stillCurrent) =>
      actions
        .inspectWriterWorkspace()
        .then((snapshot): SettingsResult | Promise<SettingsResult> => {
          const mode = writerWorkspaceModeOf(value);
          if (mode === undefined)
            return failed(`${WORKSPACE} must be ${Arr.join(WRITER_WORKSPACE_MODES, " or ")}`);
          if (snapshot.mode === mode || !stillCurrent()) return succeeded;
          return actions
            .setWriterWorkspaceMode(mode)
            .then(() => succeeded, saveFailure("change the writer workspace"));
        }),
    );

  const applySessionHost = (value: string): Promise<SettingsResult> =>
    current((stillCurrent) => {
      if (!isSessionHost(value))
        return Promise.resolve(
          failed(`${SESSION_HOST} must be ${Arr.join(SESSION_HOSTS, " or ")}`),
        );
      if (actions.sessionHost() === value || !stillCurrent()) return Promise.resolve(succeeded);
      return actions
        .setSessionHost(value)
        .then(() => succeeded, saveFailure("change where subagent sessions run"));
    });

  const apply = (
    ctx: ExtensionCommandContext,
    id: string,
    chosen: string,
    scope: ProfileSettingsScope,
  ): Promise<SettingsResult> => {
    const value = inheritChoice(chosen);
    if (id === WORKSPACE) return applyWorkspace(value);
    if (id === SESSION_HOST) return applySessionHost(value);
    const reject = (rule: string) => Promise.resolve(failed(`${id} must be ${rule}`));
    if (id === DELEGATION) {
      if (value !== INHERIT && !isDelegationMode(value))
        return reject(`${Arr.join(DELEGATION_MODES, ", ")}, or ${INHERIT}`);
      return saveToScope(
        ctx,
        scope,
        "save the delegation mode",
        () => (value === INHERIT ? {} : { delegation: value }),
        { session: actions.patchSessionDelegation, saved: actions.patchDelegation },
      );
    }
    if (!isNestingField(id)) return Promise.resolve(failed(`Unknown setting: ${id}`));
    const limit = value === INHERIT ? undefined : parseLimit(id, value);
    if (value !== INHERIT && limit === undefined) {
      const { minimum, maximum } = NESTING_FIELDS[id];
      return reject(`a whole number from ${minimum} to ${maximum}, or inherit`);
    }
    return saveToScope(
      ctx,
      scope,
      "save the nesting limits",
      (inspection) => {
        const nesting = withNestingField(scopeConfig(inspection, scope)?.nesting, id, limit);
        return nesting ? { nesting } : {};
      },
      { session: actions.patchSessionNesting, saved: actions.patchNesting },
    );
  };

  const inspect = (trusted: boolean) =>
    Promise.all([actions.inspectWriterWorkspace(), actions.inspectProfiles(trusted)]);

  const statusText = (ctx: ExtensionCommandContext): Promise<string> => {
    if (!actions.isAvailable()) return Promise.reject(new Error("Subagents are not active"));
    const trusted = isProjectTrusted(ctx);
    return inspect(trusted).then(([workspace, inspection]) => {
      const effective = inspection.session.effectiveConfig;
      const inEffect = inEffectValues(workspace, inspection, actions.sessionHost());
      const hooks = effective.hooks;
      return settingsStatusText({
        title: "Subagents settings",
        sections: [
          {
            title: "In effect",
            rows: Arr.map(SUBAGENT_SETTING_DESCRIPTORS, ({ id, label }) => ({
              id,
              label,
              value: inEffect[id],
            })),
          },
          ...Arr.map(editableScopes(trusted), (scope) => ({
            title: SCOPE_LABELS[scope],
            rows: Arr.map(SCOPED_SETTING_IDS, (id) => ({
              id,
              label: SCOPED_SETTINGS[id].label,
              value: scopedValue(inspection, scope, id).currentValue,
            })),
          })),
        ],
        notes: [
          `Worktree hooks: ${hooks.WorktreeCreate.length} on create and ${hooks.WorktreeRemove.length} on remove; changes apply after /reload.`,
          ...Arr.filter([unresolvedSummary(workspace)], Predicate.isString),
        ],
      });
    });
  };

  // What each row shows, kept current through the picker's saves: a scope's own value or
  // `inherit`, and the writer workspace by its label. Inherited labels derive from it live.
  const committed = new Map<string, string>();
  let opened: ProfileSettingsInspection | undefined;
  const shownRowValue = (id: string, scope: string | undefined): string | undefined => {
    if (id === WORKSPACE || id === SESSION_HOST) return committed.get(id);
    if (!opened || (id !== DELEGATION && !isNestingField(id))) return undefined;
    return scopedValue(opened, settingScope(scope), id, committed).currentValue;
  };

  const open = (ctx: ExtensionCommandContext, session: SettingsSession<SubagentSettingValues>) => {
    if (!actions.isAvailable()) return Promise.resolve(OwnedSurfaceOutcome.Blocked());
    const trusted = isProjectTrusted(ctx);
    return inspect(trusted).then(([workspace, inspection]) => {
      const scopes = editableScopes(trusted);
      const unresolved = unresolvedSummary(workspace);
      opened = inspection;
      committed.clear();
      committed.set(WORKSPACE, WRITER_WORKSPACE_LABELS[workspace.mode]);
      committed.set(SESSION_HOST, actions.sessionHost());
      for (const scope of scopes)
        for (const id of SCOPED_SETTING_IDS)
          committed.set(rowId(id, scope), ownValue(inspection, scope, id));
      return session.picker([
        {
          id: WORKSPACE,
          label: WORKSPACE_LABEL,
          description: `${WORKSPACE_DESCRIPTION}${unresolved ? ` ${unresolved}` : ""}`,
          currentValue: WRITER_WORKSPACE_LABELS[workspace.mode],
          values: Arr.map(WRITER_WORKSPACE_MODES, (mode) => WRITER_WORKSPACE_LABELS[mode]),
        },
        ...Arr.map(scopes, (scope) => scopeGroup(inspection, scope, committed)),
        {
          id: SESSION_HOST,
          label: SESSION_HOST_LABEL,
          description: SESSION_HOST_DESCRIPTION,
          currentValue: actions.sessionHost(),
          values: [...SESSION_HOSTS],
        },
      ]);
    });
  };

  // Help lists each setting's value in effect; the shared shell reads it synchronously, so it is
  // loaded just before help shows and dropped after.
  let helpValues: SubagentSettingValues | undefined;
  const loadHelpValues = (ctx: ExtensionCommandContext): Promise<void> =>
    actions.isAvailable()
      ? inspect(isProjectTrusted(ctx)).then(
          ([workspace, inspection]) => {
            helpValues = inEffectValues(workspace, inspection, actions.sessionHost());
            return undefined;
          },
          () => undefined,
        )
      : Promise.resolve();

  const subcommand = settingsSubcommand<SubagentSettingValues>({
    owner: saveOwner,
    root: "subagents",
    isCurrent,
    description: SUBAGENT_SETTINGS_COMMAND.description,
    title: "Subagents",
    descriptors: SUBAGENT_SETTING_DESCRIPTORS,
    examples: [
      "delegation orchestration",
      "global delegation encouraged",
      "writerWorkspace worktree",
      "global maxDepth 2",
      "session maxDirectChildren inherit",
    ],
    notes: () => [
      `Delegation and nesting limits apply to the named scope, session by default. Session changes apply now; global and project changes after /reload, and project wins. ${INHERIT} clears a scope's own value.`,
      "The writer workspace default applies to later launches and new sessions and ignores the scope; running writers and existing workspaces keep their mode.",
      "Subagent sessions apply to later launches and new sessions and ignore the scope; running subagents stay where they started.",
    ],
    scopes: SCOPES,
    scopeBlocked: (ctx, scope) =>
      scope === "project" && !isProjectTrusted(ctx) ? UNTRUSTED : undefined,
    config: () => helpValues,
    status: statusText,
    // Rows show a change as soon as it is chosen, so values derived from it do too; a save that
    // fails or can't run puts back the value it replaced, and open groups derive their rows again.
    apply: (ctx, id, value, _signal, scope) => {
      const key = rowId(id, scope);
      const chosen = id === WORKSPACE ? shownWorkspace(value) : inheritChoice(value);
      const replaced = committed.get(key);
      committed.set(key, chosen);
      const restore = () => {
        if (committed.get(key) !== chosen) return;
        if (replaced === undefined) committed.delete(key);
        else committed.set(key, replaced);
      };
      return apply(ctx, id, value, settingScope(scope)).then(
        (result) => {
          if (Result.isFailure(result)) restore();
          return result;
        },
        (cause: unknown) => {
          restore();
          throw cause;
        },
      );
    },
    displayValue: (_ctx, id, scope) => shownRowValue(id, scope),
    open,
  });
  return {
    ...subcommand,
    handler: (args, ctx) =>
      showsHelp(args, ctx)
        ? loadHelpValues(ctx)
            .then(() => subcommand.handler(args, ctx))
            .finally(() => {
              helpValues = undefined;
            })
        : subcommand.handler(args, ctx),
  };
}
