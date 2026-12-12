import type {
  AgentToolResult,
  Theme,
  ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import { Container, visibleWidth, type Component } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import {
  endElide,
  expandedAuthoredText,
  expandedBody,
  expandedDetails,
  expandedFields,
  expandedText,
  getTextContent,
  previewIssuesSlot,
  previewMessageHeading,
  expandedSection,
  type ExpandedField,
  type PreviewMessageHeading,
} from "pi-code-previews";
import { countLabel, formatBytes } from "pi-cosmic-core/display";
import { clipToWidth, wrapFacts } from "pi-cosmic-ui/manager";
import {
  cachedComponent,
  composeToolComponent,
  renderExpansionAffordance,
  toolRunningLine,
} from "pi-cosmic-ui/tool";
import {
  PREVIEW_BODY_INDENT,
  sessionDetails,
  sessionText,
  statusLine,
  textBody,
} from "../display.ts";
import { MAX_READ_BYTES } from "../transport/protocol.ts";
import {
  SESSION_TOOL,
  type ListedSession,
  type SessionListContract,
  type SessionToolArgs,
  type SessionToolDetails,
  type SessionToolName,
} from "./contract.ts";
import {
  displayDirectory,
  distinctSessionLabels,
  knownAddresseeSubject,
  SESSION_STATE_GLYPHS,
  SESSION_STATE_LABELS,
  sessionSubject,
  type SessionNames,
} from "../identity.ts";
import { hasReply, NO_OTHER_SESSIONS, sessionToolDetails } from "./summary.ts";

/** What a settled result tells the call heading, which renders before it is known. */
export interface SessionRenderState {
  sessionTarget?: string | undefined;
}

/** The parts of Pi's render context these renderers read. */
interface RenderContext {
  readonly args: SessionToolArgs;
  readonly state: SessionRenderState;
  readonly expanded: boolean;
  readonly executionStarted: boolean;
  readonly isPartial: boolean;
}

const MAX_COLLAPSED_SESSIONS = 6;

/** `Message → web work` and `Reply ← web work`, as the suite names messages between agents. */
const heading = (tool: SessionToolName, target: string): PreviewMessageHeading => {
  if (tool === SESSION_TOOL.list) return { title: "Sessions" };
  if (tool === SESSION_TOOL.send) return { title: target ? "Message →" : "Message", name: target };
  return { title: target ? "Reply ←" : "Reply", name: target };
};

/** The message a send carries, from its arguments: bounded collapsed, a complete section expanded. */
const callBody = (args: SessionToolArgs, theme: Theme, expanded: boolean): Component => {
  const message = args.message ?? "";
  if (!Str.isNonEmpty(message)) return new Container();
  return expanded
    ? expandedAuthoredText(theme, "Message", sessionText(message))
    : textBody(message, theme, false, PREVIEW_BODY_INDENT);
};

/**
 * The heading names the session, by name once a result says it; a send's message follows it.
 * The heading reads the render state when it draws, after the result renderer has stored it, and
 * stays one row collapsed so a long name never runs into the message.
 */
export const renderSessionCall =
  (tool: SessionToolName, names?: SessionNames) =>
  (args: SessionToolArgs, theme: Theme, context: RenderContext): Component => {
    const { state } = context;
    const running = context.executionStarted && context.isPartial;
    const header = previewMessageHeading(
      () => heading(tool, state.sessionTarget ?? knownAddresseeSubject(args.to, names)),
      theme,
      context,
    );
    const runningLine = composeToolComponent((width) =>
      running && width >= 1 ? [toolRunningLine(theme)] : [],
    );
    const message =
      tool === SESSION_TOOL.send ? callBody(args, theme, context.expanded) : undefined;
    // Issues follow the heading, so an expanded preview row reuses only the heading above them.
    return expandedBody(header, previewIssuesSlot(context), runningLine, message);
  };

const STATE_COLORS = {
  idle: { text: "muted", glyph: "success" },
  busy: { text: "accent", glyph: "accent" },
  unavailable: { text: "warning", glyph: "warning" },
  unresponsive: { text: "warning", glyph: "warning" },
  unreachable: { text: "warning", glyph: "error" },
} as const;

const FACT_SEPARATOR = " · ";
/** A label cut to make room for its state keeps whole words, however much room that gives up. */
const WHOLE_WORDS = 1;

/** Two columns past a fact row's hang, so a wrapped name never reads as its directory's row. */
const NAME_HANGING = "    ";
const FACT_HANGING = "  ";
const FACT_MARKER = "·";

/** Facts wrapped by `wrapFacts`, whose plain `·` leading a row that starts a fact is dimmed like the separators. */
const wrappedFacts = (facts: string, width: number, hanging: string, theme: Theme): string[] =>
  Arr.map(wrapFacts(facts, width, hanging), (row, index) => {
    const body = Str.trimStart(row);
    if (index === 0 || !Fn.pipe(body, Str.startsWith(`${FACT_MARKER} `))) return row;
    const indent = Fn.pipe(row, Str.slice(0, row.length - body.length));
    return `${indent}${theme.fg("dim", FACT_MARKER)}${Fn.pipe(body, Str.slice(FACT_MARKER.length))}`;
  });

/** Collapsed names make room for the facts. Expanded names wrap with a deeper hang, then
 * the facts continue on the last name row and hang two columns beneath it. */
function listedRows(
  session: ListedSession,
  label: string,
  theme: Theme,
  width: number,
  expanded: boolean,
): string[] {
  const { state } = session;
  const colors = STATE_COLORS[state];
  const glyph = theme.fg(colors.glyph, SESSION_STATE_GLYPHS[state]);
  const facts = [
    theme.fg(colors.text, SESSION_STATE_LABELS[state]),
    ...(session.duplicate ? [theme.fg("warning", "duplicate id")] : []),
    ...(expanded ? [theme.fg("muted", displayDirectory(session.cwd))] : []),
  ];
  const withFacts = (name: string) => Arr.join([name, ...facts], theme.fg("dim", FACT_SEPARATOR));
  const named = (text: string) => `${glyph} ${theme.fg("toolOutput", text)}`;
  if (!expanded) {
    const room =
      width -
      visibleWidth(`${SESSION_STATE_GLYPHS[state]} `) -
      Arr.reduce(facts, 0, (total, fact) => total + FACT_SEPARATOR.length + visibleWidth(fact));
    const shown = room > 1 ? endElide(label, room, WHOLE_WORDS) : label;
    return [clipToWidth(withFacts(named(shown)), width)];
  }
  const name = named(label);
  const rows = visibleWidth(name) <= width ? [name] : wrapFacts(name, width, NAME_HANGING);
  const last = rows.pop() ?? "";
  return [...rows, ...wrappedFacts(withFacts(last), width, FACT_HANGING, theme)];
}

const NO_SESSIONS = Str.capitalize(NO_OTHER_SESSIONS);

/**
 * Expanded, every session on its own wrapped row; full ids close in `Details`. A compact heading
 * already says when there are none.
 */
const listExpanded = (details: SessionListContract, theme: Theme, compact: boolean): Component => {
  if (details.sessions.length === 0)
    return compact
      ? new Container()
      : expandedText(theme, undefined, [{ text: NO_SESSIONS, tone: "muted" }]);
  const labels = distinctSessionLabels(details.sessions);
  const label = (index: number) => labels[index] ?? "";
  const rows = cachedComponent((width) => [
    ...Arr.flatMap(details.sessions, (session, index) =>
      listedRows(session, label(index), theme, width, true),
    ),
    ...(details.omitted > 0 ? [theme.fg("muted", `and ${details.omitted} more`)] : []),
  ]);
  // A compact heading only counts the sessions, so the list is labeled; a preview heading names it.
  return expandedBody(
    expandedSection(theme, compact ? "Sessions" : undefined, rows),
    expandedDetails(
      theme,
      Arr.map(details.sessions, (session, index) => `${label(index)} · ${session.sessionId}`),
    ),
  );
};

const listBody = (details: SessionListContract, theme: Theme): Component => {
  if (details.sessions.length === 0) return statusLine(NO_SESSIONS, theme);
  const labels = distinctSessionLabels(details.sessions);
  const shown = details.sessions.slice(0, MAX_COLLAPSED_SESSIONS);
  const hidden = details.sessions.length - shown.length + details.omitted;
  return cachedComponent((width) => {
    const rows = Arr.flatMap(shown, (session, index) =>
      listedRows(session, labels[index] ?? sessionSubject(session), theme, width, false),
    );
    if (hidden > 0)
      rows.push(
        clipToWidth(
          renderExpansionAffordance(countLabel(hidden, "more session"), false, theme),
          width,
          "",
        ),
      );
    return rows;
  });
};

/** How a recipient reads a message, worth saying only when it waits; a woken one reads it now. */
const DELIVERY_STATUS = {
  woken: undefined,
  queued: "Queued until its current turn ends",
  held: "Held until its user's next prompt",
} as const;

/** A compact heading already states a read's state and whether it found a reply. */
function content(
  details: SessionToolDetails,
  args: SessionToolArgs,
  theme: Theme,
  expanded: boolean,
  compact = false,
): Component {
  if (details.tool === SESSION_TOOL.list)
    return expanded ? listExpanded(details, theme, compact) : listBody(details, theme);
  const identity = expanded
    ? sessionDetails(theme, details.session ?? { sessionId: args.to ?? "" })
    : undefined;
  if ("outcome" in details) {
    const status =
      details.outcome === "delivered" ? DELIVERY_STATUS[details.disposition] : undefined;
    if (!status) return identity ?? new Container();
    return expanded
      ? expandedBody(expandedFields(theme, [{ label: "Delivery", lines: [status] }]), identity)
      : statusLine(status, theme);
  }
  const reply = hasReply(details) ? details.text : undefined;
  if (!expanded) {
    const status = Arr.filter(
      [reply === undefined ? "No reply yet" : "", details.state === "busy" ? "Still working" : ""],
      Str.isNonEmpty,
    );
    return expandedBody(
      reply === undefined ? undefined : textBody(reply, theme, false, PREVIEW_BODY_INDENT),
      status.length ? statusLine(Arr.join(status, " · "), theme) : undefined,
    );
  }
  const fields: ExpandedField[] = [];
  if (!compact) {
    if (reply === undefined)
      fields.push({ label: "Reply", lines: [{ text: "No reply yet", tone: "muted" }] });
    fields.push({ label: "State", lines: [SESSION_STATE_LABELS[details.state]] });
  }
  if (details.truncated)
    fields.push({ label: "Length", lines: [`Cut to the first ${formatBytes(MAX_READ_BYTES)}`] });
  return expandedBody(
    expandedAuthoredText(theme, "Reply", reply && sessionText(reply)),
    expandedFields(theme, fields),
    identity,
  );
}

/** A result whose details don't decode shows the text the agent read, as before. */
const fallbackText = (result: AgentToolResult<unknown>, theme: Theme): Component =>
  expandedText(
    theme,
    undefined,
    Fn.pipe(getTextContent(result.content), Str.replace(/\n+$/u, ""), Str.split("\n")),
  );

export const renderSessionResult =
  (tool: SessionToolName) =>
  (
    result: AgentToolResult<unknown>,
    options: { readonly expanded: boolean; readonly isPartial: boolean },
    theme: Theme,
    context: RenderContext,
  ): Component => {
    if (options.isPartial) return new Container();
    const details = sessionToolDetails(tool, result);
    context.state.sessionTarget =
      details && "session" in details && details.session
        ? sessionSubject(details.session)
        : undefined;
    if (!details) return options.expanded ? fallbackText(result, theme) : new Container();
    return content(details, context.args, theme, options.expanded);
  };

/** Content compact expansion shows below the shared heading and issues. */
export const sessionExpandedContent = (tool: SessionToolName) => ({
  renderCall: (args: SessionToolArgs, theme: Theme): Component =>
    tool === SESSION_TOOL.send ? callBody(args, theme, true) : new Container(),
  renderResult: (
    result: AgentToolResult<unknown>,
    _options: ToolRenderResultOptions,
    theme: Theme,
    context: RenderContext,
  ): Component => {
    const details = sessionToolDetails(tool, result);
    return details
      ? content(details, context.args, theme, true, true)
      : fallbackText(result, theme);
  },
});
