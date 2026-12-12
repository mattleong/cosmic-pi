import * as Schema from "effect/Schema";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { CompactIssueSchema } from "./compact-issues";

export const CompactOutcomeSchema = Schema.Literals([
  "success",
  "returned",
  "queued",
  "paused",
  "warning",
  "attention",
  "error",
  "cancelled",
  "uncertain",
]);
const Labels = Schema.Array(Schema.String);
const Fields = {
  compactSubject: Schema.optionalKey(Schema.String),
  pathSubject: Schema.optionalKey(Schema.Literal(true)),
  action: Schema.optionalKey(Schema.String),
  counters: Schema.optionalKey(Labels),
  metadata: Schema.optionalKey(Labels),
  subjectState: Schema.optionalKey(Schema.Literal(true)),
  showTiming: Schema.optionalKey(Schema.Literal(true)),
  showShortTiming: Schema.optionalKey(Schema.Literal(true)),
  issues: Schema.optionalKey(Schema.Array(CompactIssueSchema)),
};
const Summary = Schema.Struct({
  ...Fields,
  subject: Schema.String,
  commandSubject: Schema.optionalKey(Schema.Literal(true)),
  subjectAlternatives: Schema.optionalKey(Labels),
  outcome: Schema.optionalKey(CompactOutcomeSchema),
  waiting: Schema.optionalKey(Schema.Literal(true)),
  queued: Schema.optionalKey(Schema.Literal(true)),
  messageIcon: Schema.optionalKey(Schema.Literals(["sent", "received"])),
  expandLabel: Schema.optionalKey(Schema.Union([Schema.String, Schema.Literal(false)])),
  expandsSubjectOnly: Schema.optionalKey(Schema.Literal(true)),
  children: Schema.optionalKey(
    Schema.Struct({
      total: Schema.Natural,
      noun: Schema.optionalKey(Schema.String),
      showAll: Schema.optionalKey(Schema.Literal(true)),
      entries: Schema.Array(
        Schema.Struct({
          ...Fields,
          label: Schema.String,
          returnedCheckmark: Schema.optionalKey(Schema.Literal(true)),
          details: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({
                label: Schema.String,
                text: Schema.String,
                verbatim: Schema.optionalKey(Schema.Literal(true)),
              }),
            ),
          ),
          subject: Schema.optionalKey(Schema.String),
          durationMs: Schema.optionalKey(Schema.Finite),
          status: Schema.Literals(["pending", "running", ...CompactOutcomeSchema.literals]),
        }),
      ),
    }),
  ),
});

const isSummary = Schema.is(Summary);

export type SafeCompactSummary = typeof Summary.Type;

export function isSafeCompactSummary<Value>(value: Value): value is Value & SafeCompactSummary {
  return invokeHostCallback(() => isSummary(value), false);
}
