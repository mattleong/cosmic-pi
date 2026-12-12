import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import * as Struct from "effect/Struct";
import * as Rec from "effect/Record";
import * as Predicate from "effect/Predicate";
import { safeTextPrefix } from "pi-cosmic-core/text";
import {
  sanitizeDiagnosticContent,
  sanitizeTerminalLine,
  stripTerminalControls,
} from "pi-cosmic-core/security";
import { SUBAGENT_EFFORTS } from "../domain/routing.ts";
import {
  MAX_CUSTOM_AGENT_DESCRIPTION_CHARS,
  MAX_CUSTOM_AGENT_NAME_CHARS,
  MAX_RESOLVED_CUSTOM_AGENTS,
} from "../profiles/agents.ts";
import {
  MAX_PROFILE_CANDIDATES,
  MAX_PROFILE_MODEL_SELECTOR_CHARS,
  PROFILE_IDS,
  type SubagentModelOverride,
} from "../profiles/model.ts";
import {
  MAX_OUTCOME_DIFFSTAT_FILES,
  type SubagentReportArchive,
  type SubagentRunView,
} from "../run/model.ts";
import {
  MAX_OUTCOME_FILE_PATH_CHARS,
  MAX_PROTOCOL_ID_CHARS,
  MAX_TARGET_RUNS,
} from "../run/limits.ts";
import { agentMessageSenders, type AgentMessageArrivals } from "../run/message-watches.ts";
import { userRunText } from "../run/warnings.ts";
import {
  MAX_ERROR_CHARS,
  MAX_FINAL_TEXT_CHARS,
  MAX_NAME_CHARS,
  sanitizeName,
} from "../run/state.ts";
import {
  MAX_CLEANUP_DIAGNOSTIC_CODE_CHARS,
  MAX_CLEANUP_DIAGNOSTIC_MESSAGE_CHARS,
  MAX_CARD_DIFFSTAT_PATH_CHARS,
  MAX_CARD_MODEL_CHARS,
  MAX_CARD_PATH_CHARS,
  MAX_CARD_PROVENANCE_CHARS,
  MAX_CARD_QUESTION_CHARS,
  MAX_CARD_SKIPS,
  MAX_ACTION_FAILURE_CODE_CHARS,
  MAX_ACTION_FAILURE_ID_CHARS,
  MAX_ACTION_FAILURE_MESSAGE_CHARS,
  MAX_CURRENT_TOOL_CHARS,
  MAX_FAILURE_CODE_CHARS,
  MAX_FAILURE_MESSAGE_CHARS,
  MAX_PROFILE_CANDIDATE_REASON_CHARS,
  MAX_PROFILE_CHARS,
  MAX_PROFILE_DESCRIPTION_CHARS,
  MAX_PROGRESS_CHARS,
  MAX_INVALID_AGENT_ENTRIES,
  MAX_WARNING_CHARS,
  type AwaitAgentMessagesCard,
  type CompactToolActionFailure,
  type InvalidAgentCard,
  type ModelOverrideCard,
  type SubagentAgentRouteCard,
  type SubagentCardFailure,
  type SubagentProfileCandidateCard,
  type SubagentProfileRouteCard,
  type SubagentRunCard,
  type SubagentStartEntry,
} from "./details-schema.ts";
import type {
  ProfileCandidateDiscovery,
  SubagentActionFailure,
  SubagentAgentView,
  SubagentInvalidAgentView,
  SubagentProfileView,
  SubagentStartFailure,
} from "./model.ts";

// Collapsed issue messages quote at most 120 characters, so condensed text keeps them complete.
const CONDENSED_TEXT_CHARS = 256;

const clean = (value: string, maximum: number): string =>
  safeTextPrefix(Fn.pipe(stripTerminalControls(value), Str.replaceAll("\u0000", "")), maximum);
const requiredText = (value: string, maximum: number, fallback: string): string =>
  Str.trim(clean(value, maximum)) || fallback;
const optionalText = (value: string | undefined, maximum: number): string | undefined => {
  if (value === undefined) return undefined;
  const projected = clean(value, maximum);
  return projected.length > 0 ? projected : undefined;
};
const nonNegative = (value: number): number =>
  Number.isFinite(value) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, value)) : 0;
