import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { AskUserHostError } from "../questionnaire/errors.ts";
import type { AskUserAnswer, AskUserAnswerDraft, AskUserOutcome } from "../questionnaire/model.ts";
import { cancelQuestionnaire, finalizeAskUserAnswer } from "../questionnaire/reducer.ts";
import type { AskUserHost } from "../questionnaire/service.ts";
import { type AskUserChoiceQuestion, type AskUserQuestion, type AskUserRequest } from "../questionnaire/schema.ts";
import { validateQuestionnaireInput } from "../questionnaire/validation.ts";
import type { AskUserPromptGate } from "./host-prompt.ts";
import { askerLabel, titleLabel } from "../ui/layout.ts";
import type { AskUserDialogBridge } from "./host-ui.ts";

const hostError = (operation: string) => AskUserHostError.make({ operation, message: `Couldn't ${operation} the questionnaire.` });

const notify = (ui: ExtensionUIContext, message: string, level: "info" | "warning" = "info") => Effect.sync(() => notifyAtHostBoundary({ ui }, message, level));

const excerpt = (text: string, length = 600) => Fn.pipe(stripTerminalControls(text), Str.slice(0, length));

const dialogCall = <A>(run: (signal: AbortSignal) => Promise<A>): Effect.Effect<A, AskUserHostError> =>
  Effect.tryPromise({ try: run, catch: () => hostError("open") });

const boundedInput = Effect.fn("AskUserHost.boundedInput")(function* (
  ui: ExtensionUIContext,
  title: string,
  placeholder: string,
  kind: "custom" | "text" | "note" = "custom",
): Effect.fn.Return<string | undefined, AskUserHostError> {
  let rejected: { readonly text: string; readonly error: string } | undefined;
  while (true) {
    const draft = rejected;
    // Native input can't be prefilled, so a nonblank answer that was too long reopens in the
    // editor for trimming. Pi's editor dialog takes no abort signal.
    const value = yield* draft === undefined
      ? dialogCall((signal) => ui.input(title, placeholder, { signal }))
      : dialogCall(() => ui.editor(`${title}\n\n${draft.error}`, draft.text));
    if (value === undefined) return undefined;
    const checked = validateQuestionnaireInput(value, kind);
    if (checked.error === undefined) return checked.value;
    yield* notify(ui, checked.error, "warning");
    rejected = Str.trim(value) ? { text: value, error: checked.error } : undefined;
  }
});

const previewText = (question: AskUserQuestion): string => {
  if (question.mode === "text") return "";
  const previews = Arr.flatMap(question.choices, (choice, index) =>
    choice.preview ? [`\n--- ${index + 1}. ${stripTerminalControls(choice.label)} preview ---\n${excerpt(choice.preview)}`] : [],
  );
  return Fn.pipe(Arr.join(previews, "\n"), Str.slice(0, 1_500));
};

const selectIndex = (ui: ExtensionUIContext, title: string, options: string[]) =>
  dialogCall((signal) => ui.select(title, options, { signal })).pipe(Effect.map((selected) => (selected === undefined ? -1 : options.indexOf(selected))));

function parseSelection(value: string, { choices }: AskUserChoiceQuestion): string[] | string {
  const tokens = Arr.filter(Str.split(value, /[\s,]+/), Str.isNonEmpty);
  if (!tokens.length || !Arr.every(tokens, (token) => /^\d+\.?$/.test(token)))
    return 'Enter only choice numbers, or go back and choose "Write a custom answer"';
  const values = [];
  for (const token of tokens) {
    const choice = choices[Number.parseInt(token, 10) - 1];
    if (!choice) return `Use choice numbers from 1 to ${choices.length}`;
    values.push(choice.value);
  }
  return values;
}

const askChoice = Effect.fn("AskUserHost.askChoice")(function* (
  ui: ExtensionUIContext,
  question: AskUserChoiceQuestion,
  title: string,
): Effect.fn.Return<AskUserAnswerDraft | undefined, AskUserHostError> {
  const multiple = question.mode === "multiple";
  const lines = Arr.map(
    question.choices,
    ({ label, description }, index) => `${index + 1}. ${stripTerminalControls(label)} — ${stripTerminalControls(description)}`,
  );
  const prompt = multiple ? `${title}\n\nHow would you like to answer?` : title;
  const options = multiple ? ["Choose listed options", "Write a custom answer"] : [...lines, `${lines.length + 1}. Write a custom answer`];
  while (true) {
    const index = yield* selectIndex(ui, prompt, options);
    if (index < 0) return undefined;
    if (index === options.length - 1) {
      const text = yield* boundedInput(ui, `${title}\n\nWrite your answer:`, "Your answer");
      if (text !== undefined) return { kind: "custom", text };
      yield* notify(
        ui,
        multiple
          ? "Custom answer dismissed; choose options, write an answer, or cancel the question"
          : "Custom answer dismissed; choose an option or cancel the question",
      );
    } else if (multiple) {
      const numbers = `${title}\n\n${Arr.join(lines, "\n")}\n\nEnter choice numbers separated by commas.`;
      while (true) {
        const value = yield* boundedInput(ui, numbers, "1,3");
        if (value === undefined) break;
        const values = parseSelection(value, question);
        if (Arr.isArray(values)) return { kind: "choices", values };
        yield* notify(ui, values, "warning");
      }
      yield* notify(ui, "Choice selection dismissed; choose how to answer or cancel the question");
    } else {
      const choice = question.choices[index];
      if (choice) return { kind: "choices", values: [choice.value] };
    }
  }
});

