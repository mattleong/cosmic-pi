import { themeNames } from "@shikijs/themes";
import * as Schema from "effect/Schema";
import * as Struct from "effect/Struct";
import { ALL_CODE_PREVIEW_TOOLS, type CodePreviewToolName } from "../tools/names";

export const DIFF_BACKGROUND_INTENSITIES = ["off", "subtle", "medium"] as const;
export const DIFF_WORD_EMPHASES = ["all", "smart", "off"] as const;
export const TOOL_CALL_BACKGROUND_MODES = ["on", "border", "off"] as const;
export const TOOL_CALL_COLLAPSED_STYLES = ["preview", "compact"] as const;
export const PATH_ICON_MODES = ["unicode", "nerd", "off"] as const;

const PositiveIntegerSchema = Schema.Int.check(Schema.isGreaterThan(0));

export const CodePreviewSettingsSchema = Schema.Struct({
  shikiTheme: Schema.String.check(Schema.makeFilter((theme) => themeNames.includes(theme))),
  diffIntensity: Schema.Literals(DIFF_BACKGROUND_INTENSITIES),
  wordEmphasis: Schema.Literals(DIFF_WORD_EMPHASES),
  toolCallBackground: Schema.Literals(TOOL_CALL_BACKGROUND_MODES),
  toolCallCollapsedStyle: Schema.Literals(TOOL_CALL_COLLAPSED_STYLES),
  toolCallTiming: Schema.Boolean,
  // Each tool's on/off setting precedes its line count, so listings read that way.
  readContentPreview: Schema.Boolean,
  readCollapsedLines: PositiveIntegerSchema,
  writeContentPreview: Schema.Boolean,
  writeCollapsedLines: PositiveIntegerSchema,
  editDiffPreview: Schema.Boolean,
  editCollapsedLines: Schema.Union([PositiveIntegerSchema, Schema.Literal("all")]),
  grepResultPreview: Schema.Boolean,
  grepCollapsedLines: PositiveIntegerSchema,
  findResultPreview: Schema.Boolean,
  lsResultPreview: Schema.Boolean,
  pathListCollapsedLines: PositiveIntegerSchema,
  readLineNumbers: Schema.Boolean,
  bashResultPreview: Schema.Boolean,
  bashWarnings: Schema.Boolean,
  syntaxHighlighting: Schema.Boolean,
  secretWarnings: Schema.Boolean,
  pathIcons: Schema.Literals(PATH_ICON_MODES),
  tools: Schema.Array(Schema.Literals(ALL_CODE_PREVIEW_TOOLS)),
});

type SchemaSettings = typeof CodePreviewSettingsSchema.Type;
type Mutable<T> = { -readonly [K in keyof T]: T[K] };
export type CodePreviewSettings = Omit<Mutable<SchemaSettings>, "tools"> & { tools: CodePreviewToolName[] };
export type DiffWordEmphasis = SchemaSettings["wordEmphasis"];
export type ToolCallBackgroundMode = SchemaSettings["toolCallBackground"];
export type ToolCallCollapsedStyle = SchemaSettings["toolCallCollapsedStyle"];
export type PathIconMode = SchemaSettings["pathIcons"];
export type CodePreviewEditableSettingId = Exclude<keyof CodePreviewSettings, "tools"> | "resetToDefaults";

export const CODE_PREVIEW_SETTING_KEYS = Object.freeze(Struct.keys(CodePreviewSettingsSchema.fields));

export const isCodePreviewSettingKey = Schema.is(Schema.Literals(CODE_PREVIEW_SETTING_KEYS));