const nonNegativeInteger = (value: number): number => Math.floor(nonNegative(value));

/** The agent messages delivered during a wait: how many, their distinct senders, and whether they ended it. */
export const projectAgentMessages = (
  messages: AgentMessageArrivals,
  endedWait: boolean,
): AwaitAgentMessagesCard => ({
  count: Math.max(1, nonNegativeInteger(messages.count)),
  senders: Arr.map(agentMessageSenders(messages).slice(0, MAX_TARGET_RUNS), ({ id, name }) => ({
    id: requiredText(id, MAX_PROTOCOL_ID_CHARS, "agent"),
    name: sanitizeName(name) || "agent",
  })),
  ...(endedWait && { endedWait: true as const }),
});

/** Receipt schemas distinguish absent optional keys from keys whose value is undefined. */
export const optionalFields = <T extends object>(fields: T) => {
  const result: { [K in keyof T]?: Exclude<T[K], undefined> } = {};
  for (const key of Struct.keys(fields)) {
    const value = fields[key];
    if (Predicate.isNotUndefined(value)) result[key] = value;
  }
  return result;
};

const projectUsage = (usage: SubagentRunView["usage"]) => {
  const { input, output, cacheRead, cacheWrite, totalTokens, cost } = usage;
  return {
    ...Rec.map({ input, output, cacheRead, cacheWrite, totalTokens }, nonNegative),
    ...(cost !== undefined && { cost: nonNegative(cost) }),
  };
};

const modelName = (model: string) => requiredText(model, MAX_CARD_MODEL_CHARS, "unknown-model");

const projectSelection = (
  selection: SubagentRunView["selection"],
): SubagentRunCard["selection"] => {
  const warning = optionalText(selection.warning, MAX_CARD_PROVENANCE_CHARS);
  return {
    source: selection.source,
    reason: requiredText(
      selection.reason,
      MAX_CARD_PROVENANCE_CHARS,
      "Route selection detail unavailable.",
    ),
    skippedCandidates: Arr.map(
      selection.skippedCandidates.slice(0, MAX_CARD_SKIPS),
      ({ candidate, code, reason }) => ({
        candidate: {
          model: requiredText(
            candidate.model,
            Math.min(MAX_CARD_PROVENANCE_CHARS, MAX_CARD_MODEL_CHARS),
            "unknown-model",
          ),
          effort: candidate.effort,
        },
        code: requiredText(code, MAX_FAILURE_CODE_CHARS, "unavailable"),
        reason: requiredText(reason, MAX_CARD_PROVENANCE_CHARS, "Unavailable."),
      }),
    ),
    ...(selection.candidateIndex !== undefined && {
      candidateIndex: nonNegativeInteger(selection.candidateIndex),
    }),
    ...(warning !== undefined && { warning }),
  };
};

export const projectModelOverride = (
  override: SubagentModelOverride | undefined,
): { readonly modelOverride?: ModelOverrideCard } =>
  override === undefined
    ? {}
    : {
        modelOverride: {
          model: modelName(override.model),
          ...(override.effort !== undefined && { effort: override.effort }),
        },
      };

type WorkspaceFields = Partial<
  Pick<SubagentRunView, "writerWorkspaceMode" | "workspaceId" | "cwd" | "sourceCwd">
>;
const projectCwd = (cwd: string | undefined) =>
  cwd === undefined ? undefined : requiredText(cwd, 1_024, "unknown-cwd");

const projectWorkspaceFields = ({
  writerWorkspaceMode,
  workspaceId,
  cwd,
  sourceCwd,
}: WorkspaceFields) =>
  optionalFields({
    writerWorkspaceMode,
    workspaceId:
      workspaceId === undefined
        ? undefined
        : requiredText(workspaceId, MAX_PROTOCOL_ID_CHARS, "unknown-workspace"),
    cwd: writerWorkspaceMode === undefined ? undefined : projectCwd(cwd),
    sourceCwd: projectCwd(sourceCwd),
  });

const lineCounts = ({ addedLines, deletedLines }: { addedLines: number; deletedLines: number }) =>
  Rec.map({ addedLines, deletedLines }, nonNegativeInteger);

