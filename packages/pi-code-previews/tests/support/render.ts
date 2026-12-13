import type { Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import type { CodePreviewSettings } from "pi-tool-presentation";
import { applyPresentationSettings } from "pi-tool-presentation/testing";
import type { BuiltinCompactProjectionInput } from "../../src/tools/builtin-projection";
import type { BuiltinCompactTool } from "../../src/tools/builtin-subject";
import { createBuiltinPreviewRenderers } from "../../src/tools/renderers/registration";
import { getEnabledCodePreviewTools } from "../../src/tools/selection";
export { stripAnsi } from "pi-cosmic-core";
export { plainTheme } from "pi-cosmic-core/testing";
export { customMessage, demoShellTool, drawMessage, mountMessage, textResult } from "pi-tool-presentation/testing";

export function renderComponent(component: Component, width = 100): string {
  return Arr.join(component.render(width), "\n");
}

export { getTextContent as resultText } from "../../src/tools/data/results";

export const previewBodiesDisabled = {
  readContentPreview: false,
  writeContentPreview: false,
  editDiffPreview: false,
  grepResultPreview: false,
  findResultPreview: false,
  lsResultPreview: false,
} satisfies Partial<CodePreviewSettings>;

export function failingRenderer(failure: string, lines: string[] = []): () => Component {
  return () => {
    if (failure === "factory") throw new Error("renderer construction failed");
    return {
      render: () => {
        if (failure === "draw") throw new Error("renderer drawing failed");
        return lines;
      },
      invalidate() {},
    };
  };
}

export const builtinRenderers = (name: BuiltinCompactTool, selfShell = false) =>
  createBuiltinPreviewRenderers(name, {
    cwd: "/project",
    selfShell,
    scheduleAnimation: () => () => undefined,
    enabledTools: [...getEnabledCodePreviewTools()],
  });

/** How many times `phrase` occurs in `text`. */
export const occurrences = (text: string, phrase: string): number => Str.split(text, phrase).length - 1;

/** Applies a collapsed style and row background for the test at hand. */
export const applyRowStyle = (style: CodePreviewSettings["toolCallCollapsedStyle"], background: CodePreviewSettings["toolCallBackground"] = "off") =>
  applyPresentationSettings({ toolCallCollapsedStyle: style, toolCallBackground: background });

/** The policy and evidence defaults a builtin projection input starts from. */
export const builtinProjectionPolicy = {
  phase: "settled",
  beforeWrite: { kind: "unknown" },
  secretWarnings: true,
  bashWarnings: true,
  secretScanChars: 8000,
  maxWriteDiffBytes: 100000,
  maxWriteDiffChangedLineCells: 10000,
} satisfies Partial<BuiltinCompactProjectionInput>;
