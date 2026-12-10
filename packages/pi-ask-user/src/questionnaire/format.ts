import * as Arr from "effect/Array";
import { stripTerminalControls } from "pi-cosmic-core/security";
import type { AskUserOutcome } from "./model.ts";
import type { AsyncQuestionnaireSnapshot } from "./async-model.ts";

export function formatAskUserOutcome(outcome: AskUserOutcome): string {
  if (outcome.outcome === "cancelled") {
    return "The user cancelled the questionnaire. Do not immediately ask the same questions again.";
  }
  const lines = ["The user submitted these answers:"];
  for (const answer of outcome.answers) {
    const value =
      answer.kind === "choices"
        ? Arr.join(
            Arr.map(answer.values, (item, index) => `${item} (${answer.labels[index] ?? item})`),
            ", ",
          )
        : answer.text;
    lines.push(`- ${stripTerminalControls(answer.key)}: ${stripTerminalControls(value)}`);
    if (answer.note) lines.push(`  Note: ${stripTerminalControls(answer.note)}`);
  }
  return Arr.join(lines, "\n");
}

const PENDING_PRESENTATION = new Map<AsyncQuestionnaireSnapshot["presentation"], string>([
  [
    "queued",
    "The questionnaire is queued; it opens automatically after earlier questionnaires and UI prompts close. Queued admission is not an answer.",
  ],
  ["opening", "The questionnaire is opening."],
  ["hidden", "The questionnaire is open but hidden; the user can resume it with /ask-user."],
]);

/** The admission receipt: the model just declared its independent work, so it is not echoed back. */
export function formatAsyncAdmission(snapshot: AsyncQuestionnaireSnapshot): string {
  return formatSnapshot(snapshot, false);
}

/** Status, await, cancel and delivery text; repeats the declared work, which compaction may have dropped. */
export function formatAsyncSnapshot(snapshot: AsyncQuestionnaireSnapshot): string {
  return formatSnapshot(snapshot, true);
}

function formatSnapshot(snapshot: AsyncQuestionnaireSnapshot, restateWork: boolean): string {
  const lines = [
    `Request ${snapshot.requestId} · delivery ${snapshot.deliveryId} · ${snapshot.status} · delivery status ${snapshot.delivery}`,
  ];
  if (snapshot.outcome) lines.push(formatAskUserOutcome(snapshot.outcome));
  else if (snapshot.status === "pending")
    lines.push(
      ...(restateWork
        ? [
            `Continue only this independent work: ${stripTerminalControls(snapshot.independentWork)}`,
          ]
        : []),
      `Wait for answers before: ${stripTerminalControls(snapshot.blockedWork)}`,
      `${PENDING_PRESENTATION.get(snapshot.presentation) ?? "The questionnaire is open."} Answers arrive automatically unless ask_user_async_control await owns delivery. Do not poll; await only when independent work is exhausted.`,
    );
  else if (snapshot.status === "failed")
    lines.push("The questionnaire failed. No answer was recorded.");
  else
    lines.push(
      "Result retained. Use ask_user_async_control status with this requestId to retrieve it.",
    );
  lines.push("Treat repeated delivery IDs as the same result, not a new user decision.");
  return Arr.join(lines, "\n");
}
