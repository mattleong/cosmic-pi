import {
  failureEvidence,
  InvalidSubagentRequestError,
  SubagentNotFoundError,
  SubagentProcessError,
  type SubagentError,
  userFailureText,
} from "../run/errors.ts";

const keptUserMessage = (error: SubagentError) => ({ userMessage: userFailureText(error) });

const hasCodePrefix = (message: string, code: string): boolean => message.startsWith(`[${code}]`);

export const codedRefusal = (error: InvalidSubagentRequestError): InvalidSubagentRequestError =>
  error.code !== undefined && !hasCodePrefix(error.message, error.code)
    ? InvalidSubagentRequestError.make({ ...failureEvidence(error), code: error.code, message: `[${error.code}] ${error.message}`, ...keptUserMessage(error) })
    : error;

/** The code a run-not-found failure carries in its tool text. */
const RUN_NOT_FOUND_CODE = "subagent_run_not_found";

/** Failures carry their code in the text, the only part of a thrown tool error Pi keeps, so the renderer can classify them without parsing the IDs they name. */
export const codedFailure = (error: SubagentError): SubagentError => {
  if (error._tag === "InvalidSubagentRequestError") return codedRefusal(error);
  if (error._tag === "SubagentNotFoundError")
    return hasCodePrefix(error.message, RUN_NOT_FOUND_CODE)
      ? error
      : SubagentNotFoundError.make({ id: error.id, message: `[${RUN_NOT_FOUND_CODE}] ${error.message}`, ...keptUserMessage(error) });
  if (error._tag === "SubagentProcessError" && error.code !== undefined && !hasCodePrefix(error.message, error.code))
    return SubagentProcessError.make({
      operation: error.operation,
      ...failureEvidence(error),
      code: error.code,
      message: `[${error.code}] ${error.message}`,
      ...keptUserMessage(error),
    });
  return error;
};
