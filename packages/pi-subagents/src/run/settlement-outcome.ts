import * as Fn from "effect/Function";
import * as Str from "effect/String";
import type { BackendAssistantTerminal } from "../backend/model.ts";
import { appendShared, withGuidanceClause, type GuidedText } from "./errors.ts";
import { isInactiveRunRecord, type PendingInitializationSettlement, type RunRecord } from "./internal.ts";
import { receiveSettlement } from "./assignment-state.ts";
import { isTerminalRunState } from "./model.ts";

export type SettlementState = PendingInitializationSettlement["state"];

const terminalFailureMessage = (terminal?: BackendAssistantTerminal): string => {
  const stopReason = terminal?.stopReason;
  switch (stopReason) {
    case "error":
      return `Final provider error: ${(terminal?.errorMessage ?? "") || "provider returned no diagnostic"}`;
    case "aborted":
      return "Assignment aborted without a parent stop or correlated pause.";
    case "length":
      return "Assignment reached its output limit without a successful final report.";
    case "toolUse":
      return "Assignment settled after tool use without a final report.";
    case "stop":
    case undefined:
      return "Assignment settled without a successful nonempty final report.";
  }
  return Fn.absurd(stopReason);
};

export const settledAssignmentLocked = (
  record: RunRecord,
  assignmentEpoch: number,
  terminal: BackendAssistantTerminal | undefined,
  isCurrent: () => boolean,
): "ignored" | "buffered" | "running" => {
  if (isInactiveRunRecord(record)) return "ignored";
  const transition = receiveSettlement(record.assignment, assignmentEpoch, { terminal, isCurrent });
  if (transition.action === "ignore" || !isCurrent()) return "ignored";
  if (transition.action === "buffer") {
    record.assignment = transition.next;
    return "buffered";
  }
  return "running";
};

const PARTIAL_OUTPUT_CHARS = 2_000;

// The failed attempt's own text, so the parent can judge the failure before retrying.
const partialOutput = (finalText: string | undefined): string => {
  const text = finalText === undefined ? undefined : Str.trim(finalText);
  if (!text) return "";
  const shown = text.length > PARTIAL_OUTPUT_CHARS ? `${Fn.pipe(text, Str.slice(0, PARTIAL_OUTPUT_CHARS))}…` : text;
  return ` Partial output before the failure: ${shown}`;
};

export const settledFailureMessage = (terminal: BackendAssistantTerminal | undefined): GuidedText =>
  appendShared(
    withGuidanceClause(`${terminalFailureMessage(terminal)} Work and writes may already exist`, "inspect them before an explicit retry."),
    partialOutput(terminal?.text),
  );

export const settlementBlocked = (record: RunRecord, state: SettlementState): boolean =>
  isTerminalRunState(record.view.state) || (state !== "stopped" && (record.stoppedByParent || record.view.state === "stopping"));