const projectWorkspaceOutcome = (
  outcome: SubagentRunView["workspaceOutcome"],
): SubagentRunCard["workspaceOutcome"] => {
  if (outcome?.status !== "proposal") return outcome && { status: outcome.status };
  const stat = outcome.diffStat;
  return {
    status: "proposal",
    changedFileCount: nonNegativeInteger(outcome.changedFileCount),
    ...(outcome.uncapturedFileCount !== undefined && {
      uncapturedFileCount: nonNegativeInteger(outcome.uncapturedFileCount),
    }),
    ...(stat !== undefined && {
      diffStat: {
        ...lineCounts(stat),
        files: Arr.map(stat.files.slice(0, MAX_OUTCOME_DIFFSTAT_FILES), (file) => ({
          path: requiredText(file.path, MAX_CARD_DIFFSTAT_PATH_CHARS, "unknown-path"),
          ...lineCounts(file),
          ...(file.binary && { binary: true as const }),
        })),
      },
    }),
  };
};

const cleanDiagnostic = (text: string, maximumLength: number) =>
  Str.trim(sanitizeDiagnosticContent(text, { maximumLength }));

// Keep complete bounded cleanup evidence, even when condensed; it gates safe recovery.
export const projectRunCleanup = (
  cleanup: SubagentRunView["cleanup"],
): SubagentRunCard["cleanup"] => {
  if (cleanup === undefined) return undefined;
  const diagnostic = cleanup.diagnostic;
  const code =
    diagnostic?.code === undefined
      ? undefined
      : cleanDiagnostic(diagnostic.code, MAX_CLEANUP_DIAGNOSTIC_CODE_CHARS);
  return {
    disposition: cleanup.disposition,
    ...(cleanup.recovery !== undefined && { recovery: cleanup.recovery }),
    ...(diagnostic !== undefined && {
      diagnostic: {
        phase: diagnostic.phase,
        ...(code && { code }),
        message:
          cleanDiagnostic(diagnostic.message, MAX_CLEANUP_DIAGNOSTIC_MESSAGE_CHARS) ||
          "Cleanup verification detail unavailable.",
      },
    }),
  };
};

/** A saved report's file, as cards and the tool contract carry it; a clipped path names no file. */
export const projectReportFile = (
  archive: SubagentReportArchive | undefined,
): SubagentReportArchive | undefined => {
  const path = archive === undefined ? "" : sanitizeTerminalLine(archive.path);
  return archive !== undefined && path && path.length <= MAX_CARD_PATH_CHARS
    ? {
        path,
        chars: nonNegativeInteger(archive.chars),
        lines: nonNegativeInteger(archive.lines),
        complete: archive.complete,
      }
    : undefined;
};

const projectReportCardFields = (run: SubagentRunView, shownError: string | undefined) => {
  const finalText = optionalText(run.finalText, MAX_FINAL_TEXT_CHARS);
  const error = optionalText(shownError, MAX_ERROR_CHARS);
  const truncation = run.finalTextTruncation;
  // Capture may already have cut the report before this projection bounds it again.
  const finalTextTruncated =
    run.finalText !== undefined &&
    (run.finalTextTruncation !== undefined ||
      finalText?.length !== stripTerminalControls(run.finalText).length);
  const errorTruncated =
    shownError !== undefined && error?.length !== stripTerminalControls(shownError).length;
  return {
    ...optionalFields({ finalText, error }),
    ...(finalTextTruncated && { finalTextTruncated: true as const }),
    ...(errorTruncated && { errorTruncated: true as const }),
    ...(run.finalText !== undefined &&
      optionalFields({
        reportTruncation: truncation && {
          retainedChars: nonNegativeInteger(truncation.retainedChars),
          originalChars: nonNegativeInteger(truncation.originalChars),
          originalLines: nonNegativeInteger(truncation.originalLines),
        },
        reportArchive: projectReportFile(run.reportArchive),
      })),
  };
};

