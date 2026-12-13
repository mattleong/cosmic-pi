export type CleanupRequest = "close" | "candidate" | "verify";

export type CleanupAttempt = { readonly phase: "closing" | "candidate" | "verifying" | "releasing"; readonly disposition: "pending"; readonly token: symbol };

/** One backend generation. No process, scope or waiter participates in these transitions. */
export type CleanupState =
  | { readonly phase: "idle"; readonly disposition: "none" }
  | { readonly phase: "owed" | "handover"; readonly disposition: "pending" }
  | CleanupAttempt
  | { readonly phase: "quarantined"; readonly disposition: "quarantined"; readonly recoverable: boolean }
  | { readonly phase: "confirmed"; readonly disposition: "confirmed" };

export const initialCleanup: CleanupState = { phase: "idle", disposition: "none" };

export const oweCleanup = (state: CleanupState): CleanupState => (state.phase === "idle" ? { phase: "owed", disposition: "pending" } : state);

/** A stop racing candidate closure retains the same owner but withdraws permission to hand over. */
export function requestCleanup(state: CleanupState, request: CleanupRequest, token: symbol): CleanupState {
  if (request === "verify") {
    return state.phase === "quarantined" && state.recoverable ? { phase: "verifying", disposition: "pending", token } : state;
  }
  if (state.phase === "idle" || state.phase === "owed") return { phase: request === "candidate" ? "candidate" : "closing", disposition: "pending", token };
  if (request === "close") {
    if (state.phase === "candidate") return { ...state, phase: "closing" };
    if (state.phase === "handover") return { phase: "releasing", disposition: "pending", token };
  }
  return state;
}

/** Only the attempt that gathered the evidence may use it, including on a retry in the same scope. */
export function settleCleanup(state: CleanupState, token: symbol, result: "success" | "retryable" | "manual"): CleanupState {
  if (!("token" in state) || state.token !== token) return state;
  if (result !== "success") return { phase: "quarantined", disposition: "quarantined", recoverable: result === "retryable" && state.phase !== "releasing" };
  return state.phase === "candidate" ? { phase: "handover", disposition: "pending" } : { phase: "confirmed", disposition: "confirmed" };
}
