import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import * as Fn from "effect/Function";
import { lastDraw } from "./last-draw";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { clipToWidth, RUNNING_SPINNER_FRAMES, SUITE_STATUS_GLYPHS } from "pi-cosmic-ui/manager";
import { toolRunningLine, toolStatusLine } from "pi-cosmic-ui/tool";
import type { Component } from "@earendil-works/pi-tui";
import type { ToolRenderContext } from "../tools/renderers/shared/types";
import type { CompactSummary, CompactSummaryProvider } from "../tools/compact-summary";
import { capturePreviewCall, previewIssueRows, previewIssues, type PreviewFrames, type PreviewIssues } from "./preview-issues";
import { getCodePreviewAnimationFrame, withLastComponent } from "./tool-timing";
import { wrappedPreviewHeading } from "./preview-heading";
import { recordHeadingSubject, recordOwnCallHeading } from "./heading-coverage";
import { borderState, renderWithBorderSlot } from "./bordered-tool-call";
import { wrapPreviewHeading } from "./heading-wrap";
import { renderCompactIssues } from "./compact-issues";
import { compactHold, compactSingleLine, compactStatusIcon } from "./compact-row";
import type { ShellRenderBody } from "./tool-shell";

const BODY_INDENT = "  ";

/**
 * The preview body an expanded slot wraps. A renderer's next `lastComponent` must be its own prior component, never this slot, whose closures would otherwise
 * chain every earlier render context.
 */
export function unwrapPreviewExpanded(component: Component | undefined): Component | undefined {
  return component && (originals.get(component) ?? component);
}

const originals = new WeakMap<Component, Component>();

interface ContentCache {
  call?: Component;
  result?: Component;
  // The call slot reads the collapsed result to preserve any facts lost in expansion.
  collapsed?: ((width: number) => readonly string[]) | undefined;
}
const contentCache = Fn.memoize<object, ContentCache>(() => ({}));

/**
 * Both slots build their content-only bodies up front with independent lastComponent chains, so each knows what the other shows before either draws.
 * Composition waits for the draw: a valid summary can arrive after construction. A failed content-only callback permanently falls back to the tool's own
 * preview body.
 */
export function previewExpandedSlot<TArgs, TDetails, TState extends object>(
  frames: PreviewFrames<TArgs, TDetails, TState>,
  provider: CompactSummaryProvider<TArgs, TDetails, TState>,
  context: ToolRenderContext<TState, TArgs>,
  theme: Theme,
  original: Component,
  render: ShellRenderBody<TArgs, TState>,
  collapsed: ShellRenderBody<TArgs, TState>,
  slot: { name: "call"; title: string } | { name: "result"; timing: string | undefined },
): Component {
  const { state } = context;
  const cache = contentCache(state);
  const body = invokeHostCallback(() => render(withLastComponent(context, cache[slot.name])), undefined);
  if (body) cache[slot.name] = body;
  // Outside a border slot, so collapsed bodies draw hints instead of labeling the border.
  const own = renderWithBorderSlot(borderState(context), undefined, () => {
    if (slot.name === "call") return capturePreviewCall(collapsed, context);
    const result = invokeHostCallback(() => collapsed({ ...context, expanded: false, lastComponent: undefined }), undefined);
    cache.collapsed = result ? lastDraw((width: number) => invokeHostCallback(() => result.render(width), [])).render : undefined;
    return undefined;
  });

  const compose = (content: Component, width: number) => {
    const current = frames.latestFor(state);
    if (!current?.expanded) return undefined;
    const value = previewIssues(frames, provider, current);
    if (!value.summary) return undefined;
    if (slot.name === "result") {
      const rows = content.render(width);
      return slot.timing ? [...rows, clipToWidth(`${BODY_INDENT}${theme.fg("muted", slot.timing)}`, width, "")] : rows;
    }
    // The tool's own collapsed preview heading, falling back to the summary.
    const captured = own?.heading(width);
    recordOwnCallHeading(state, captured !== undefined);
    const heading = captured ?? wrappedPreviewHeading(slot.title, value.summary, theme, width);
    recordHeadingSubject(state, true, heading);
    const issues = previewIssueRows(value, theme, width, true, BODY_INDENT);
    const rows = content.render(width);
    const result = cache.result?.render(width) ?? [];
    const status = previewStatusRows(
      {
        value,
        collapsed: [...(own?.rows(width) ?? heading), ...previewIssueRows(value, theme, width, false, ""), ...(cache.collapsed?.(width) ?? [])],
        expanded: [...heading, ...issues, ...rows, ...result],
        issues,
        frame: getCodePreviewAnimationFrame(current),
        theme,
      },
      width,
    );
    return [...heading, ...status, ...issues, ...rows];
  };

  let failed = false;
  let active: Component | undefined;
  let height = 0;
  const wrapper: Component = {
    render(width) {
      let rows: readonly string[] | undefined;
      if (!failed && body)
        try {
          rows = compose(body, width);
        } catch {
          failed = true;
        }
      const shown = rows ?? original.render(width);
      active = rows ? body : original;
      height = shown.length;
      return shown;
    },
    handleMouse: (event) => (event.y < 0 || event.y >= height ? undefined : active?.handleMouse?.({ ...event, height })),
    invalidate() {
      original.invalidate();
      active?.invalidate();
    },
  };
  originals.set(wrapper, original);
  return wrapper;
}

