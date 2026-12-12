import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import type {
  AsyncQuestionnaireResult,
  AsyncQuestionnaireSnapshot,
} from "../questionnaire/async-model.ts";
import type { AskUserOutcome } from "../questionnaire/model.ts";
import type { AskUserAsyncControl } from "../questionnaire/schema.ts";
import {
  QUESTIONNAIRE_CONTRACT_ID,
  QUESTIONNAIRE_CONTRACT_VERSION,
  encodeQuestionnaireContract,
  type AskUserAsyncContract,
  type AskUserAsyncControlContract,
  type QuestionnaireContract,
} from "./contract-schema.ts";

const envelope = {
  contract: QUESTIONNAIRE_CONTRACT_ID,
  version: QUESTIONNAIRE_CONTRACT_VERSION,
} as const;

const projectOutcome = ({ outcome, answers }: AskUserOutcome): AskUserOutcome =>
  outcome === "cancelled"
    ? { outcome, answers }
    : {
        outcome,
        answers: Arr.map(answers, (answer) => ({
          key: answer.key,
          ...(answer.note !== undefined && { note: answer.note }),
          ...(answer.kind === "choices"
            ? { kind: answer.kind, values: answer.values, labels: answer.labels }
            : { kind: answer.kind, text: answer.text }),
        })),
      };

function projectSnapshot(snapshot: AsyncQuestionnaireSnapshot, includeOutcome = true) {
  const { requestId, deliveryId, status, presentation, independentWork, blockedWork, delivery } =
    snapshot;
  return {
    requestId,
    deliveryId,
    status,
    ...(presentation !== undefined && { presentation }),
    independentWork,
    blockedWork,
    delivery,
    ...(includeOutcome &&
      snapshot.outcome !== undefined && { outcome: projectOutcome(snapshot.outcome) }),
  };
}

export const askUserAsyncContract = (
  snapshot: AsyncQuestionnaireSnapshot,
): AskUserAsyncContract => ({
  ...envelope,
  tool: "ask_user_async",
  request: projectSnapshot(snapshot),
});
export const askUserAsyncControlContract = (
  input: AskUserAsyncControl,
  result: AsyncQuestionnaireResult,
): AskUserAsyncControlContract => ({
  ...envelope,
  tool: "ask_user_async_control",
  action: input.action,
  ...(input.requestId !== undefined && { requestId: input.requestId }),
  requests: Arr.map(result.requests, (snapshot) =>
    projectSnapshot(snapshot, input.action !== "status" || input.requestId !== undefined),
  ),
});

export const questionnaireToolResult = <Details>(
  text: string,
  details: Details,
  contract: QuestionnaireContract,
): AgentToolResult<Details> => {
  const structuredContent = encodeQuestionnaireContract(contract);
  const failed = structuredContent === undefined;
  const message = failed
    ? `Questionnaire result is unavailable; the action may have taken effect\n${text}`
    : text;
  return {
    content: [{ type: "text", text: message }],
    details,
    ...(failed ? { isError: true } : { structuredContent }),
  };
};
