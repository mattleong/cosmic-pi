import { isCleanupUnconfirmed, isOutcomeUncertain, type SubagentError } from "../run/errors.ts";
import type { OutcomeDetails as SubagentOutcomeDetails } from "./details-schema.ts";
import { decodeOutcomeDetails } from "./details-decode.ts";

export const decodeSubagentOutcomeDetails = (action: string, result: { readonly details?: unknown }): SubagentOutcomeDetails | undefined => {
  const details = decodeOutcomeDetails(result.details);
  return details?.action === action ? details : undefined;
};

export const hasSubagentToolFailure = (details: SubagentOutcomeDetails): boolean =>
  details.action === "start" ? (details.startFailures?.length ?? 0) > 0 : "actionFailures" in details && (details.actionFailures?.length ?? 0) > 0;

/** Persist only the disposition needed for replay, independent of the diagnostic code and copy. */
type ToolFailureEvidence = { readonly unconfirmed?: true };
export const toolFailureEvidence = (error: SubagentError): ToolFailureEvidence =>
  isOutcomeUncertain(error) || isCleanupUnconfirmed(error) ? { unconfirmed: true } : {};

export const isUncertainToolFailure = (failure: ToolFailureEvidence): boolean => failure.unconfirmed === true;

export type ActionFailureDisposition = "unconfirmed" | "failed";

export const actionFailureDisposition = (failure: ToolFailureEvidence): ActionFailureDisposition =>
  isUncertainToolFailure(failure) ? "unconfirmed" : "failed";

/** Start failures where no configured route candidate can run at all. */
export const NO_ELIGIBLE_ROUTE_CODES: ReadonlyArray<string> = ["profile_no_eligible_model"];

/** Start failures a route's model or its sign-in caused, which doctor and the profile editor resolve. */
export const MODEL_ROUTE_FAILURE_CODES: ReadonlyArray<string> = [
  ...NO_ELIGIBLE_ROUTE_CODES,
  "model_override_unavailable",
  "pi_model_unknown",
  "pi_model_ambiguous",
  "pi_model_unauthenticated",
  "pi_model_unsupported",
  "pi_effort_unsupported",
  "pi_auth_resolution_failed",
  "pi_auth_unavailable",
];

/** The user's next step for an unavailable route. */
export const ROUTE_RECOVERY = "Run /subagents doctor to check sign-in, or /subagents profiles to change the route.";

/** The model's next step after a route failure; only the user can repair a route. */
export const routeFailureRecovery = (code: string | undefined): string | undefined =>
  MODEL_ROUTE_FAILURE_CODES.includes(code ?? "")
    ? `${NO_ELIGIBLE_ROUTE_CODES.includes(code ?? "") ? "No configured candidate for this profile can start; if the user disabled it, don't substitute another profile. " : ""}Tell the user, or your parent if you are a subagent: /subagents doctor checks models and sign-in, and /subagents profiles edits the route. Don't run claude or pi from the shell instead.`
    : undefined;

export const unconfirmedActionRecovery =
  "The action may already have taken effect. Do not resend, retry, or launch a replacement while the outcome or cleanup is unconfirmed; inspect the run with agent_read before choosing recovery.";
