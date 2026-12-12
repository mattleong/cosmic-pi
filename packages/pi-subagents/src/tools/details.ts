import * as Arr from "effect/Array";
import * as Order from "effect/Order";
import type { AgentMessageArrivals } from "../run/message-watches.ts";
import type { SubagentRunView } from "../run/model.ts";
import { MAX_START_BATCH, MAX_TARGET_RUNS } from "../run/limits.ts";
import { projectRunCardTree } from "../ui/run-tree-rows.ts";
import * as Details from "./details-schema.ts";
import { decodeCompactToolDetails, decodeStartAwaitCardDetails } from "./details-decode.ts";
import * as Projection from "./details-projection.ts";
import type { SubagentActionFailure, SubagentAgentView, SubagentInvalidAgentView, SubagentProfileView, SubagentStartFailure } from "./model.ts";

interface StartDetailsInput {
  readonly startEntries: ReadonlyArray<Details.SubagentStartEntry>;
  readonly startFailures?: ReadonlyArray<SubagentStartFailure> | undefined;
}

interface AwaitDetailsInput {
  readonly runs: ReadonlyArray<SubagentRunView>;
  readonly contextRuns?: ReadonlyArray<SubagentRunView> | undefined;
  readonly awaitedRunIds?: ReadonlyArray<string> | undefined;
  readonly awaitUntil: "all_finished" | "any_finished";
  readonly attentionRequired?: boolean | undefined;
  readonly cancelled?: boolean | undefined;
  readonly timedOutSeconds?: number | undefined;
  readonly endedByUserInput?: true | undefined;
  /** Agent messages delivered to the caller during the wait. */
  readonly agentMessages?: AgentMessageArrivals | undefined;
  /** The agent messages ended the wait, as its contract's `message` outcome says. */
  readonly endedByAgentMessage?: true | undefined;
  readonly cancellationCleanup?: "unconfirmed" | undefined;
}

interface ModelDetailsInput {
  readonly profiles: ReadonlyArray<SubagentProfileView>;
  readonly agents?: ReadonlyArray<SubagentAgentView> | undefined;
  readonly invalidAgents?: ReadonlyArray<SubagentInvalidAgentView> | undefined;
  readonly parentModel?: string | undefined;
}

interface RunDetailsInput {
  readonly action: Details.RunDetailsAction;
  readonly runs: ReadonlyArray<SubagentRunView>;
  readonly actionFailures?: ReadonlyArray<SubagentActionFailure> | undefined;
}

/** Try each projection at most once. A failed fit retries only the parts that shrink: drop reports before condensing the remaining evidence. */
const required = <T>(details: T | undefined): T => {
  if (details === undefined) throw new Error("Unable to construct bounded persisted subagent details.");
  return details;
};

const fitStart = (candidate: Details.SubagentStartDetails) => {
  const decoded = decodeStartAwaitCardDetails(candidate);
  return decoded?.action === "start" ? decoded : undefined;
};

export const startDetails = (input: StartDetailsInput): Details.SubagentStartDetails => {
  const startEntries = Arr.map(input.startEntries.slice(0, MAX_START_BATCH), Projection.projectStartEntry);
  const failures = Arr.sortWith(input.startFailures ?? [], (failure) => failure.index, Order.Number);
  const startFailures = Arr.map(failures.slice(0, MAX_START_BATCH), Projection.projectFailure);
  const base = { version: Details.SUBAGENT_CARD_DETAILS_VERSION, action: "start", startEntries, ...(startFailures.length && { startFailures }) } as const;
  return (
    fitStart(base) ??
    required(
      fitStart({
        ...base,
        startEntries: Arr.map(startEntries, Projection.condenseStartEntry),
        ...(startFailures.length && { startFailures: Arr.map(startFailures, Projection.condenseFailure) }),
      }),
    )
  );
};

const reportsWereOmitted = (runs: ReadonlyArray<SubagentRunView>): boolean => Arr.some(runs, (run) => run.finalText !== undefined || run.error !== undefined);

const fitAwait = (candidate: Details.SubagentAwaitDetails) => {
  const details = decodeStartAwaitCardDetails(candidate);
  return details?.action === "await" ? details : undefined;
};

const omission = (omitted: boolean, runs: readonly SubagentRunView[], failures = 0) =>
  omitted
    ? { contentOmitted: true as const, ...(!failures && !Arr.some(runs, (run) => run.error !== undefined) && { reportsOnlyOmitted: true as const }) }
    : {};

