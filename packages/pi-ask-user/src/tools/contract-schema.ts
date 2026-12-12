import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { freezeSnapshot } from "pi-cosmic-core/projection";
import { AsyncSnapshotSchema, MAX_RETAINED_REQUESTS } from "../questionnaire/async-model.ts";
import { ASYNC_CONTROL_ACTIONS } from "../questionnaire/schema.ts";

export const QUESTIONNAIRE_CONTRACT_ID = "pi-ask-user/questionnaire";
export const QUESTIONNAIRE_CONTRACT_VERSION = 1;
const envelope = {
  contract: Schema.Literal(QUESTIONNAIRE_CONTRACT_ID),
  version: Schema.Literal(QUESTIONNAIRE_CONTRACT_VERSION),
};
export const AskUserAsyncContractSchema = Schema.Struct({
  ...envelope,
  tool: Schema.Literal("ask_user_async"),
  request: AsyncSnapshotSchema.annotate({
    description: "Admission receipt, not an answer or permission to begin blocked work.",
  }),
});
export const AskUserAsyncControlContractSchema = Schema.Struct({
  ...envelope,
  tool: Schema.Literal("ask_user_async_control"),
  action: Schema.Literals(ASYNC_CONTROL_ACTIONS).annotate({
    description: "Cancellation can return a submitted outcome when completion won the race.",
  }),
  requestId: Schema.optionalKey(AsyncSnapshotSchema.fields.requestId),
  requests: Schema.Array(AsyncSnapshotSchema).check(Schema.isMaxLength(MAX_RETAINED_REQUESTS)),
});
export const QuestionnaireContractSchema = Schema.Union([
  AskUserAsyncContractSchema,
  AskUserAsyncControlContractSchema,
]);
export type QuestionnaireContract = typeof QuestionnaireContractSchema.Type;
export type AskUserAsyncContract = typeof AskUserAsyncContractSchema.Type;
export type AskUserAsyncControlContract = typeof AskUserAsyncControlContractSchema.Type;

const encodeContract = Schema.encodeExit(Schema.toCodecJson(QuestionnaireContractSchema), {
  errors: "first",
  onExcessProperty: "error",
});

export const encodeQuestionnaireContract = (
  contract: QuestionnaireContract,
): Schema.Json | undefined => {
  try {
    const exit = encodeContract(contract);
    return Exit.isSuccess(exit) ? freezeSnapshot(exit.value) : undefined;
  } catch {
    return undefined;
  }
};
