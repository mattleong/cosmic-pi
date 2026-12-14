export type StopRequest = { readonly source: "user" | "agent"; readonly force: boolean } | { readonly source: "timeout" | "shutdown"; readonly force: false };

/** Absent until the first stop. A leader that already exited keeps its own outcome. */
export interface StopState {
  readonly window: "open" | "closed";
  readonly graceMs: number;
  readonly outcome: "stopped" | "timed_out" | undefined;
}

export interface StopPlan {
  readonly stop: StopState;
  /** Only grace and force own dispatch and its interruption cleanup. */
  readonly action: "grace" | "force" | "join" | "escalate";
}

export function planStop(stop: StopState | undefined, request: StopRequest, leaderExited: boolean, graceMs: number): StopPlan {
  if (stop) {
    const internal = request.source === "timeout" || request.source === "shutdown";
    return { stop, action: internal && stop.window === "open" ? "join" : "escalate" };
  }
  return {
    stop: { window: request.force ? "closed" : "open", graceMs, outcome: leaderExited ? undefined : request.source === "timeout" ? "timed_out" : "stopped" },
    action: request.force ? "force" : "grace",
  };
}

export const endGrace = (stop: StopState): StopState => ({ ...stop, window: "closed" });