const askOptionalNote = Effect.fn("AskUserHost.askOptionalNote")(function* (
  ui: ExtensionUIContext,
  question: AskUserQuestion,
  answer: AskUserAnswerDraft,
  existingNote: string | undefined,
): Effect.fn.Return<AskUserAnswerDraft | undefined, AskUserHostError> {
  const title = `Optional note for [${titleLabel(question.title)}]`;
  const options = existingNote ? ["Keep current note", "Edit note", "Remove note"] : ["Continue without a note", "Add a note"];
  const currentNote = existingNote ? `\n\nCurrent note: ${excerpt(existingNote)}` : "";
  while (true) {
    const selected = yield* selectIndex(ui, title + currentNote, options);
    if (selected === 0) return existingNote ? { ...answer, note: existingNote } : answer;
    if (selected === 2) return answer;
    if (selected !== 1) return undefined;
    const note = yield* boundedInput(ui, `${title}\n\nLeave blank to omit the note.`, "Optional context", "note");
    if (note !== undefined) return note ? { ...answer, note } : answer;
    yield* notify(ui, "Note dismissed; choose how to continue");
  }
});

const askRpcQuestion = Effect.fn("AskUserHost.askRpcQuestion")(function* (
  ui: ExtensionUIContext,
  question: AskUserQuestion,
  asker: string | undefined,
  existingNote?: string,
): Effect.fn.Return<AskUserAnswerDraft | undefined, AskUserHostError> {
  // A native dialog has one title, so it names another agent's question there too.
  const title = `${asker === undefined ? "" : `${askerLabel(asker)} asks: `}[${titleLabel(question.title)}] ${stripTerminalControls(question.prompt)}${previewText(question)}`;
  const answer = yield* question.mode === "text"
    ? boundedInput(ui, title, "Your answer", "text").pipe(Effect.map((text) => (text === undefined ? undefined : { kind: "text" as const, text })))
    : askChoice(ui, question, title);
  if (!answer) return undefined;
  return yield* askOptionalNote(ui, question, answer, existingNote);
});

const answerSummary = (answer: AskUserAnswer): string => {
  const value = answer.kind === "choices" ? Arr.join(answer.labels, ", ") : answer.text;
  const note = answer.note ? ` · note: ${excerpt(answer.note, 80)}` : "";
  return excerpt(value, 120) + note;
};

const runRpc = Effect.fn("AskUserHost.runRpc")(function* (
  ctx: ExtensionContext,
  { questions, askedBy }: AskUserRequest,
): Effect.fn.Return<AskUserOutcome, AskUserHostError> {
  const answers: AskUserAnswer[] = [];
  const titles = Arr.map(questions, (question) => titleLabel(question.title));
  const edits = Arr.map(titles, (title, index) => `Edit ${index + 1}. ${title}`);
  let index = 0;
  while (true) {
    if (index === questions.length) {
      const lines = Arr.map(answers, (answer, i) => `${i + 1}. [${titles[i] ?? answer.key}] ${answerSummary(answer)}`);
      const title = Arr.join(["Review answers", ...lines], "\n");
      const selected = yield* selectIndex(ctx.ui, title, ["Submit answers", ...edits, "Cancel questionnaire"]);
      if (selected === 0) return { outcome: "submitted", answers };
      index = selected - 1;
    }
    const question = questions[index];
    if (!question) return cancelQuestionnaire();
    const draft = yield* askRpcQuestion(ctx.ui, question, askedBy, answers[index]?.note);
    if (!draft) return cancelQuestionnaire();
    answers[index] = finalizeAskUserAnswer(question, draft);
    index = answers.length;
  }
});

export const askUserHost = (ctx: ExtensionContext, bridge: AskUserDialogBridge, promptGate?: AskUserPromptGate): AskUserHost =>
  ctx.mode === "tui"
    ? (request, presence, queued) =>
        Effect.tryPromise({ try: () => import("./host-tui.ts"), catch: () => hostError("load") }).pipe(
          Effect.flatMap(({ askUserTuiHost }) => askUserTuiHost(ctx, bridge, promptGate)(request, presence, queued)),
        )
    : (request) => runRpc(ctx, request);