export const projectSubagentRunCard = (run: SubagentRunView): SubagentRunCard => {
  const profile = run.profile && PROFILE_IDS.includes(run.profile) ? run.profile : undefined;
  // Cards are the user's view, so failures and warnings omit procedures for the agent.
  const shown = userRunText(run);
  const message = optionalText(run.question?.message, MAX_CARD_QUESTION_CHARS);
  const parentRunId = optionalText(run.parentRunId, MAX_PROTOCOL_ID_CHARS);
  return {
    id: requiredText(run.id, MAX_PROTOCOL_ID_CHARS, "unknown-run"),
    name: sanitizeName(run.name) || "subagent",
    state: run.state,
    reportGeneration: nonNegativeInteger(run.reportGeneration),
    ...(run.reportStatus !== undefined && { reportStatus: run.reportStatus }),
    model: modelName(run.model),
    effort: SUBAGENT_EFFORTS.includes(run.effort) ? run.effort : ("off" as const),
    openaiFastMode: run.openaiFastMode,
    context: run.context,
    writeIntent: run.writeIntent,
    startedAt: nonNegative(run.startedAt),
    lastActivityAt: nonNegative(run.lastActivityAt),
    usage: projectUsage(run.usage),
    selection: projectSelection(run.selection),
    ...projectModelOverride(run.modelOverride),
    ...optionalFields({
      cleanup: projectRunCleanup(run.cleanup),
      workspaceOutcome: projectWorkspaceOutcome(run.workspaceOutcome),
      writerCleanupQuarantined: run.writerCleanupQuarantined,
    }),
    ...projectWorkspaceFields(run),
    ...optionalFields({
      currentTool: optionalText(run.currentTool, MAX_CURRENT_TOOL_CHARS),
      progress: optionalText(run.progress, MAX_PROGRESS_CHARS),
      warning: optionalText(shown.warning, MAX_WARNING_CHARS),
      warningSource:
        run.warningSource === "child" || run.warningSource === "system"
          ? run.warningSource
          : undefined,
      systemWarning: optionalText(shown.systemWarning, MAX_WARNING_CHARS),
      endedAt: run.endedAt === undefined ? undefined : nonNegative(run.endedAt),
      question: message === undefined ? undefined : { message },
    }),
    ...(parentRunId !== undefined && {
      parentRunId,
      depth: nonNegativeInteger(run.depth ?? 1),
      directChildCount: nonNegativeInteger(run.directChildCount ?? 0),
      descendantCount: nonNegativeInteger(run.descendantCount ?? 0),
    }),
    ...optionalFields({ profile, agent: optionalText(run.agent, MAX_CUSTOM_AGENT_NAME_CHARS) }),
    ...projectReportCardFields(run, shown.error),
  };
};

export const omitReports = (card: SubagentRunCard): SubagentRunCard => {
  const { finalText, error, ...summary } = card;
  return {
    ...summary,
    ...(finalText !== undefined && { finalTextTruncated: true as const }),
    ...(error !== undefined && { errorTruncated: true as const }),
  };
};

const condensed = (text: string): string => safeTextPrefix(text, CONDENSED_TEXT_CHARS);

/**
 * The report-free fallback when bounded cards still do not fit: drops live activity, skipped
 * route candidates, and diffstat path lists, and shortens issue text.
 * IDs, counts, admission evidence, cleanup, and workspace recovery fields stay complete.
 */
export const condenseRunCard = (card: SubagentRunCard): SubagentRunCard => {
  const {
    currentTool: _currentTool,
    progress: _progress,
    selection,
    warning,
    systemWarning,
    question,
    workspaceOutcome,
    ...essential
  } = omitReports(card);
  return {
    ...essential,
    ...(workspaceOutcome !== undefined && {
      workspaceOutcome:
        workspaceOutcome.status === "proposal" && workspaceOutcome.diffStat !== undefined
          ? { ...workspaceOutcome, diffStat: { ...workspaceOutcome.diffStat, files: [] } }
          : workspaceOutcome,
    }),
    selection: {
      source: selection.source,
      reason: condensed(selection.reason),
      skippedCandidates: [],
      ...(selection.candidateIndex !== undefined && { candidateIndex: selection.candidateIndex }),
      ...(selection.warning !== undefined && { warning: condensed(selection.warning) }),
    },
    ...(warning !== undefined && { warning: condensed(warning) }),
    ...(systemWarning !== undefined && { systemWarning: condensed(systemWarning) }),
    ...(question !== undefined && { question: { message: condensed(question.message) } }),
  };
};

