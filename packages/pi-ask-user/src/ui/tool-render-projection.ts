import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { headingValue, type CompactSummary } from "pi-tool-presentation";
import { findOrUndefined } from "pi-cosmic-core/array";
import { countLabel } from "pi-cosmic-core/display";
import { joinInline } from "pi-cosmic-ui/manager";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { stripTerminalControls } from "pi-cosmic-core/security";
import * as Receipts from "../questionnaire/async-model.ts";
import { ASYNC_CONTROL_ACTIONS, MAX_CHOICES, MAX_KEY_LENGTH, MAX_QUESTIONS, MAX_TITLE_LENGTH } from "../questionnaire/schema.ts";
import { questionTitles } from "./layout.ts";

const boundedList =
  (max: number) =>
  <S extends Schema.Top>(item: S) =>
    Schema.Array(item).check(Schema.isMaxLength(max));
const questions = boundedList(MAX_QUESTIONS);
const choices = boundedList(MAX_CHOICES);
const optionalText = Schema.optional(Schema.String);
const answerFields = { key: Schema.String, note: optionalText };

const answerOutcome = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("cancelled") }),
  Schema.Struct({
    outcome: Schema.Literal("submitted"),
    answers: questions(
      Schema.Union([
        Schema.Struct({ ...answerFields, kind: Schema.Literal("choices"), labels: choices(Schema.String) }),
        Schema.Struct({ ...answerFields, kind: Schema.Literals(["custom", "text"]), text: Schema.String }),
      ]),
    ),
  }),
]);
export type ReplayedOutcome = typeof answerOutcome.Type;

/** The progress a live call reports about its questions: on screen, hidden, or queued behind others. A blocking questionnaire reports only that it opened. */
const PresentationProgressSchema = Schema.Struct({ questionnaire: Receipts.PendingPresentationSchema });
export type PresentationProgress = typeof PresentationProgressSchema.Type;
export const presentationProgress = (presentation: Receipts.PendingPresentation): PresentationProgress => ({ questionnaire: presentation });
export const QUESTIONS_SHOWN = presentationProgress("open");
const decodePresentationProgress = decodeUnknownOrUndefined(PresentationProgressSchema);
/** The presentation a live call's progress `details` report, if any. */
export const decodePresentation = Fn.flow(decodePresentationProgress, (progress): Receipts.PendingPresentation | undefined => progress?.questionnaire);
export type ReplayedAnswer = Extract<ReplayedOutcome, { outcome: "submitted" }>["answers"][number];

/**
 * The lone short answer a heading may carry as its fact, `✓ ask_user_answers Colour · red`: one answer without a note, a single choice or written words short
 * enough for `headingValue`. For a call's heading, only trust a choice label the call actually offered.
 */
export function headingAnswer(
  answers: readonly ReplayedAnswer[],
  offered?: NonNullable<ReturnType<typeof decodeCompactChoices>>["questions"],
): string | undefined {
  const [answer] = answers;
  if (!answer || answers.length !== 1 || Str.trim(answer.note ?? "")) return undefined;
  if (answer.kind !== "choices") return headingValue(answer.text);
  const [label] = answer.labels;
  if (label === undefined || answer.labels.length !== 1) return undefined;
  if (offered) {
    const options = findOrUndefined(offered, (question) => question.key === answer.key)?.choices;
    if (!options || !Arr.some(options, (choice) => choice.label === label)) return undefined;
  }
  return headingValue(label);
}

/** Count answers behind expansion, or keep the lone answer even where it's a word the glyph says. */
export const answerFacts = (count: number, lone?: string): Pick<CompactSummary, "counters" | "subjectState"> =>
  lone === undefined ? { counters: count ? [countLabel(count, "answer")] : [] } : { counters: [lone], subjectState: true };
export const decodeOutcome = decodeUnknownOrUndefined(answerOutcome);