export const awaitDetails = (input: AwaitDetailsInput): Details.SubagentAwaitDetails => {
  const source = input.runs.slice(0, MAX_TARGET_RUNS);
  const targets = Arr.map(source, Projection.projectSubagentRunCard);
  const ids = new Set(Arr.map(source, (run) => run.id));
  const candidates = Arr.flatMap(projectRunCardTree(input.contextRuns ?? []), ({ run }) => (ids.has(run.id) ? [] : [run]));
  const context = candidates.slice(0, MAX_TARGET_RUNS - source.length);
  const contextCards = Arr.map(context, (run) => Projection.omitReports(Projection.projectSubagentRunCard(run)));
  const { cancelled, timedOutSeconds, agentMessages, cancellationCleanup } = input;
  const base: Details.SubagentAwaitDetails = {
    version: Details.SUBAGENT_CARD_DETAILS_VERSION,
    action: "await",
    cards: [...targets, ...contextCards],
    awaitedRunIds: targets.length ? Arr.map(targets, (card) => card.id) : (input.awaitedRunIds ?? []).slice(0, MAX_TARGET_RUNS),
    awaitUntil: input.awaitUntil,
    ...(input.attentionRequired && { attentionRequired: true }),
    ...(cancelled && { cancelled: true }),
    ...(cancelled && timedOutSeconds !== undefined && { timedOutSeconds }),
    ...(cancelled && input.endedByUserInput && { endedByUserInput: true }),
    ...(!cancelled &&
      agentMessages &&
      agentMessages.count > 0 && { agentMessages: Projection.projectAgentMessages(agentMessages, input.endedByAgentMessage === true) }),
    ...(cancelled && cancellationCleanup === "unconfirmed" && { cancellationCleanup }),
    ...(candidates.length > context.length && { contextOmitted: true }),
  };
  return (
    fitAwait(base) ??
    fitAwait({
      ...base,
      cards: [...Arr.map(targets, Projection.omitReports), ...contextCards],
      ...omission(reportsWereOmitted(source), [...source, ...context]),
    }) ??
    required(fitAwait({ ...base, cards: Arr.map(base.cards, Projection.condenseRunCard), contentOmitted: true }))
  );
};

export const compactToolDetails = (input: RunDetailsInput): Details.CompactSubagentToolDetails => {
  const source = input.runs.slice(0, MAX_TARGET_RUNS);
  const cards = Arr.map(source, Projection.projectSubagentRunCard);
  const actionFailures = Projection.projectActionFailures(input.actionFailures);
  const base: Details.RunActionDetails = {
    version: Details.SUBAGENT_CARD_DETAILS_VERSION,
    action: input.action,
    cards,
    runCount: input.runs.length,
    ...(actionFailures && { actionFailures }),
  };
  return (
    decodeCompactToolDetails({
      ...base,
      cards: Arr.map(cards, Projection.omitReports),
      ...omission(reportsWereOmitted(source), input.runs, input.actionFailures?.length),
    }) ?? required(decodeCompactToolDetails({ ...base, cards: Arr.map(cards, Projection.condenseRunCard), contentOmitted: true }))
  );
};

/** Routes too large even condensed leave no details, so the call keeps its full text with generic presentation instead of failing. */
export const modelDetails = (input: ModelDetailsInput): Details.CompactSubagentToolDetails | undefined => {
  const profiles = Projection.projectSubagentProfileRoutes(input.profiles);
  const agents = Projection.projectSubagentAgentRoutes(input.agents ?? []);
  const invalidAgents = Projection.projectInvalidAgents(input.invalidAgents ?? []);
  const parentModel = Projection.projectParentModel(input.parentModel);
  const base: Details.ModelsDetails = {
    version: Details.SUBAGENT_CARD_DETAILS_VERSION,
    action: "models",
    profiles,
    ...(agents.length > 0 && { agents }),
    ...(invalidAgents.length > 0 && { invalidAgents }),
    ...(parentModel !== undefined && { parentModel }),
  };
  return (
    decodeCompactToolDetails(base) ??
    decodeCompactToolDetails({
      ...base,
      profiles: Arr.map(profiles, Projection.condenseRoute),
      ...(agents.length > 0 && { agents: Arr.map(agents, Projection.condenseRoute) }),
      contentOmitted: true,
    })
  );
};