// A failure file stays in a start's details only while its path fits the bound text lines use.
const projectFailureFile = (
  archive: SubagentReportArchive | undefined,
): SubagentReportArchive | undefined => {
  const file = projectReportFile(archive);
  return file && file.path.length <= MAX_OUTCOME_FILE_PATH_CHARS ? file : undefined;
};

/** A failed launch as the user reads it: its failure and warning without agent procedures. */
export const projectFailure = (failure: SubagentStartFailure): SubagentCardFailure => {
  const name = optionalText(failure.name, MAX_NAME_CHARS);
  const code = optionalText(failure.code, MAX_FAILURE_CODE_CHARS);
  const message = requiredText(
    failure.userMessage ?? failure.message,
    MAX_FAILURE_MESSAGE_CHARS,
    "Launch failed.",
  );
  const recovery = failure.admittedRun;
  const next = recovery?.nextCandidate;
  const failureFile = recovery && projectFailureFile(recovery.failureFile);
  const warning = optionalText(recovery?.userWarning ?? recovery?.warning, MAX_WARNING_CHARS);
  const admittedRun = recovery
    ? {
        runId: requiredText(recovery.runId, MAX_PROTOCOL_ID_CHARS, "unknown-run"),
        cleanupDisposition: recovery.cleanupDisposition,
        ...(next !== undefined && {
          nextCandidate:
            next === "none"
              ? next
              : {
                  model: modelName(next.model),
                  effort: next.effort,
                },
        }),
        ...optionalFields({ failureFile, warning }),
      }
    : undefined;
  return {
    index: nonNegativeInteger(failure.index),
    ...(name !== undefined && { name }),
    message,
    ...optionalFields({ code, admittedRun }),
  };
};

/** Condensed details keep a failed start's recovery but leave its file and warning to the text. */
export const condenseFailure = (failure: SubagentCardFailure): SubagentCardFailure => {
  const condensedFailure = { ...failure, message: condensed(failure.message) };
  if (!failure.admittedRun) return condensedFailure;
  const { failureFile: _failureFile, warning: _warning, ...admittedRun } = failure.admittedRun;
  return { ...condensedFailure, admittedRun };
};

export const projectStartEntry = (entry: SubagentStartEntry): SubagentStartEntry => {
  const agent = optionalText(entry.agent, MAX_CUSTOM_AGENT_NAME_CHARS);
  const identity = {
    index: nonNegativeInteger(entry.index),
    name: requiredText(entry.name, MAX_NAME_CHARS, "launch"),
    profile: requiredText(entry.profile, MAX_PROFILE_CHARS, "unknown"),
    ...(agent !== undefined && { agent }),
  };
  if (entry.status === "pending")
    return { ...identity, status: "pending", routeStatus: "resolving" };
  if (entry.routeStatus === "unavailable")
    return { ...identity, status: "failed", routeStatus: "unavailable" };
  const warning = optionalText(entry.warning, MAX_CARD_PROVENANCE_CHARS);
  const selectedFields = {
    ...projectWorkspaceFields(entry),
    routeStatus: "selected" as const,
    model: modelName(entry.model),
    effort: entry.effort,
    openaiFastMode: entry.openaiFastMode,
    ...(entry.candidateIndex !== undefined && {
      candidateIndex: nonNegativeInteger(entry.candidateIndex),
    }),
    ...(warning !== undefined && { warning }),
    ...projectModelOverride(entry.modelOverride),
  };
  return entry.status === "started"
    ? {
        ...identity,
        status: "started",
        ...selectedFields,
        runId: requiredText(entry.runId, MAX_PROTOCOL_ID_CHARS, "unknown-run"),
      }
    : { ...identity, status: "failed", ...selectedFields };
};

export const condenseStartEntry = (entry: SubagentStartEntry): SubagentStartEntry =>
  entry.routeStatus === "selected" && entry.warning !== undefined
    ? { ...entry, warning: condensed(entry.warning) }
    : entry;

