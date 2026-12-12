import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerExtensionCommand } from "pi-cosmic-core/host-command";
import { activityCommand, type ActivityCommandActions } from "pi-cosmic-ui/activity/command";
import type { TaskSettingsActions } from "./task-settings.ts";
import { TASK_SETTINGS_COMMAND } from "./task-settings-options.ts";

export interface TaskCommandActions extends TaskSettingsActions, ActivityCommandActions {}

export function registerTasksCommand(
  pi: ExtensionAPI,
  actions: TaskCommandActions,
  modules = { settings: () => import("./task-settings.ts") },
): void {
  const command = activityCommand(actions, "tasks");
  registerExtensionCommand(pi, {
    name: "tasks",
    description: "Background tasks",
    bare: command.bare(
      "Open background tasks",
      "Open Pi in an interactive terminal to view background tasks with /tasks.",
      "Background tasks aren't running; run /reload, then reopen /tasks",
    ),
    subcommands: [
      command.settings(
        TASK_SETTINGS_COMMAND,
        () => modules.settings(),
        ({ taskSettingsSubcommand }) => taskSettingsSubcommand(actions),
      ),
    ],
  });
}
