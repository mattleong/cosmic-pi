import * as Arr from "effect/Array";
import { type Theme } from "@earendil-works/pi-coding-agent";
import { type SettingItem } from "@earendil-works/pi-tui";
import { createSettingsGroupSubmenu, type SettingsSurfaceItem } from "pi-cosmic-ui/manager/settings-surface";
import { getSettingsPath } from "../../config/store";
import { nodeDisplayHomeDirectory } from "pi-cosmic-core/platform/node-builtins";
import { abbreviateHomePath } from "pi-cosmic-core/platform/paths";
import { countLabel } from "pi-cosmic-core/display";
import type { CodePreviewSettings } from "../../config/schema";
import { formatOnOff, formatSettingValue } from "../../config/values";
import { requiredCodePreviewTools } from "../../tools/policy";
import { getCodePreviewToolStatuses } from "../../tools/status";
import { createThemeSelectSubmenu, createToolPreviewSettingsSubmenu, enabledToolsSummary, ENABLED_TOOLS_LABEL, settingsListTheme } from "./submenus";
import { SETTING_ITEM_DEFINITIONS, type SettingItemDefinition, type SettingsUiItemId } from "./registry";

export function createSettingsCategoryItems(
  getCurrent: () => CodePreviewSettings,
  onChange: (id: string, value: string) => void,
  theme?: Theme,
): SettingItem[] {
  const group = (
    name: string,
    label: string,
    description: string,
    summarize: (settings: CodePreviewSettings) => string,
    ids: readonly SettingsUiItemId[],
    nested?: () => SettingsSurfaceItem[],
  ): SettingsSurfaceItem => {
    const summary = () => summarize(getCurrent());
    return {
      kind: "group",
      id: `group:${name}`,
      label,
      description,
      currentValue: summary(),
      submenu: (_, done) =>
        createSettingsGroupSubmenu({
          title: label,
          description,
          done,
          summary,
          onChange,
          listTheme: settingsListTheme(theme),
          items: () => [...(nested?.() ?? []), ...Arr.map(ids, (id) => createSettingItem(getCurrent(), id, theme))],
        }),
    };
  };
  const outputGroups = () => [
    group(
      "readPreviews",
      "Read previews",
      "File content visibility and collapsed read size.",
      (settings) => `content ${formatOnOff(settings.readContentPreview)} · ${countLabel(settings.readCollapsedLines, "line")}`,
      ["readContentPreview", "readCollapsedLines"],
    ),
    group(
      "writePreviews",
      "Write previews",
      "Write content/diff visibility and collapsed write content size.",
      (settings) => `content ${formatOnOff(settings.writeContentPreview)} · ${countLabel(settings.writeCollapsedLines, "line")}`,
      ["writeContentPreview", "writeCollapsedLines"],
    ),
    group(
      "diffPreviews",
      "Edit diff previews",
      "Edit diff visibility, backgrounds, word emphasis, and collapsed size.",
      (settings) => `diff ${formatOnOff(settings.editDiffPreview)} · ${settings.diffIntensity} bg · words ${settings.wordEmphasis}`,
      ["diffIntensity", "wordEmphasis", "editDiffPreview", "editCollapsedLines"],
    ),
    group(
      "searchListPreviews",
      "Search/list previews",
      "Grep, find, and ls result visibility plus collapsed sizes.",
      (settings) => `grep ${formatOnOff(settings.grepResultPreview)} · paths ${countLabel(settings.pathListCollapsedLines, "line")}`,
      ["grepResultPreview", "grepCollapsedLines", "findResultPreview", "lsResultPreview", "pathListCollapsedLines"],
    ),
  ];
  const current = getCurrent();
  return [
    group(
      "appearance",
      "Appearance",
      "Theme, syntax color, collapsed style, tool frames, timing, and path decoration.",
      (settings) =>
        `${settings.shikiTheme} · ${settings.toolCallCollapsedStyle} · syntax ${formatOnOff(settings.syntaxHighlighting)} · timing ${formatOnOff(settings.toolCallTiming)}`,
      ["shikiTheme", "syntaxHighlighting", "toolCallBackground", "toolCallCollapsedStyle", "toolCallTiming", "readLineNumbers", "pathIcons"],
    ),
    group(
      "outputPreviews",
      "Output previews",
      "Collapsed output/code visibility and preview lengths in preview style. Compact style hides ordinary previews until expanded.",
      (settings) =>
        `read ${formatOnOff(settings.readContentPreview)} · write ${formatOnOff(settings.writeContentPreview)} · edit ${formatOnOff(settings.editDiffPreview)} · bash ${formatOnOff(settings.bashResultPreview)}`,
      ["bashResultPreview"],
      outputGroups,
    ),
    {
      id: "tools",
      label: ENABLED_TOOLS_LABEL,
      description: "Toggle tool previews individually. Changes apply after /reload. Tools already owned by another extension are skipped automatically.",
      currentValue: enabledToolsSummary(new Set(current.tools), getCodePreviewToolStatuses(), requiredCodePreviewTools(current)),
      submenu: (_currentValue, done) => {
        const settings = getCurrent();
        return createToolPreviewSettingsSubmenu(settings.tools, done, theme, requiredCodePreviewTools(settings));
      },
    },

    group(
      "warningsSafety",
      "Warnings & safety",
      "Preview-only safety warnings for shell commands and secret-looking values.",
      (settings) => `bash ${formatOnOff(settings.bashWarnings)} · secrets ${formatOnOff(settings.secretWarnings)}`,
      ["bashWarnings", "secretWarnings"],
    ),
    group("advanced", "Advanced", "Settings file location and restore defaults.", () => "file & defaults", ["settingsFile", "resetToDefaults"]),
  ];
}

function createSettingItem(current: CodePreviewSettings, id: SettingsUiItemId, theme?: Theme): SettingsSurfaceItem {
  const definition: SettingItemDefinition = SETTING_ITEM_DEFINITIONS[id];
  const item: SettingItem = {
    id,
    label: definition.label,
    description: definition.description,
    currentValue: id === "settingsFile" ? abbreviateHomePath(getSettingsPath(), nodeDisplayHomeDirectory()) : formatSettingValue(current, id),
  };
  if (definition.values) item.values = [...definition.values];
  if (id === "shikiTheme") return { ...item, kind: "setting", submenu: (currentValue, done) => createThemeSelectSubmenu(currentValue, done, theme) };
  return item;
}
