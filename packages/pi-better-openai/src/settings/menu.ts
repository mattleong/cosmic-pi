import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { SettingsList, SettingItem } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as MutableRef from "effect/MutableRef";
import * as Str from "effect/String";
import { invokeBestEffort, invokeHostCallback } from "pi-cosmic-core/host-session";
import { redactDiagnosticValue } from "pi-cosmic-core/security";
import { formatDuration } from "pi-cosmic-core/display";
import { formatDisplayPath } from "pi-cosmic-core/platform/paths";
import { type SettingsOptionDescriptor } from "pi-cosmic-core/settings-completion";
import { openSettingsList, type SettingsSession } from "pi-cosmic-ui/boundary/host-settings-command";
import { OwnedSurfaceOutcome } from "pi-cosmic-ui/boundary/host-surface";
import { TextPanelComponent } from "pi-cosmic-ui/manager/panel";
import {
  createSettingsGroupSubmenu,
  managerSettingsTheme,
  settingsItemsFromDescriptors,
  type SettingsSurfaceItem,
} from "pi-cosmic-ui/manager/settings-surface";
import { COMPACTION_SETTING_DESCRIPTORS, FAST_SETTING_DESCRIPTORS, imageSettingDescriptors, USAGE_SETTING_DESCRIPTORS } from "../config/options.ts";
import type { ResolvedConfig } from "../config/schema.ts";
import { settingsSummary } from "../fast/controller.ts";
import { OpenAIConfigService } from "../config/store.ts";
import type { SettingsControllerOptions } from "./controller.ts";

