import { ON_OFF_VALUES } from "../../config/values";
import {
  DIFF_BACKGROUND_INTENSITIES,
  DIFF_WORD_EMPHASES,
  PATH_ICON_MODES,
  TOOL_CALL_BACKGROUND_MODES,
  TOOL_CALL_COLLAPSED_STYLES,
  type CodePreviewEditableSettingId,
} from "../../config/schema";

export type SettingsUiItemId = CodePreviewEditableSettingId | "settingsFile";

/** One setting's single name, used on every surface: rows, lock reasons, health, and status. */
export interface SettingItemDefinition {
  label: string;
  description: string;
  values?: readonly [string, ...string[]];
  /** What a free-form value must be, phrased to follow the label, as a rejected value states it. */
  rule?: string;
}

const toggle = (label: string, description: string) => ({
  label,
  description,
  values: ON_OFF_VALUES,
});

const resultToggle = (label: string, subject: string) =>
  toggle(
    label,
    `Show ${subject} in tool results. Turn off to hide collapsed output while still allowing expanded output.`,
  );

const previewLines = (
  label: string,
  subject: string,
  values: NonNullable<SettingItemDefinition["values"]>,
) => ({
  label,
  description: `Maximum ${subject} lines shown before collapsing.`,
  values,
});

export const SETTING_ITEM_DEFINITIONS = {
  shikiTheme: {
    label: "Syntax theme",
    description: "Theme used for Shiki syntax highlighting in code previews.",
    rule: "must be a Shiki theme name, such as dark-plus or github-dark",
  },
  diffIntensity: {
    label: "Diff background",
    description: "Background intensity for added and removed edit diff lines.",
    values: DIFF_BACKGROUND_INTENSITIES,
  },
  wordEmphasis: {
    label: "Word diff emphasis",
    description:
      "Highlight changed words inside edit diffs. All mode is the default; smart suppresses low-signal punctuation and wrapper syntax.",
    values: DIFF_WORD_EMPHASES,
  },
  toolCallBackground: {
    label: "Tool call background",
    description:
      "on fills each tool row with Pi's status color, border draws only a colored frame around it, and off shows the row with neither. Changes apply after /reload.",
    values: TOOL_CALL_BACKGROUND_MODES,
  },
  toolCallCollapsedStyle: {
    label: "Collapsed tool calls",
    description:
      "Keep previews or use one-row compact summaries. Compact hides ordinary previews until expanded but keeps important notices visible. Changes apply after /reload.",
    values: TOOL_CALL_COLLAPSED_STYLES,
  },
  toolCallTiming: toggle(
    "Tool call timing",
    "Show elapsed duration inline in compact summaries, in the result footer, or in the top-right border when border mode is enabled.",
  ),
  readContentPreview: toggle(
    "Read content",
    "Show file contents in read results. Turn off to hide collapsed output while still allowing expanded output.",
  ),
  readCollapsedLines: previewLines("Read preview lines", "read result", ["10", "20", "40", "80"]),
  writeContentPreview: toggle(
    "Write content",
    "Show write content and write diffs. Turn off to hide collapsed code previews while still allowing expanded output.",
  ),
  writeCollapsedLines: previewLines("Write preview lines", "write content", [
    "10",
    "20",
    "40",
    "80",
  ]),
  editDiffPreview: toggle(
    "Edit diff",
    "Show proposed and applied edit diffs. Turn off to hide collapsed diff previews while still allowing expanded output.",
  ),
  editCollapsedLines: {
    label: "Edit preview lines",
    description:
      "Maximum edit diff lines shown before collapsing. `all` matches pi's built-in edit diff behavior.",
    values: ["all", "60", "100", "160", "240"],
  },
  grepResultPreview: resultToggle("Grep results", "grep matches"),
  grepCollapsedLines: previewLines("Grep preview lines", "grep result", [
    "10",
    "15",
    "25",
    "40",
    "80",
  ]),
  findResultPreview: resultToggle("Find results", "find paths"),
  lsResultPreview: resultToggle("Ls entries", "ls entries"),
  pathListCollapsedLines: previewLines("Path preview lines", "find and ls result", [
    "10",
    "20",
    "40",
    "80",
    "120",
  ]),
  readLineNumbers: toggle("Read line numbers", "Show line numbers in read previews."),
  bashResultPreview: toggle(
    "Bash output",
    "Show successful bash output. Turn off to hide collapsed output while still allowing expanded output, running state, and errors.",
  ),
  bashWarnings: toggle(
    "Bash visual warnings",
    "Show preview-only warnings for potentially destructive shell commands.",
  ),
  syntaxHighlighting: toggle(
    "Syntax highlighting",
    "Use Shiki token colors in code previews. Turn off for plainer, lower-noise previews.",
  ),
  secretWarnings: toggle(
    "Secret warnings",
    "Show preview-only warnings when read, write, or bash output looks like it may contain secrets.",
  ),
  pathIcons: {
    label: "Find/ls path icons",
    description: "Choose icons for find and ls path-list previews. Nerd mode requires a Nerd Font.",
    values: PATH_ICON_MODES,
  },
  settingsFile: {
    label: "Settings file",
    description: "Settings are stored globally in this file.",
  },
  resetToDefaults: {
    label: "Restore defaults",
    description: "Restore appearance and tool defaults. Choose reset now to confirm.",
    values: ["keep current", "reset now"],
  },
} as const satisfies Record<SettingsUiItemId, SettingItemDefinition>;
