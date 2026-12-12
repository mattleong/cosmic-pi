import { fastModeMark } from "pi-better-openai/fast-models";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import { joinFacts } from "./text-fragments.ts";
import * as Str from "effect/String";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { countLabel } from "pi-cosmic-core/display";
import { sanitizeTerminalLine } from "pi-cosmic-core/security";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { formatRunRoute } from "../ui/run-presentation.ts";
import { composeToolComponent as renderComponent } from "pi-cosmic-ui/tool";
import type {
  ModelsDetails,
  RunActionDetails,
  SubagentAgentRouteCard as AgentRouteCard,
  SubagentProfileCandidateCard,
  SubagentProfileRouteCard,
} from "./details-schema.ts";
import { expandedRowsBody, factRowLines } from "../ui/agent-text.ts";
import { cardFactLines, stateGroupLines } from "./render-run-cards.ts";
import { findOrUndefined } from "pi-cosmic-core/array";
import { listingRows } from "./render-preview.ts";

/** A parent model and the profile's default effort. */
type InheritedRoute = Readonly<{ model?: string | undefined; effort?: string | undefined }>;

/**
 * A candidate's model and effort. One that runs on the caller's model reads as the model it inherits, `inherit (provider/model)`, with the effort it pins, as
 * other routes read.
 */
const candidateRoute = (candidate: SubagentProfileCandidateCard, inherited: InheritedRoute): string => {
  const openaiFastMode = candidate.status === "eligible" && candidate.openaiFastMode;
  const parent = candidate.model === "parent";
  const model = parent
    ? inherited.model === undefined
      ? "inherit"
      : `inherit (${sanitizeTerminalLine(inherited.model)})`
    : sanitizeTerminalLine(candidate.model);
  const effort = candidate.effort === "default" ? (parent ? undefined : inherited.effort) : candidate.effort;
  return effort === undefined ? (openaiFastMode ? `${model} ${fastModeMark(openaiFastMode)}` : model) : formatRunRoute({ model, effort, openaiFastMode });
};

const PROFILE_SOURCE_LABELS = {
  session: "session override",
  project: "project override",
  "project-invalid": "invalid project override",
  global: "global override",
  "global-invalid": "invalid global override",
  builtin: undefined,
} as const satisfies Record<SubagentProfileRouteCard["source"], string | undefined>;

interface RouteRow {
  readonly name: string;
  /** The model a launch would take, or why none would run. */
  readonly route: string;
  readonly writeIntent: string;
  readonly source?: string | undefined;
  readonly attention: boolean;
}

/** An empty, valid profile is disabled. An agent must have a selected route to be usable. */
export const routeAvailability = (item: AgentRouteCard | SubagentProfileRouteCard) => {
  const invalid = "id" in item && Fn.pipe(item.source, Str.endsWith("-invalid"));
  const eligible = Arr.filter(item.candidates, (candidate) => candidate.status === "eligible");
  const selected = invalid ? undefined : eligible[0];
  return { invalid, eligible, selected, attention: invalid || (!selected && item.candidates.length > 0) };
};