export function openOpenAISettingsMenu(
  ctx: ExtensionCommandContext,
  session: SettingsSession<ResolvedConfig>,
  options: SettingsControllerOptions,
  isCurrent: () => boolean,
  fastEnabledDescriptor: Pick<SettingsOptionDescriptor<ResolvedConfig>, "id" | "label" | "values" | "description" | "currentValue">,
  signal: AbortSignal | undefined,
) {
  const { run, fastProjection, diagnosticLines } = options;
  const readRedactedConfig = () =>
    run(OpenAIConfigService.use((service) => service.readConfigDocument).pipe(Effect.map((value) => redactDiagnosticValue(value))), signal);

  return readRedactedConfig()
    .catch(() => ({}))
    .then((initialRedactedConfig) => {
      if (!isCurrent()) return OwnedSurfaceOutcome.Settled({ value: undefined });
      let redactedConfig = initialRedactedConfig;
      const initialConfig = session.config();
      if (!initialConfig) return OwnedSurfaceOutcome.Blocked();
      let cfg = initialConfig;
      const imageDescriptors = imageSettingDescriptors(
        invokeHostCallback(() => {
          const models = Arr.filter(ctx.modelRegistry.getAll(), (model) => model.provider === "openai-codex");
          return [...new Set(Arr.map(models, (model) => model.id))];
        }, []),
      );
      return openSettingsList(
        ctx,
        ({ tui, theme }) => {
          let outerList: SettingsList | undefined;
          const panel = (id: string, label: string, description: string, lines: () => ReadonlyArray<string>, currentValue = "open"): SettingItem => ({
            id,
            label,
            currentValue,
            description,
            submenu: (_value, done) => new TextPanelComponent({ theme, title: label, lines: lines(), done, exit: "nested" }),
          });
          const diagnosticItems = () => [
            panel("diagnostics", "Debug info", "Show Better OpenAI diagnostics.", () => diagnosticLines(ctx)),
            panel(
              "config.paths",
              "Config paths",
              "Show which config file Better OpenAI reads and writes.",
              () => [
                `Selected: ${formatDisplayPath(cfg.configPath, ctx.cwd)}`,
                `Project:  ${formatDisplayPath(cfg.projectConfigPath, ctx.cwd)}`,
                `Global:   ${formatDisplayPath(cfg.globalConfigPath, ctx.cwd)}`,
              ],
              cfg.configPath === cfg.projectConfigPath ? "project" : "global",
            ),
            panel("config.print", "Redacted config", "Show the selected raw config with sensitive fields redacted.", () =>
              Str.split(JSON.stringify(redactedConfig, null, 2), "\n"),
            ),
          ];
          const group = (id: string, label: string, description: string, items: () => SettingsSurfaceItem[], summary: () => string): SettingsSurfaceItem => ({
            kind: "group",
            id,
            label,
            currentValue: summary(),
            description,
            submenu: (_value, done) =>
              createSettingsGroupSubmenu({ title: label, description, items, onChange: writeSetting, done, summary, listTheme: managerSettingsTheme(theme) }),
          });
          const fastGroup = () =>
            group(
              "section.fast",
              "Fast mode",
              "Choose a service tier for supported OpenAI models, and remember the choice.",
              () => settingsItemsFromDescriptors([fastEnabledDescriptor, ...FAST_SETTING_DESCRIPTORS], cfg),
              () => settingsSummary(ctx, MutableRef.get(fastProjection)),
            );
          // Compaction has one setting, so it is a row of its own rather than a group.
          const sections = (): SettingsSurfaceItem[] => [
            ...(options.ownsFastMode ? [fastGroup()] : []),
            ...settingsItemsFromDescriptors(COMPACTION_SETTING_DESCRIPTORS, cfg),
            group(
              "section.usage",
              "Usage",
              "How subscription usage refreshes. Footer visibility is in /cosmic-ui settings.",
              () => settingsItemsFromDescriptors(USAGE_SETTING_DESCRIPTORS, cfg),
              () => `refresh every ${formatDuration(cfg.usage.refreshIntervalMs)}`,
            ),
            group(
              "section.image",
              "Image tool",
              "Defaults for the openai_image tool and /openai image.",
              () => settingsItemsFromDescriptors(imageDescriptors, cfg),
              () => (cfg.image.enabled ? `on · ${cfg.image.defaultModel} · ${cfg.image.outputFormat} to ${cfg.image.defaultSave}` : "off"),
            ),
            group(
              "section.diagnostics",
              "Diagnostics",
              "Show diagnostics, config paths, and redacted raw config.",
              diagnosticItems,
              () => "debug info · config",
            ),
          ];
          const reconcilePicker = () =>
            invokeBestEffort(() => {
              if (!isCurrent()) return;
              cfg = session.config() ?? cfg;
              if (outerList) for (const section of sections()) outerList.updateValue(section.id, section.currentValue);
              tui.requestRender();
            });
          // Rows reconcile from the saved config once a change settles, so `show` only marks a
          // change a newer one to the same setting superseded; a success posts no notice.
          const latestChange = new Map<string, object>();
          function writeSetting(id: string, value: string): Promise<void> {
            const change = {};
            latestChange.set(id, change);
            return session
              .apply(id, value, () => latestChange.get(id) === change)
              .then(() => {
                if (!isCurrent()) return undefined;
                reconcilePicker();
                void readRedactedConfig()
                  .catch(() => redactedConfig)
                  .then((nextRedactedConfig) => {
                    if (!isCurrent()) return undefined;
                    redactedConfig = nextRedactedConfig;
                    invokeBestEffort(() => tui.requestRender());
                    return undefined;
                  })
                  .catch(() => undefined);
                return undefined;
              });
          }
          return {
            // The shared settings header; the config file is under Diagnostics, since a path
            // here truncates at narrow widths.
            header: "Better OpenAI settings",
            items: sections(),
            height: 8,
            // Group rows never reach here, so every change is a top-level setting row's.
            onChange: (id: string, value: string) => void writeSetting(id, value).catch(() => reconcilePicker()),
            afterInput: () => invokeBestEffort(() => tui.requestRender()),
            onList: (list) => {
              outerList = list;
            },
          };
        },
        isCurrent,
      );
    });
}
