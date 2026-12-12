import type { DoctorCheck } from "../application/doctor.ts";
import * as Arr from "effect/Array";
import type * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { activityCommand, type ActivityCommandActions } from "pi-cosmic-ui/activity/command";
import { type JsonObject } from "pi-cosmic-core/platform/json-document";
import type { WriterWorkspaceInspection } from "../run/workspace-control.ts";
import type { SessionHost, WriterWorkspaceMode } from "../config/schema.ts";
import type {
  SubagentCopyProfileSetPatch,
  SubagentCreateProfileSetFromSnapshotPatch,
  SubagentDefaultProfileSetPatch,
  SubagentDelegationPatch,
  SubagentDeleteProfileSetPatch,
  SubagentNestingPatch,
  SubagentProfilePatch,
  SubagentProfileRestorePatch,
  SubagentRenameProfileSetPatch,
} from "../config/store.ts";
import { PROFILE_IDS } from "../profiles/model.ts";
import type {
  SessionDelegationPatch,
  SessionNestingPatch,
  SessionProfilePatch,
  SessionProfileSetPatch,
  SessionProfileSnapshot,
} from "../profiles/session-overrides.ts";
import type { ProfileSettingsInspection } from "./profile-route-editor.ts";
import { SUBAGENT_SETTINGS_COMMAND } from "./subagent-settings-options.ts";
import { findOrUndefined } from "pi-cosmic-core/array";

interface SessionProfileSetSnapshotWrite extends Omit<
  SubagentCreateProfileSetFromSnapshotPatch,
  "profiles"
> {
  readonly expectedRevision: number;
}

export interface SubagentCommandActions extends ActivityCommandActions {
  readonly captureModelRefresh: () => {
    readonly isCurrent: () => boolean;
    readonly run: <A>(effect: Effect.Effect<A>, signal: AbortSignal) => Promise<A>;
  };
  readonly inspectProfiles: (projectTrusted: boolean) => Promise<ProfileSettingsInspection>;
  readonly patchProfile: (patch: SubagentProfilePatch) => Promise<JsonObject>;
  readonly restoreProfileDeclaration: (patch: SubagentProfileRestorePatch) => Promise<JsonObject>;
  readonly patchDefaultProfileSet: (patch: SubagentDefaultProfileSetPatch) => Promise<void>;
  readonly createProfileSetFromSnapshot: (patch: SessionProfileSetSnapshotWrite) => Promise<void>;
  readonly copyProfileSet: (patch: SubagentCopyProfileSetPatch) => Promise<void>;
  readonly renameProfileSet: (patch: SubagentRenameProfileSetPatch) => Promise<void>;
  readonly deleteProfileSet: (patch: SubagentDeleteProfileSetPatch) => Promise<void>;
  readonly patchNesting: (patch: SubagentNestingPatch) => Promise<void>;
  readonly patchDelegation: (patch: SubagentDelegationPatch) => Promise<void>;
  readonly inspectWriterWorkspace: () => Promise<WriterWorkspaceInspection>;
  readonly runDoctor: (ctx: ExtensionCommandContext) => Promise<ReadonlyArray<DoctorCheck>>;
  readonly setWriterWorkspaceMode: (mode: WriterWorkspaceMode) => Promise<void>;
  /** Where new subagents' Pi sessions run now. */
  readonly sessionHost: () => SessionHost;
  readonly setSessionHost: (host: SessionHost) => Promise<void>;
  readonly patchSessionProfile: (patch: SessionProfilePatch) => Promise<SessionProfileSnapshot>;
  readonly replaceSessionProfiles: (
    patch: SessionProfileSetPatch,
  ) => Promise<SessionProfileSnapshot>;
  readonly patchSessionNesting: (patch: SessionNestingPatch) => Promise<void>;
  readonly patchSessionDelegation: (patch: SessionDelegationPatch) => Promise<void>;
}

interface SubagentCommandModules {
  readonly profiles: () => Promise<typeof import("./profile-dashboard.ts")>;
  readonly settings: () => Promise<typeof import("./subagent-settings.ts")>;
  readonly doctor: () => Promise<Pick<typeof import("./doctor-report.ts"), "showDoctorReport">>;
}

const COMMAND_MODULES: SubagentCommandModules = {
  profiles: () => import("./profile-dashboard.ts"),
  settings: () => import("./subagent-settings.ts"),
  doctor: () => import("./doctor-report.ts"),
};

export function registerSubagentManagerCommand(
  pi: ExtensionAPI,
  actions: SubagentCommandActions,
  modules: SubagentCommandModules = COMMAND_MODULES,
): void {
  const command = activityCommand(actions, "subagents");
  registerExtensionCommand(pi, {
    name: "subagents",
    description: "Subagent activity",
    bare: command.bare(
      "Open subagent activity",
      "Open Pi in an interactive terminal to use /subagents",
      "Subagents aren't running; run /reload, then reopen /subagents",
    ),
    subcommands: [
      {
        name: "profiles",
        description: "Profiles and sets",
        arguments: "[profile]",
        complete: (prefix) => {
          const matches = Fn.pipe(
            PROFILE_IDS,
            Arr.filter((profile) => Fn.pipe(profile, Str.startsWith(Str.trim(prefix)))),
            Arr.map((profile) => ({
              value: profile,
              label: profile,
              description: `Edit ${profile}`,
            })),
          );
          return matches.length ? matches : null;
        },
        handler: command.handler((args, invocation, isCurrent) => {
          const parts = Fn.pipe(args, Str.trim, Str.split(/\s+/u), Arr.filter(Str.isNonEmpty));
          const profile = findOrUndefined(PROFILE_IDS, (id) => id === parts[0]);
          if (parts.length > 1 || (parts.length === 1 && !profile)) {
            notifyAtHostBoundary(
              invocation,
              `Usage: /subagents profiles [${Arr.join(PROFILE_IDS, "|")}]`,
              "warning",
            );
            return Promise.resolve();
          }
          return modules.profiles().then(({ openProfileDashboard }) =>
            isCurrent()
              ? openProfileDashboard(invocation, actions, {
                  initialProfile: profile ?? PROFILE_IDS[0],
                  initialFocus: profile ? "fields" : "profiles",
                })
              : undefined,
          );
        }),
      },
      command.settings(
        SUBAGENT_SETTINGS_COMMAND,
        () => modules.settings(),
        ({ subagentSettingsSubcommand }) => subagentSettingsSubcommand(actions),
      ),
      {
        name: "doctor",
        description: "Check subagent setup",
        handler: command.handler((_args, invocation, isCurrent) =>
          modules
            .doctor()
            .then(({ showDoctorReport }) => {
              if (!isCurrent()) return undefined;
              return actions
                .runDoctor(invocation)
                .then((checks) =>
                  isCurrent() ? showDoctorReport(invocation, checks, isCurrent) : undefined,
                );
            })
            .catch(() => {
              if (isCurrent())
                notifyAtHostBoundary(
                  invocation,
                  "Subagents doctor couldn't run; run /reload and try again",
                  "error",
                );
            }),
        ),
      },
    ],
  });
}
