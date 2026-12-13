import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type Component } from "@earendil-works/pi-tui";
import { expandedList, listingRows } from "./render-preview.ts";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { clipToWidth, managerActivityColor } from "pi-cosmic-ui/manager";
import { composeToolComponent } from "pi-cosmic-ui/tool";
import * as Schema from "effect/Schema";
import { expandedAuthoredText, expandedBody, expandedFields, expandedText, headingShowedSubject } from "pi-tool-presentation";
import * as Str from "effect/String";
import { agentTextBlockLines, expandedFactDetails, expandedRowsBody, factRowLines } from "../ui/agent-text.ts";
import { agentFactLines, savedAgentFactLines } from "../ui/run-facts.ts";
import { runRowStateLabel, runStateColor, runStateLabel, runStateSnapshotGlyph, SNAPSHOT_RUNNING_GLYPH } from "../ui/run-state.ts";
import { joinFacts } from "./text-fragments.ts";
import { quotesWhole } from "./compact-run-issues.ts";
import {
  RunStateSchema,
  type AgentListDetails as ListDetails,
  type AgentReadDetails as ReadDetails,
  type AgentSendDetails as SendDetails,
} from "./details-schema.ts";

/** Columns a listed agent's row nests beneath its parent's. */
const NESTED_ROW_INDENT = 2;
type AgentState = ReadDetails["agents"][number]["state"];

const isRunState = Schema.is(RunStateSchema);

/** A run state in words; the main agent's states read as they are. */
export const agentStateLabel = (state: string): string => (isRunState(state) ? runStateLabel(state) : state);

/** The glyph, tone, and label of a run's state or the main agent's. The label omits what the glyph already says. */
const agentStatePresentation = (state: AgentState) => {
  if (isRunState(state)) return { glyph: runStateSnapshotGlyph(state), tone: runStateColor(state), label: runRowStateLabel(state) };
  if (state === "busy") return { glyph: SNAPSHOT_RUNNING_GLYPH, tone: managerActivityColor("running"), label: "busy" };
  return { glyph: "•", tone: "muted" as const, label: state };
};

// Short words for the heading; expansion explains them.
const SEND_STATUS: Record<NonNullable<SendDetails["mainState"]>, readonly [word: string, explanation: string] | undefined> = {
  idle: undefined,
  busy: ["queued", "It reads the message when its current turn ends"],
  held: ["held", "It reads the message once you answer or send the next prompt"],
};

const sendOutcome = (details: SendDetails): readonly [string, string] | undefined => {
  switch (details.disposition) {
    case "answered":
      return ["answered", "Answered its pending question"];
    case "resumed":
      return ["resumed", "Resumed the finished run with this message as its next assignment"];
    case "guided":
      if (details.mainState !== undefined) return SEND_STATUS[details.mainState];
      return details.parked ? ["queued", "It reads the message once its own question is answered"] : undefined;
  }
  return Fn.absurd(details.disposition);
};

/** A send's outcome in a word, only when it departs from a plain delivery. */
export const sendStatus = (details: SendDetails): string | undefined => sendOutcome(details)?.[0];

/**
 * A send's outcome: collapsed, a word only when it departs from a plain delivery; expanded, what the recipient does with the message and, in Details, who it
 * is.
 */
export const renderSendResult = (details: SendDetails, expanded: boolean, theme: Theme): Component => {
  const outcome = sendOutcome(details);
  if (!expanded) return composeToolComponent((width) => (outcome ? [clipToWidth(theme.fg("muted", outcome[0]), Math.max(1, width))] : []));
  return expandedBody(
    expandedFields(theme, [{ label: "Delivery", lines: outcome ? [outcome[1]] : [] }]),
    expandedFactDetails(theme, details.to === details.name ? [] : agentFactLines(details.name, [details.to])),
  );
};

/** One agent: collapsed, a clipped row; expanded, its whole task wraps beneath its name. */
const listRowLines = (entry: NonNullable<ListDetails["entries"]>[number], width: number, theme: Theme, expanded: boolean): string[] => {
  const { glyph, tone, label } = agentStatePresentation(entry.state);
  const indent = NESTED_ROW_INDENT * (entry.kind === "main" ? 0 : Math.max(0, (entry.depth ?? 1) - 1));
  // A question is the run's own state, in its tone; other statuses flag a problem.
  const statusTone = entry.state === "waiting_for_parent" ? tone : "warning";
  return factRowLines(
    [
      [glyph, tone],
      [" "],
      [sanitizeTerminalLine(entry.name), "toolTitle"],
      // The state word beside a glyph that doesn't say it, as agent_read and agent_await show it.
      [label !== undefined && label !== entry.status ? ` · ${label}` : "", "muted"],
      [entry.status ? ` · ${sanitizeTerminalLine(entry.status)}` : "", statusTone],
      [entry.task ? ` · ${sanitizeTerminalLine(entry.task)}` : "", "muted"],
    ],
    width,
    theme,
    expanded,
    // A wrapped row hangs two past its children's column, so its task never reads as a child.
    { indent, hang: visibleWidth(`${glyph} `) + NESTED_ROW_INDENT },
  );
};