const projectCandidateCards = (candidates: ReadonlyArray<ProfileCandidateDiscovery>) =>
  Arr.map(candidates.slice(0, MAX_PROFILE_CANDIDATES), (candidate) => ({
    model: requiredText(candidate.model, MAX_PROFILE_MODEL_SELECTOR_CHARS, "omitted-model"),
    effort: candidate.effort,
    context: candidate.context,
    writeIntent: candidate.writeIntent,
    openaiFastMode: candidate.openaiFastMode ?? false,
    status: candidate.status,
    reason: requiredText(
      candidate.reason,
      MAX_PROFILE_CANDIDATE_REASON_CHARS,
      "Route detail omitted.",
    ),
  }));

const projectProfileRouteCard = (profile: SubagentProfileView): SubagentProfileRouteCard => ({
  id: profile.id,
  description: requiredText(profile.description, MAX_PROFILE_DESCRIPTION_CHARS, "Profile route."),
  source: profile.source,
  defaultContext: profile.defaultContext,
  defaultWriteIntent: profile.defaultWriteIntent,
  candidates: projectCandidateCards(profile.candidates),
  defaultEffort: profile.defaultEffort,
});

const projectAgentRouteCard = (agent: SubagentAgentView): SubagentAgentRouteCard => ({
  name: requiredText(agent.name, MAX_CUSTOM_AGENT_NAME_CHARS, "agent"),
  description: requiredText(agent.description, MAX_CUSTOM_AGENT_DESCRIPTION_CHARS, "Custom agent."),
  profile: agent.profile,
  source: agent.source,
  ...optionalFields({
    effort: agent.effort,
    context: agent.context,
    writeIntent: agent.writeIntent,
    isolation: agent.isolation,
    allowedToolCount: agent.tools?.allow?.length,
    deniedToolCount: agent.tools?.deny?.length,
  }),
  candidates: projectCandidateCards(agent.candidates),
});

export const projectSubagentAgentRoutes = (
  agents: ReadonlyArray<SubagentAgentView>,
): ReadonlyArray<SubagentAgentRouteCard> =>
  Arr.map(agents.slice(0, MAX_RESOLVED_CUSTOM_AGENTS), projectAgentRouteCard);

export const projectInvalidAgents = (
  invalid: ReadonlyArray<SubagentInvalidAgentView>,
): ReadonlyArray<InvalidAgentCard> =>
  Arr.map(invalid.slice(0, MAX_INVALID_AGENT_ENTRIES), (entry) => {
    const name = optionalText(entry.name, MAX_CUSTOM_AGENT_NAME_CHARS);
    return name === undefined ? { scope: entry.scope } : { scope: entry.scope, name };
  });

/** The caller's model as `agent_profiles` details keep it, when one is known. */
export const projectParentModel = (model: string | undefined): string | undefined =>
  optionalText(model, MAX_PROFILE_MODEL_SELECTOR_CHARS);

export const projectSubagentProfileRoutes = (
  profiles: ReadonlyArray<SubagentProfileView>,
): ReadonlyArray<SubagentProfileRouteCard> =>
  Arr.map(profiles.slice(0, PROFILE_IDS.length), projectProfileRouteCard);

/** A profile or agent route with its description and candidate reasons condensed. */
export const condenseRoute = <
  Route extends {
    readonly description: string;
    readonly candidates: ReadonlyArray<SubagentProfileCandidateCard>;
  },
>(
  route: Route,
): Route => ({
  ...route,
  description: condensed(route.description),
  candidates: Arr.map(route.candidates, (candidate) => ({
    ...candidate,
    reason: condensed(candidate.reason),
  })),
});

/** A target the call couldn't act on, with its failure as the user reads it. */
const projectActionFailure = (failure: SubagentActionFailure): CompactToolActionFailure => {
  const code = optionalText(failure.code, MAX_ACTION_FAILURE_CODE_CHARS);
  return {
    id: requiredText(failure.id, MAX_ACTION_FAILURE_ID_CHARS, "unknown-run"),
    ...(code !== undefined && { code }),
    message: requiredText(
      failure.userMessage ?? failure.message,
      MAX_ACTION_FAILURE_MESSAGE_CHARS,
      "Action failed.",
    ),
  };
};

export const projectActionFailures = (
  failures: ReadonlyArray<SubagentActionFailure> | undefined,
): ReadonlyArray<CompactToolActionFailure> | undefined => {
  if (!failures || failures.length === 0) return undefined;
  return Arr.map(failures.slice(0, MAX_TARGET_RUNS), projectActionFailure);
};