const ids = { requestId: Schema.String, deliveryId: Schema.String };
// Decode titles separately, so a malformed label never hides a row or a delivery.
const storedTitles = Schema.optional(Schema.Unknown);
export const notification = decodeUnknownOrUndefined(Schema.Struct({ ...ids, generation: Schema.String, outcome: answerOutcome, titles: storedTitles }));
const asyncSnapshot = Schema.Struct({
  ...ids,
  status: Receipts.AsyncStatusSchema,
  delivery: Receipts.AsyncDeliverySchema,
  outcome: Schema.optional(answerOutcome),
  presentation: Schema.optional(Receipts.AsyncPresentationSchema),
  titles: storedTitles,
});
export type ReplayedSnapshot = typeof asyncSnapshot.Type & { readonly state: QuestionnaireState | undefined };

const asyncList = Schema.Struct({ requests: boundedList(Receipts.MAX_RETAINED_REQUESTS)(asyncSnapshot) });

/** Classify a receipt or list once. An invalid state disqualifies the aggregate, never shifting the labels on individual rows. */
export const asyncView = Fn.flow(decodeUnknownOrUndefined(Schema.Union([asyncSnapshot, asyncList])), (decoded) => {
  if (!decoded) return {};
  const rows = Arr.map("requests" in decoded ? decoded.requests : [decoded], (row) => ({ ...row, state: questionnaireState(row) }));
  const states = Arr.map(rows, (row) => row.state);
  return { rows, states: Arr.every(states, Predicate.isNotUndefined) ? states : undefined, only: rows.length === 1 ? rows[0] : undefined };
});

export const decodeAsyncControl = decodeUnknownOrUndefined(Schema.Struct({ action: Schema.Literals(ASYNC_CONTROL_ACTIONS), requestId: optionalText }));

export const isStatusList = Fn.flow(decodeAsyncControl, (control) => control?.action === "status" && control.requestId === undefined);

export const decodeCallQuestions = decodeUnknownOrUndefined(
  Schema.Struct({ questions: questions(Schema.Struct({ title: Schema.String, key: optionalText })) }),
);

export const titlesLabel = (titles: Parameters<typeof questionTitles>[0]) => questionTitles(titles) || undefined;

export const callTitles = Fn.flow(decodeCallQuestions, (decoded) => titlesLabel(decoded?.questions ?? []));

const decodeTitles = decodeUnknownOrUndefined(
  questions(Schema.Struct({ key: Schema.String.check(Schema.isMaxLength(MAX_KEY_LENGTH)), title: Schema.String.check(Schema.isMaxLength(MAX_TITLE_LENGTH)) })),
);

/** Stored async question titles as one heading subject, or undefined when they don't decode. */
export const storedTitlesLabel = Fn.flow(decodeTitles, (titles) => titlesLabel(titles ?? []));

/** Question titles by answer key from stored async details; none when they don't decode. */
const titleMap = (titles: ReadonlyArray<{ readonly key?: string | undefined; readonly title: string }> = []): ReadonlyMap<string, string> =>
  new Map(Arr.filterMap(titles, ({ key, title }) => (key === undefined ? Result.failVoid : Result.succeed([key, title] as const))));
export const titlesOf = Fn.flow(decodeTitles, titleMap);
export const titlesByKey = Fn.flow(decodeCallQuestions, (decoded) => titleMap(decoded?.questions));

/** What a questionnaire call asked, for its readable expanded request. */
const requestChoice = Schema.Struct({ label: Schema.String, description: optionalText, preview: optionalText });
const requestQuestion = Schema.Struct({
  title: Schema.String,
  prompt: Schema.String,
  mode: Schema.optional(Schema.Literals(["single", "multiple", "text"])),
  choices: Schema.optional(choices(requestChoice)),
});
const decodeRequestView = decodeUnknownOrUndefined(
  Schema.Struct({ questions: questions(requestQuestion), askedBy: optionalText, independentWork: optionalText, blockedWork: optionalText }),
);
export type RequestView = NonNullable<ReturnType<typeof decodeRequestView>>;

/** A call's arguments, read as an async control, a questionnaire, or plain fields. */
export type RequestArguments = NonNullable<ReturnType<typeof requestArguments>>;

export const requestArguments = Fn.flow(
  decodeUnknownOrUndefined(Schema.Record(Schema.String, Schema.Unknown)),
  (fields) => fields && { fields, control: decodeAsyncControl(fields), request: decodeRequestView(fields) },
);

