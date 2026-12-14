import type { BackendAssistantTerminal } from "../backend/model.ts";

interface Attempt {
  readonly epoch: number;
  readonly attemptToken: string;
}

export interface SettlementEvidence {
  readonly terminal: BackendAssistantTerminal | undefined;
  readonly isCurrent: () => boolean;
}

interface Interrupt<Claim> {
  readonly phase: "draining" | "dispatched" | "uncertain";
  readonly claim: Claim;
}

/** Only an issued turn can own an interrupt. The reservation is opaque to the transition policy. */
export type AssignmentState<Claim> = Attempt &
  (
    | { readonly phase: "preparing" | "paused" | "reported" | "ended"; readonly interrupt?: never }
    | {
        readonly phase: "issuing";
        readonly evidence: "pending" | "started" | "uncertain";
        readonly buffered?: SettlementEvidence;
        readonly interrupt?: Interrupt<Claim> | undefined;
      }
    | { readonly phase: "running"; readonly interrupt?: Interrupt<Claim> | undefined }
  );

export const issueAssignment = ({ epoch, attemptToken }: Attempt) => ({ epoch, attemptToken, phase: "issuing", evidence: "pending" }) as const;

/** Confirmation or a start observed alongside uncertainty takes the buffered settlement exactly once. */
export function advanceIssue<C>(state: AssignmentState<C>, token: string, event: "started" | "confirmed" | "uncertain") {
  if (state.attemptToken !== token) return undefined;
  // A native interactive session may start another turn without a parent resume.
  if (event === "started" && (state.phase === "paused" || state.phase === "running"))
    return { next: { ...state, phase: "running" as const }, replay: undefined };
  if (state.phase !== "issuing") return undefined;
  if (event !== "confirmed" && (state.evidence === "pending" || state.evidence === event)) return { next: { ...state, evidence: event }, replay: undefined };
  const { epoch, attemptToken, interrupt } = state;
  return { next: { epoch, attemptToken, phase: "running" as const, interrupt }, replay: state.buffered };
}

export function receiveSettlement<C>(state: AssignmentState<C>, epoch: number, evidence: SettlementEvidence) {
  if (state.epoch !== epoch) return { action: "ignore" } as const;
  if (state.phase === "issuing") return { action: "buffer", next: { ...state, buffered: evidence } } as const;
  return state.phase === "running" ? ({ action: "drain" } as const) : ({ action: "ignore" } as const);
}

export function reserveInterrupt<C>(state: AssignmentState<C>, claim: C): AssignmentState<C> | undefined {
  if (state.interrupt !== undefined || (state.phase !== "running" && state.phase !== "issuing")) return undefined;
  return { ...state, interrupt: { phase: "draining", claim } };
}

/** A late acknowledgement or refusal cannot consume another interrupt, even on the same attempt. */
export function advanceInterrupt<C>(
  state: AssignmentState<C>,
  claim: C,
  event: "dispatch" | "acknowledged" | "settled" | "refused" | "uncertain",
): AssignmentState<C> | undefined {
  const pending = state.interrupt;
  if (!pending || pending.claim !== claim) return undefined;
  switch (event) {
    case "dispatch":
      return pending.phase === "draining" ? { ...state, interrupt: { phase: "dispatched", claim } } : undefined;
    case "refused":
      return pending.phase !== "uncertain" ? { ...state, interrupt: undefined } : undefined;
    case "uncertain":
      return pending.phase === "dispatched" ? { ...state, interrupt: { phase: "uncertain", claim } } : undefined;
    case "acknowledged":
      if (pending.phase !== "dispatched") return undefined;
      break;
    case "settled":
      // A correlated settlement can win before dispatch or after an uncertain RPC.
      break;
  }
  return { epoch: state.epoch, attemptToken: state.attemptToken, phase: "paused" };
}