export const renderListResult = ({ entries, agentCount }: ListDetails, expanded: boolean, theme: Theme): Component => {
  const render = listingRows(theme, expanded, entries, "agent", listRowLines, agentCount);
  // An empty listing says so once: here collapsed, beside a preview heading without a counter.
  if (!expanded) return composeToolComponent((width) => [...(entries.length ? [] : [theme.fg("muted", "no agents")]), ...render(Math.max(1, width))]);
  return expandedList(
    theme,
    "Agents",
    entries.length ? render : undefined,
    Arr.flatMap(entries, (entry) => (entry.kind === "main" ? [] : agentFactLines(entry.name, [entry.facts]))),
  );
};

const READ_SOURCE_NOTES = { report: "report", error: "failure", assistant: undefined, question: undefined } as const;

const READ_SOURCE_LABELS = { report: "Report", error: "Error", assistant: "Message", question: "Question" } as const;

/** An agent's notes, then what its words lack: any at all, or the part past a shown copy's limit. */
const readNotes = (agent: ReadDetails["agents"][number], textShown: boolean): string[] => [
  ...(agent.notes ?? []),
  ...(agent.text === undefined && !agent.notes?.length ? [agent.source === "report" ? "Report saved to a file" : "No message yet"] : []),
  ...(agent.textCut && textShown ? ["Shown up to its display limit"] : []),
];

/**
 * One agent read, expanded: its heading names it and states its state, so the body is its words under a label naming what they are, then its notes and
 * `Details`. A question its issue quotes whole shows only there.
 */
const singleReadBody = (agent: ReadDetails["agents"][number], theme: Theme, text: string | undefined, facts: readonly string[]): Component => {
  const source = agent.source ?? "assistant";
  const notes = readNotes(agent, text !== undefined);
  return expandedBody(
    text === undefined
      ? undefined
      : source === "error"
        ? expandedText(theme, READ_SOURCE_LABELS.error, Str.split(text, "\n"))
        : expandedAuthoredText(theme, READ_SOURCE_LABELS[source], text),
    expandedText(theme, undefined, Arr.map(notes, sanitizeTerminalLine), "muted"),
    expandedFactDetails(theme, facts),
  );
};

/** Undefined when saved details carry no display copies; their content then renders as text. */
export const renderReadResult = (details: ReadDetails, expanded: boolean, theme: Theme, headingState?: WeakKey): Component | undefined => {
  const agents = details.agents;
  // Details saved before display copies existed fall back to the text the agent read.
  if (agents.length > 0 && Arr.every(agents, (agent) => agent.textStatus === "text" && agent.text === undefined)) return undefined;
  const [only] = agents;
  const single = expanded && only !== undefined && agents.length === 1;
  // Expanded, several reports read as one labelled list, whose label says what each row holds.
  const allReports = Arr.every(agents, (agent) => agent.source === "report");
  const blocks = Arr.map(agents, (agent) => {
    const { glyph, tone, label } = agentStatePresentation(agent.state);
    // A failed run's words are its failure, which its state already says.
    const source =
      agent.source === undefined || (agent.source === "error" && agent.state === "failed") || (expanded && allReports)
        ? undefined
        : READ_SOURCE_NOTES[agent.source];
    // A question is its issue's quote; expansion adds the whole of a long one.
    const hidden = agent.source === "question" && (!expanded || agent.text === undefined || quotesWhole(agent.text));
    return { glyph, tone, name: agent.name, status: joinFacts(label, source), text: hidden ? undefined : agent.text, notes: readNotes(agent, !hidden) };
  });
  const rows = (width: number) => agentTextBlockLines(blocks, width, theme, expanded);
  if (!expanded) return composeToolComponent(rows);
  const facts = Arr.flatMap(agents, (agent) => (agent.facts === undefined ? [] : savedAgentFactLines(agent.name, agent.facts)));
  if (!single) return expandedList(theme, allReports ? "Reports" : "Agents", agents.length ? rows : undefined, facts);
  const listed = expandedRowsBody(theme, rows, facts);
  // The heading draws first: one that named the agent leaves the body only its words.
  const alone = singleReadBody(only, theme, blocks[0]?.text, facts);
  return composeToolComponent((width) => (headingState !== undefined && headingShowedSubject(headingState) ? alone.render(width) : listed.render(width)));
};