export const decodeCompactChoices = decodeUnknownOrUndefined(
  Schema.Struct({
    questions: questions(
      Schema.Struct({ key: Schema.String, title: Schema.String, choices: Schema.optional(choices(Schema.Struct({ label: Schema.String }))) }),
    ),
  }),
);
const textPart = decodeUnknownOrUndefined(Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }));
const replayContent = decodeUnknownOrUndefined(Schema.Union([Schema.String, Schema.Array(Schema.Unknown)]));

// Each part is stripped alone, so an unterminated control string in one part can't swallow the next.
export const contentText = Fn.flow(replayContent, (decoded) => {
  if (Predicate.isString(decoded)) return stripTerminalControls(decoded);
  const lines = Arr.flatMap(decoded ?? [], (part) => {
    const text = textPart(part);
    return text ? [stripTerminalControls(text.text)] : [];
  });
  return Arr.join(lines, "\n");
});

/** `waiting` is on screen; `hidden` is open but hidden until the user resumes it. */
const STATE_ORDER = ["failed", "waiting", "hidden", "queued", "answered", "cancelled"] as const;
export type QuestionnaireState = (typeof STATE_ORDER)[number];

function questionnaireState(row: typeof asyncSnapshot.Type): QuestionnaireState | undefined {
  const { status, presentation, outcome } = row;
  if (outcome && outcome.outcome !== status) return undefined;
  if (outcome?.outcome === "submitted" && !outcome.answers.length) return undefined;
  if (status === "submitted") return "answered";
  if (status !== "pending") return status;
  if (row.delivery !== "pending" || presentation === "settled") return undefined;
  return presentation === "queued" || presentation === "hidden" ? presentation : "waiting";
}

const stateWord = (state: QuestionnaireState, count: number): string => (state !== "waiting" ? state : count === 1 ? "needs your input" : "need your input");

export const stateWords = (state: QuestionnaireState): readonly string[] => [stateWord(state, 1)];

/**
 * Alternatives, widest first: every state's count, then the most pressing state among them all (`1 of 3 needs your input`, then `1 needs your input`), so a
 * narrow row keeps that state's count before only a total. A `partial` list covers only some of a call's questionnaires, so its shorter forms never total it:
 * `1 needs your input`, not `1 of 4 needs your input`.
 */
export function stateCounts(states: readonly QuestionnaireState[], partial = false): readonly string[] {
  if (states.length === 0) return ["no questionnaires", "none"];
  const counted = Arr.filterMap(STATE_ORDER, (state) => {
    const count = Arr.filter(states, (entry) => entry === state).length;
    return count === 0 ? Result.failVoid : Result.succeed([count, stateWord(state, count)] as const);
  });
  const wording = joinInline(Arr.map(counted, ([count, word]) => `${count} ${word}`));
  const [first, ...others] = counted;
  if (partial) return [...new Set([wording, ...(first ? [`${first[0]} ${first[1]}`] : [])])];
  const pressing = first && others.length > 0 ? [`${first[0]} of ${states.length} ${first[1]}`, `${first[0]} ${first[1]}`] : [];
  return [...new Set([wording, ...pressing, countLabel(states.length, "questionnaire")])];
}

const DELIVERY_WORDS = {
  pending: "not delivered yet",
  sending: "delivering",
  sent: "delivered automatically",
  failed: "automatic delivery failed",
  waiter: "returned to an await",
  none: undefined,
} as const satisfies Readonly<Record<ReplayedSnapshot["delivery"], string | undefined>>;

/** IDs and delivery of async requests, for expanded details; a list leads each with the titles its Questionnaires section names it by, as `Colour: request-1`. */
export function requestFacts(rows: readonly ReplayedSnapshot[], list: boolean): string[] {
  return Arr.map(rows, (row) => {
    const titles = list ? storedTitlesLabel(row.titles) : undefined;
    return joinInline([titles === undefined ? row.requestId : `${titles}: ${row.requestId}`, `delivery ID ${row.deliveryId}`, DELIVERY_WORDS[row.delivery]]);
  });
}

export const deliveryFacts = (requestId: string, deliveryId: string): string[] => [joinInline([requestId, `delivery ID ${deliveryId}`])];
