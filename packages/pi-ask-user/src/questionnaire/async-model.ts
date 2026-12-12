import * as Schema from "effect/Schema";
import { QuestionnaireOutcomeSchema } from "./protocol.ts";
import { MAX_WORK_DESCRIPTION_LENGTH } from "./schema.ts";

export const MAX_RETAINED_REQUESTS = 16;

export const AsyncStatusSchema = Schema.Literals(["pending", "submitted", "cancelled", "failed"]);
export const AsyncPresentationSchema = Schema.Literals([
  "queued",
  "opening",
  "open",
  "hidden",
  "settled",
]);
export const AsyncDeliverySchema = Schema.Literals([
  "pending",
  "sending",
  "sent",
  "failed",
  "waiter",
  "none",
]);
export const PendingPresentationSchema = Schema.Literals(["open", "hidden", "queued"]);

const text = (maximum: number) =>
  Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const RequestId = text(100);
const WorkDescription = text(MAX_WORK_DESCRIPTION_LENGTH).check(Schema.isPattern(/\S/));

export const AsyncSnapshotSchema = Schema.Struct({
  requestId: RequestId,
  deliveryId: text(120),
  status: AsyncStatusSchema,
  presentation: Schema.optionalKey(AsyncPresentationSchema),
  independentWork: WorkDescription,
  blockedWork: WorkDescription,
  delivery: AsyncDeliverySchema.annotate({
    description: "sent means the host call returned, not model acknowledgement.",
  }),
  outcome: Schema.optionalKey(QuestionnaireOutcomeSchema),
});

type SnapshotFields = typeof AsyncSnapshotSchema.Type;
export interface AsyncQuestionnaireSnapshot extends SnapshotFields {
  /** Titles that label answers in renderers; never part of model text or structured results. */
  readonly titles?: ReadonlyArray<{ readonly key: string; readonly title: string }>;
}

/** Where a pending questionnaire stands for the user: on screen, hidden, or queued behind others. */
export type PendingPresentation = typeof PendingPresentationSchema.Type;

export interface AsyncQuestionnaireResult {
  readonly requests: ReadonlyArray<AsyncQuestionnaireSnapshot>;
}