/** Resolve a row and its expanded details from the same candidate defaults. */
const routeView = (item: AgentRouteCard | SubagentProfileRouteCard, details: ModelsDetails) => {
  const profile = "id" in item;
  const { candidates } = item;
  const name = profile ? item.id : item.name;
  const { invalid, eligible, selected, attention } = routeAvailability(item);
  const first = candidates[0];
  const context = profile ? item.defaultContext : (item.context ?? first?.context);
  const intent = profile ? item.defaultWriteIntent : (item.writeIntent ?? first?.writeIntent);
  const effort = profile ? item.defaultEffort : (item.effort ?? findOrUndefined(details.profiles, (p) => p.id === item.profile)?.defaultEffort);
  const render = (candidate: SubagentProfileCandidateCard) => candidateRoute(candidate, { model: details.parentModel, effort });
  const route = invalid ? "invalid settings" : selected ? render(selected) : candidates.length === 0 ? "disabled" : "unavailable";
  const row: RouteRow = {
    name,
    route,
    attention,
    writeIntent: profile ? (selected?.writeIntent ?? item.defaultWriteIntent) : (item.writeIntent ?? selected?.writeIntent ?? "read-only"),
    source: profile ? PROFILE_SOURCE_LABELS[item.source] : `${item.source} agent`,
  };
  // Each candidate names context and write intent only where they differ from its route.
  const facts = () => {
    const count = `${eligible.length}/${candidates.length} eligible`;
    const header = profile
      ? `${name}: ${count} · defaults ${item.defaultContext} · ${item.defaultWriteIntent} · effort ${item.defaultEffort}`
      : joinFacts(
          `${name}: profile ${item.profile}`,
          count,
          context,
          intent,
          item.effort && `effort ${item.effort}`,
          item.isolation && `isolation ${item.isolation}`,
          item.allowedToolCount !== undefined && countLabel(item.allowedToolCount, "allowed tool"),
          item.deniedToolCount !== undefined && countLabel(item.deniedToolCount, "denied tool"),
        );
    return [
      header,
      ...Arr.map(candidates, (candidate, index) =>
        joinFacts(
          `  ${index + 1}. ${render(candidate)}`,
          candidate.context !== context && candidate.context,
          candidate.writeIntent !== intent && candidate.writeIntent,
          candidate.status === "skipped" && `skipped: ${candidate.reason}`,
        ),
      ),
    ];
  };
  return { row, facts };
};

export const profileRow = (profile: SubagentProfileRouteCard, details: ModelsDetails) => routeView(profile, details).row;

const routeRowLines = ({ row }: ReturnType<typeof routeView>, width: number, theme: Theme, expanded: boolean): string[] =>
  factRowLines(
    [
      ["•", row.attention ? "warning" : "muted"],
      [" "],
      [sanitizeTerminalLine(row.name), "toolTitle"],
      [` · ${sanitizeTerminalLine(row.route)}`, row.attention ? "warning" : "muted"],
      [` · ${row.writeIntent}${row.source ? ` · ${row.source}` : ""}`, "muted"],
    ],
    width,
    theme,
    expanded,
    { wholeFacts: true },
  );

/** One row per route, with eligibility and each candidate among expanded details. */
export const renderProfileRoutesComponent = (details: ModelsDetails, expanded: boolean, theme: Theme): Component => {
  const views = Arr.map([...details.profiles, ...(details.agents ?? [])], (item) => routeView(item, details));
  const render = listingRows(theme, expanded, views, "route", routeRowLines);
  const lines = (width: number) => {
    const safeWidth = Math.max(1, width);
    const rows = render(safeWidth);
    if (!views.length) rows.push(theme.fg("muted", "No profile routes were recorded"));
    if (details.contentOmitted) rows.push(clipToWidth(theme.fg("dim", "Some route details were too long to keep"), safeWidth));
    return rows;
  };
  if (!expanded) return renderComponent(lines);
  return expandedRowsBody(theme, lines, [
    ...Arr.flatMap(views, (v) => v.facts()),
    ...Arr.map(details.invalidAgents ?? [], (agent) => `Invalid ${agent.scope} agent${agent.name ? `: ${agent.name}` : ""}`),
  ]);
};

/**
 * A stop or interrupt: its targets grouped by the state they reached, then, expanded, each run's technical facts and the raw failures of targets it couldn't
 * act on.
 */
export const renderCompactResultComponent = (details: RunActionDetails, expanded: boolean, theme: Theme, note?: string | false): Component => {
  const rows = (width: number): string[] => [
    ...stateGroupLines(details.cards, width, theme, expanded),
    ...(note ? [clipToWidth(theme.fg("dim", note), width)] : []),
  ];
  if (!expanded) return renderComponent(rows);
  // Each failure's message is its issue's detail; the details name the target and code.
  const failures = Arr.map(
    details.actionFailures ?? [],
    (failure) =>
      `${sanitizeTerminalLine(failure.id)}: not ${details.action === "stop" ? "stopped" : "interrupted"}${failure.code ? ` · ${sanitizeTerminalLine(failure.code)}` : ""}`,
  );
  return expandedRowsBody(theme, rows, [...Arr.flatMap(details.cards, cardFactLines), ...failures]);
};
