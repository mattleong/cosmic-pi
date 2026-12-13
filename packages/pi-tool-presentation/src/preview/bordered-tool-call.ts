import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text, type TuiMouseEvent, visibleWidth, type Component } from "@earendil-works/pi-tui";
import * as Predicate from "effect/Predicate";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { lastDraw } from "./last-draw";
import type { CompactStatus } from "../tools/compact-summary";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { renderExpansionAffordance } from "pi-cosmic-ui/tool";

type BorderSlot = "call" | "result";

interface BorderState {
  call?: Component;
  result?: Component;
  shell?: BorderedToolCall;
  current?: BorderSlot | undefined;
  labels?: Partial<Record<BorderSlot, string | undefined>>;
  executionStarted?: boolean;
  partial?: boolean;
}

type BorderColorKey = "borderMuted" | "accent" | "warning" | "error";

const borderStateFor = Fn.memoize<object, BorderState>(() => ({}));

export function borderState({ state }: { readonly state: unknown }): BorderState {
  return Predicate.isObject(state) ? borderStateFor(state) : {};
}

/**
 * The label a slot's hidden-content hint recorded for the row while it was built, the result's before the call's. Bordered rows draw it in the bottom corner;
 * preview rows in the heading's tag.
 */
export const recordedExpandLabel = (state: BorderState): string | undefined => state.labels?.result ?? state.labels?.call;

/**
 * Builds a slot's body so the hints it draws record their labels for the row's frame. Outside any slot (`undefined`), a body draws its own hints instead of
 * labeling the border.
 */
export function renderWithBorderSlot<T>(state: BorderState, slot: BorderSlot | undefined, render: () => T): T {
  const previous = state.current;
  state.current = slot;
  if (slot && state.labels) state.labels[slot] = undefined;
  try {
    return render();
  } finally {
    state.current = previous;
  }
}

export function shouldRenderBorderResultSeparately(state: BorderState, isPartial: boolean): boolean {
  return state.partial === undefined || (state.partial !== isPartial && state.executionStarted === true);
}

export function borderColorKey(context: { isError: boolean; isPartial: boolean }): BorderColorKey {
  if (context.isError) return "error";
  if (context.isPartial) return "warning";
  return "borderMuted";
}

/** The border tone of a settled or live row from its strongest status. */
export function statusBorderColor(status: CompactStatus, isPartial: boolean): BorderColorKey {
  if (status === "cancelled" || status === "queued" || status === "paused") return "borderMuted";
  if (status === "warning" || status === "uncertain") return "warning";
  if (status === "attention") return "accent";
  return borderColorKey({ isError: status === "error", isPartial });
}

export function frameBorderShell(
  context: { state: unknown; isError: boolean; isPartial: boolean; expanded: boolean },
  theme: Theme,
  timingLabel: string | undefined,
): BorderedToolCall {
  const state = borderState(context);
  const shell = state.shell?.theme === theme ? state.shell : new BorderedToolCall(theme);
  shell.setContent(state.call, state.result, state, borderColorKey(context), timingLabel, context.expanded);
  state.shell = shell;
  return shell;
}

const RESET_ANSI = "\x1b[0m";

/** What a collapsed frame without a slot's label reveals on expansion, given the rows its call and result slots drew; undefined when it offers no expansion. */
export type BorderExpandFallback = (call: readonly string[], result: readonly string[]) => string | undefined;

export class BorderedToolCall implements Component {
  private readonly body = new Container();
  private call: Component | undefined;
  private result: Component | undefined;
  private borderColorKey: BorderColorKey = "borderMuted";
  private expandLabel: string | undefined;
  private expandFallback: BorderExpandFallback | undefined;
  private timingLabel: string | undefined;
  private expanded = false;
  private readonly cache = lastDraw((width: number) => this.renderUncached(width));
  readonly theme: Theme;

  constructor(theme: Theme) {
    this.theme = theme;
  }

  setContent(
    call: Component | undefined,
    result: Component | undefined,
    state: BorderState,
    color: BorderColorKey,
    timingLabel: string | undefined,
    expanded = false,
  ): void {
    this.expanded = expanded;
    this.body.clear();
    if (call) this.body.addChild(call);
    if (result) this.body.addChild(result);
    this.call = call;
    this.result = result;
    this.borderColorKey = color;
    this.expandLabel = recordedExpandLabel(state);
    this.timingLabel = timingLabel;
    this.cache.invalidate();
  }