const plainText = (rows: readonly string[]): string => Fn.pipe(stripTerminalControls(Arr.join(rows, " ")), Str.replace(/\s+/gu, " "), Str.toLowerCase);
const escapeRegExp = Str.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

// A wrapped row may break after these without a space, which joining the rows then adds.
const BREAK_AFTER = /(?<=[/\\_.-])/u;

/** A piece of a fact as a pattern that also matches it broken across a wrap. */
const piecePattern = (piece: string): string => Arr.join(Arr.map(Str.split(piece, BREAK_AFTER), escapeRegExp), " ?");

/**
 * Whether rows state the fact as whole words, regardless of case and of quotes around it, as an answer listed in a body states the quoted answer. The rows are
 * matched as the text they wrap, so a fact still matches across a wrap, even one after a path separator. A fact cut with `…` states only the words it keeps, so
 * whole text that continues past the cut states it too.
 */
function statesFact(rows: readonly string[], fact: string): boolean {
  const said = Fn.pipe(fact, Str.trim, Str.replace(/^["'“‘«]+|["'”’»]+$/gu, ""), Str.replace(/\s+/gu, " "), Str.toLowerCase);
  const pieces = Arr.filter(Arr.map(Str.split(said, "…"), Str.trim), Str.isNonEmpty);
  if (pieces.length === 0) return false;
  const start = Fn.pipe(said, Str.startsWith("…")) ? "" : "(?:^|[^\\p{L}\\p{N}])";
  const end = Fn.pipe(said, Str.endsWith("…")) ? "" : "(?:$|[^\\p{L}\\p{N}])";
  const body = Arr.join(Arr.map(pieces, piecePattern), ".*?");
  return new RegExp(`${start}${body}${end}`, "u").test(plainText(rows));
}

/** Lowercase state words begin a sentence capitalized; identifiers, paths, and model names, whose first word holds other characters, stay as written. */
const sentenceCase = (text: string): string =>
  /^\p{Ll}+(?:\s|$)/u.test(text) ? `${Str.toUpperCase(Fn.pipe(text, Str.slice(0, 1)))}${Fn.pipe(text, Str.slice(1))}` : text;

interface StatusInput {
  readonly value: PreviewIssues;
  /** Everything the collapsed row draws. */
  readonly collapsed: readonly string[];
  /** The expanded heading, issues, and bodies. */
  readonly expanded: readonly string[];
  /** The expanded issue rows. */
  readonly issues: readonly string[];
  readonly frame: number;
  readonly theme: Theme;
}

/** The fact a compact heading shows beside its glyph: its first counter, else its first metadata. */
const stateFact = (summary: CompactSummary | undefined): string => compactSingleLine(summary?.counters?.[0] ?? summary?.metadata?.[0] ?? "");

/** Each ` · ` part of that fact the collapsed row states and the expanded row doesn't. */
function keptFact({ value, collapsed, expanded }: StatusInput): string | undefined {
  const fact = stateFact(value.summary);
  const kept = Arr.filter(Arr.map(Str.split(fact, " · "), Str.trim), (part) => part !== "" && statesFact(collapsed, part) && !statesFact(expanded, part));
  return kept.length > 0 ? sentenceCase(Arr.join(kept, " · ")) : undefined;
}

/** Whether a cancelled row's collapsed `Cancelled`, drawn where it has no issues, gives way to issues only an expanded row shows, such as information. */
function cancelledLineReplaced({ value, theme }: StatusInput, width: number): boolean {
  const shown = (expanded: boolean) => renderCompactIssues(value.issues, theme, width, expanded, "").length > 0;
  return value.cancelled && !shown(false) && shown(true);
}

/** A live or held state, and the word and glyphs by which a heading or body already states it. */
const HELD_STATES = {
  running: { word: "running", glyphs: RUNNING_SPINNER_FRAMES },
  waiting: { word: "waiting", glyphs: [SUITE_STATUS_GLYPHS.waiting] },
  queued: { word: "queued", glyphs: [SUITE_STATUS_GLYPHS.queued] },
  paused: { word: "paused", glyphs: [SUITE_STATUS_GLYPHS.paused] },
} as const;
type HeldState = keyof typeof HELD_STATES;

// Indentation and box rules before a row's own text.
const ROW_LEAD = /^[\s│┌┬─╭╰]+/u;
// A tree branch leads a child's row, which states the child's state rather than the row's own.
const CHILD_BRANCH = /^\s*[├└]/u;

/**
 * Whether a row states the held state: at the body's own column, it begins with the state's glyph; at any depth, it opens with the state word capitalized
 * (`Paused by the user`) or a count of it (`1 paused`, `0/2 running`), or holds a later `·`-separated fact that begins with the word (`auth-review · waiting
 * for reply`). A nested row led by a glyph, such as a program's running call, and a tree branch state a child's state, not the row's. Prose that only mentions
 * the word, even at the start of a wrapped line, doesn't state the row's state.
 */
function statesHeld(rows: readonly string[], state: HeldState): boolean {
  const { word, glyphs } = HELD_STATES[state];
  const end = "(?:$|[^\\p{L}\\p{N}])";
  const opening = new RegExp(`^(?:${sentenceCase(word)}|\\d+(?:/\\d+)? ${word})${end}`, "u");
  const fact = new RegExp(`^(?:\\d+(?:/\\d+)? )?${word}${end}`, "iu");
  return Arr.some(rows, (row) => {
    const raw = stripTerminalControls(row);
    if (CHILD_BRANCH.test(raw)) return false;
    const plain = Fn.pipe(raw, Str.replace(ROW_LEAD, ""));
    const own = raw.length - Str.trimStart(raw).length <= BODY_INDENT.length;
    if (own && Arr.some(glyphs, (glyph) => Fn.pipe(plain, Str.startsWith(`${glyph} `)))) return true;
    const [first, ...rest] = Str.split(plain, " · ");
    return opening.test(first) || Arr.some(rest, (segment) => fact.test(Str.trim(segment)));
  });
}

/**
 * A preview heading carries no status glyph, so an expanded preview row states the row's state on its own line, which exists only so the state never disappears
 * on expansion. Issues carry state, so a row that shows any has no line, except a cancelled row whose collapsed `Cancelled` they replace. A live row says so,
 * and a waiting, queued, or paused row says so in its first counter or else first metadata, unless its heading or body already does; a cancelled, unconfirmed,
 * or other settled row keeps the fact its collapsed row states and the expanded row doesn't. The glyph is the state's own: a settled receipt is never marked as
 * a warning.
 */
function previewStatusRows(input: StatusInput, width: number): string[] {
  const { value, theme, issues, expanded } = input;
  if (issues.length > 0 && !cancelledLineReplaced(input, width)) return [];
  const { status, summary } = value;
  const hold = status === "pending" || status === "running" ? compactHold(summary) : undefined;
  const draw = () => {
    const state = hold ?? status;
    if (state === "pending") return undefined;
    if (state === "running") return statesHeld(expanded, state) ? undefined : toolRunningLine(theme, input.frame);
    if (state === "waiting" || state === "queued" || state === "paused") {
      const fallback = state === "waiting" ? "Waiting for reply" : sentenceCase(state);
      const text = sentenceCase(stateFact(summary)) || fallback;
      // Phrases count anywhere; bare state words count only where statesHeld finds them.
      if (statesHeld(expanded, state) || (Str.toLowerCase(text) !== state && statesFact(expanded, text))) return undefined;
      return state === "queued" ? theme.fg("muted", `${SUITE_STATUS_GLYPHS.queued} ${text}`) : toolStatusLine(theme, state, text);
    }
    const fact = keptFact(input);
    if (state === "cancelled") {
      const text = fact ?? (statesFact(expanded, "cancelled") ? undefined : "Cancelled");
      return text && toolStatusLine(theme, "stopped", text);
    }
    if (state === "uncertain") {
      const text = fact ?? (statesFact(expanded, "unconfirmed") ? undefined : "Outcome unconfirmed");
      return text && theme.fg("warning", `≈ ${text}`);
    }
    // Without issues, a warning outcome has nothing the line could be warning about.
    const glyph = state === "warning" ? "returned" : state;
    return fact && `${compactStatusIcon(glyph, theme, input.frame, false, summary?.messageIcon)} ${theme.fg("muted", fact)}`;
  };
  const line = draw();
  if (!line) return [];
  // Continuation rows hang beneath the text, past the glyph; a path breaks after a `/` and each
  // `·` fact stays whole, as in a heading.
  return Arr.map(wrapPreviewHeading(line, Math.max(1, width - BODY_INDENT.length)), (row) => clipToWidth(`${BODY_INDENT}${row}`, width, ""));
}
