import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Str from "effect/String";
import type { AskUserAnswer, AskUserAnswerDraft, AskUserOutcome, QuestionnaireAction, QuestionnaireState, QuestionDraft } from "./model.ts";
import type { AskUserQuestion, AskUserRequest } from "./schema.ts";
import { validateQuestionnaireInput } from "./validation.ts";

export const createQuestionnaireState = (request: AskUserRequest): QuestionnaireState => ({
  request,
  currentTab: 0,
  reviewCursor: 0,
  drafts: Arr.map(request.questions, () => ({ cursor: 0 })),
});

export function reduceQuestionnaire(state: QuestionnaireState, action: QuestionnaireAction): QuestionnaireState {
  const { questions } = state.request;
  if (action.type === "set-tab") return { ...state, currentTab: Math.max(0, Math.min(questions.length, action.tab)) };
  if (action.type === "move-tab") {
    const count = questions.length + 1;
    return { ...state, currentTab: (state.currentTab + action.delta + count) % count };
  }
  if (action.type === "set-review-cursor") return { ...state, reviewCursor: action.cursor };

  const index = action.question;
  const draft = state.drafts[index];
  const question = questions[index];
  if (!draft || !question) return state;
  const set = (next: QuestionDraft) => ({ ...state, drafts: Arr.map(state.drafts, (item, position) => (position === index ? next : item)) });
  switch (action.type) {
    case "set-cursor":
      return set({ ...draft, cursor: action.cursor });
    case "set-note": {
      const { note: _, ...rest } = draft;
      const note = Str.trim(action.note);
      return set(note ? { ...draft, note } : rest);
    }
    case "set-text":
    case "set-custom": {
      const kind = action.type === "set-text" ? "text" : "custom";
      if ((question.mode === "text") !== (kind === "text")) return state;
      const checked = validateQuestionnaireInput(action.text, kind);
      return checked.error !== undefined ? state : set({ ...draft, answer: { kind, text: checked.value } });
    }
    case "select-one":
    case "toggle-many": {
      const mode = action.type === "select-one" ? "single" : "multiple";
      if (question.mode !== mode) return state;
      const choice = question.choices[action.choice];
      if (!choice) return state;
      const { answer, ...rest } = draft;
      const selected = answer?.kind === "choices" ? answer.values : [];
      // Keep the question's order regardless of the order the choices were toggled.
      const values =
        mode === "single"
          ? [choice.value]
          : Arr.filterMap(question.choices, ({ value }) => (selected.includes(value) !== (value === choice.value) ? Result.succeed(value) : Result.failVoid));
      return set(values.length ? { ...draft, answer: { kind: "choices", values } } : rest);
    }
  }
  return state;
}

export const isQuestionnaireComplete = (state: QuestionnaireState): boolean => Arr.every(state.drafts, (draft) => draft.answer !== undefined);

export function finalizeAskUserAnswer(question: AskUserQuestion, draft: AskUserAnswerDraft): AskUserAnswer {
  if (draft.kind !== "choices") return { key: question.key, ...draft };
  if (question.mode === "text") throw new Error("Text questions cannot have choice answers.");

  const choicesByValue = new Map(Arr.map(question.choices, (choice) => [choice.value, choice] as const));
  const selected = Arr.getSomes(Arr.map(Arr.dedupe(draft.values), (value) => Option.fromNullishOr(choicesByValue.get(value))));
  const answer: AskUserAnswer = {
    key: question.key,
    kind: "choices",
    values: Arr.map(selected, (choice) => choice.value),
    labels: Arr.map(selected, (choice) => choice.label),
  };
  return draft.note ? { ...answer, note: draft.note } : answer;
}

export function submitQuestionnaire(state: QuestionnaireState): AskUserOutcome | undefined {
  if (!isQuestionnaireComplete(state)) return undefined;
  const answers = Arr.filterMap(state.drafts, (draft, index) => {
    const answer = draft.answer;
    const question = state.request.questions[index];
    if (!answer || !question) return Result.failVoid;
    return Result.succeed(finalizeAskUserAnswer(question, draft.note ? { ...answer, note: draft.note } : answer));
  });
  return { outcome: "submitted", answers };
}

export const cancelQuestionnaire = (): AskUserOutcome => ({ outcome: "cancelled", answers: [] });