  /** Labels the frame's corner with this label when no slot labeled it. */
  setExpandFallback(fallback: BorderExpandFallback | undefined): void {
    this.expandFallback = fallback;
    this.cache.invalidate();
  }

  render(width: number): readonly string[] {
    return this.cache.render(width);
  }

  handleMouse(event: TuiMouseEvent) {
    const framed = !this.expanded && event.width >= MIN_FRAMED_WIDTH;
    const width = Math.max(1, event.width - (framed ? 4 : 0));
    const x = event.x - (framed ? 2 : 0);
    const y = event.y - (framed ? 1 : 0);
    const height = event.height - (framed ? 2 : 0);
    if (x < 0 || x >= width || y < 0 || y >= height) return undefined;
    return this.body.handleMouse({ ...event, x, y, width, height });
  }

  invalidate(): void {
    this.cache.invalidate();
    this.body.invalidate();
  }

  private renderUncached(width: number): readonly string[] {
    if (this.expanded) {
      const rows = this.body.render(Math.max(1, width));
      return this.timingLabel ? [...rows, clipToWidth(this.theme.fg("muted", this.timingLabel), width)] : rows;
    }
    if (width < MIN_FRAMED_WIDTH) return this.body.render(Math.max(1, width));
    const innerWidth = width - 4;
    const border = (value: string) => this.theme.fg(this.borderColorKey, value);
    const timing = this.timingLabel ? ` ${this.theme.fg("muted", this.timingLabel)} ` : "";
    const call = this.call?.render(innerWidth) ?? [];
    const result = this.result?.render(innerWidth) ?? [];
    const label = this.expandLabel ?? this.expandFallback?.(call, result);
    const expand = label === undefined ? "" : ` ${this.theme.fg("dim", "▸")} `;
    return [
      renderBorder(width, border, "╭", "╮", timing),
      ...Arr.map([...call, ...result], (line) => this.frameLine(line, innerWidth, border)),
      renderBorder(width, border, "╰", "╯", expand),
    ];
  }

  private frameLine(line: string, innerWidth: number, border: (value: string) => string): string {
    const truncated = clipToWidth(line, innerWidth, "");
    const padding = Fn.pipe(" ", Str.repeat(Math.max(0, innerWidth - visibleWidth(truncated))));
    if (startsWithDiffBackground(truncated)) {
      return `${border("│")} ${truncated}${padding} \x1b[49m${border("│")}${RESET_ANSI}`;
    }
    return `${border("│")} ${truncated}${RESET_ANSI}${padding} ${border("│")}`;
  }
}

const MIN_FRAMED_WIDTH = 5;

function renderBorder(width: number, border: (value: string) => string, open: string, close: string, label: string): string {
  const innerWidth = width - 2;
  const labelWidth = visibleWidth(label);
  if (labelWidth === 0 || labelWidth > innerWidth) return border(`${open}${Fn.pipe("─", Str.repeat(innerWidth))}${close}`);
  return `${border(open)}${border(Fn.pipe("─", Str.repeat(innerWidth - labelWidth)))}${label}${border(close)}`;
}

function startsWithDiffBackground(line: string): boolean {
  return Fn.pipe(line, Str.startsWith("\x1b[48;2;")) && /^\d+;\d+;\d+m/.test(Fn.pipe(line, Str.slice(7)));
}

/**
 * A body's hint that the collapsed row hides its content, such as a read whose content preview is off; `row` is its render context, or anything carrying the
 * row's state. Inside a shell slot it records `label` for the row's tag or corner and draws nothing; elsewhere it draws `▸ label`.
 */
export function hiddenPreviewExpandHintForShell(row: { readonly state: unknown }, theme: Theme, label: string): string {
  const shellState = borderState(row);
  const slot = shellState.current;
  if (!slot) return renderExpansionAffordance(label, false, theme);
  (shellState.labels ??= {})[slot] = label;
  return "";
}

export function renderHiddenPreviewExpandHint(row: { readonly state: unknown }, theme: Theme, label: string): Component {
  const hint = hiddenPreviewExpandHintForShell(row, theme, label);
  return hint ? new Text(hint, 0, 0) : new Container();
}
