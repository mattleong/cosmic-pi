import { createReadToolDefinition, type AgentToolResult, type MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Container, Text, type Component } from "@earendil-works/pi-tui";
import { keybindingHintsFixture, plainTheme } from "pi-cosmic-core/testing";
import { renderCompactChildren } from "../preview/compact-children";
import type { CompactChild, CompactSummary } from "../tools/compact-summary";
import { withCodePreviewShell } from "../tools/cooperative-tools";
export { plainTheme };

export const textResult = <Details = undefined>(text: string, details?: Details): AgentToolResult<Details | undefined> => ({
  content: [{ type: "text", text }],
  details,
});

export function compactChildren(
  entries: readonly CompactChild[],
  width = 80,
  options: { readonly all?: boolean; readonly layout?: "tree" | "flat"; readonly timing?: boolean; readonly total?: number; readonly frame?: number } = {},
): string[] {
  const { layout = "tree", timing = true, total = entries.length } = options;
  return renderCompactChildren({ entries, total }, plainTheme, width, {
    layout,
    timingEnabled: timing,
    all: options.all ?? false,
    animationFrame: options.frame,
  });
}

type ReadDefinition = ReturnType<typeof createReadToolDefinition>;

/**
 * A shell-wrapped tool for presentation tests: a `Demo call` heading, a `Demo result` body, the given compact summary, and an expanded body that shows
 * `Everything retained`, each replaceable. The shell captures its mode when wrapping, so build the tool after applying settings.
 */
export const demoShellTool = (
  summary: (phase: string) => CompactSummary,
  parts: {
    readonly call?: NonNullable<ReadDefinition["renderCall"]>;
    readonly result?: NonNullable<ReadDefinition["renderResult"]>;
    readonly expandedResult?: () => Component;
  } = {},
) =>
  withCodePreviewShell(
    {
      ...createReadToolDefinition("/project"),
      renderCall: parts.call ?? (() => new Text("Demo call", 0, 0)),
      renderResult: parts.result ?? (() => new Text("Demo result", 0, 0)),
    },
    {
      compactSummary: ({ phase }) => summary(phase),
      expandedContent: { renderCall: () => new Container(), renderResult: parts.expandedResult ?? (() => new Text("Everything retained", 0, 0)) },
    },
  );

type CustomMessage = Parameters<MessageRenderer>[0];

/** A displayed custom message, as Pi hands one to a message renderer. */
export const customMessage = (overrides: Partial<CustomMessage> = {}): CustomMessage => ({
  role: "custom",
  customType: "example-message",
  content: [{ type: "text", text: "FULL MODEL-FACING CONTENT" }],
  display: true,
  timestamp: 0,
  ...overrides,
});

/** The component a message renderer builds for a message, as Pi does each time it redraws one. */
export const mountMessage = (render: MessageRenderer, expanded: boolean, message: CustomMessage = customMessage()): Component =>
  render(message, { ...keybindingHintsFixture, expanded, outputPad: 1 }, plainTheme) ?? new Container();

/** The rows a message renderer draws for a message, collapsed or expanded. */
export const drawMessage = (render: MessageRenderer, expanded: boolean, message: CustomMessage = customMessage(), width = 80): readonly string[] =>
  mountMessage(render, expanded, message).render(width);
