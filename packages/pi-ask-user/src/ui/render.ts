import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Editor, visibleWidth } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { isQuestionnaireComplete } from "../questionnaire/reducer.ts";
import type { QuestionDraft, QuestionnaireState } from "../questionnaire/model.ts";
import { MAX_CUSTOM_ANSWER_LENGTH, MAX_NOTE_LENGTH, type AskUserQuestion } from "../questionnaire/schema.ts";
import type { PreviewPane } from "./preview-pane.ts";
import { RESUME_HINT } from "../boundary/host-ui.ts";
import { packTabs, appendWrapped, askerLabel, borderLine, joinColumns, titleLabel } from "./layout.ts";
import type { EditorKeyLabels } from "./key-hints.ts";
import { SELECTION_MARKER } from "./viewport.ts";
import { clipToWidth, managerNoticeColor, managerNoticeGlyph } from "pi-cosmic-ui/manager";
import { wrapKeyHints, keyHint, keyHintBar, keyRangeLabel, moveKeyHint } from "pi-cosmic-ui/manager/key-labels";
import { LIST_CURSOR, selectionMarker } from "pi-cosmic-ui/manager/style";
import { formatCount } from "pi-cosmic-core/display";

export type DialogInputMode = Readonly<{ kind: "custom" | "text" | "note"; question: number; editor: Editor }>;

interface QuestionnaireRenderModel {
  readonly theme: Theme;
  readonly state: QuestionnaireState;
  readonly input: DialogInputMode | undefined;
  readonly inputError: string | undefined;
  readonly alternateHelp: boolean;
  readonly externalEditorBusy: boolean;
  readonly keys: EditorKeyLabels;
  readonly preview: PreviewPane;
}

/** One question needs no tabs, progress, or review: answering it submits the questionnaire. */
export const isSingleQuestion = (state: QuestionnaireState): boolean => state.request.questions.length === 1;

function renderHeading({ state, theme }: QuestionnaireRenderModel, width: number): string[] {
  const { questions, askedBy } = state.request;
  const lines: string[] = [];
  const line = (text: string) => appendWrapped(lines, " ", text, width);
  if (askedBy !== undefined) line(`${theme.fg("text", askerLabel(askedBy))} ${theme.fg("dim", "asks")}`);
  const [first] = questions;
  if (first && isSingleQuestion(state)) {
    line(theme.fg("accent", theme.bold(titleLabel(first.title))));
    return lines;
  }
  // Unanswered tabs stay unmarked rather than borrowing the queued glyph.
  const selected = (label: string) => theme.bg("selectedBg", theme.fg("text", label));
  const tabs = Arr.map(questions, ({ title }, index) => {
    const answered = state.drafts[index]?.answer !== undefined;
    const label = titleLabel(title);
    if (index === state.currentTab) return selected(` ${answered ? "✓ " : ""}${label} `);
    return answered ? ` ${theme.fg("success", "✓")} ${theme.fg("muted", label)} ` : theme.fg("muted", ` ${label} `);
  });
  const total = questions.length;
  const reviewing = state.currentTab === total;
  tabs.push(reviewing ? selected(" Review ") : theme.fg(isQuestionnaireComplete(state) ? "accent" : "dim", " Review "));
  lines.push(...packTabs(tabs, width));
  const answered = Arr.filter(state.drafts, (draft) => draft.answer !== undefined).length;
  const position = reviewing ? "" : `Question ${state.currentTab + 1} of ${total} · `;
  line(theme.fg("dim", `${position}${answered} of ${total} answered`));
  return lines;
}

function viewRows({ theme }: QuestionnaireRenderModel, width: number) {
  const lines: string[] = [];
  const append = (prefix: string, value: string, hang = 0) => appendWrapped(lines, prefix, value, width, hang);
  const option = (focused: boolean, text: string, hang = 0, color: "success" | "accent" | "text" | "dim" = focused ? "accent" : "text") =>
    append(focused ? SELECTION_MARKER + theme.fg("accent", `${LIST_CURSOR} `) : "  ", theme.fg(color, text), hang);
  return { lines, append, option };
}

function renderQuestion(model: QuestionnaireRenderModel, question: AskUserQuestion, draft: QuestionDraft, width: number): string[] {
  const { theme } = model;
  const { cursor, answer } = draft;
  const { lines, append, option } = viewRows(model, width);
  append(" ", theme.fg("text", stripTerminalControls(question.prompt)));
  lines.push("");
  const choices = question.mode === "text" ? [] : question.choices;
  const mode = question.mode === "multiple" ? "multiple" : "single";
  Arr.forEach(choices, (choice, index) => {
    const selected = answer?.kind === "choices" && answer.values.includes(choice.value);
    const marker = `${selectionMarker(mode, selected)} ${index + 1}. `;
    option(cursor === index, marker + stripTerminalControls(choice.label), visibleWidth(marker));
    append("      ", theme.fg("muted", stripTerminalControls(choice.description)));
  });
  const written = answer && answer.kind !== "choices";
  const custom = written ? ` — ${clipToWidth(stripTerminalControls(answer.text), 48)}` : "";
  const label = question.mode === "text" ? (written ? "Edit answer" : "Write an answer") : written ? "Edit custom answer" : "Write a custom answer";
  option(cursor === choices.length, `✎ ${label}${custom}`, 2);

  if (mode === "multiple") {
    const focused = cursor === choices.length + 1;
    const action = isSingleQuestion(model.state) ? "Submit" : "Continue";
    const count = answer?.kind === "choices" ? answer.values.length : 0;
    const value = answer?.kind === "custom" ? "custom answer" : `${count} selected`;
    const color = !answer ? "dim" : focused ? "accent" : "success";
    option(focused, `${action} (${value})`, 0, color);
  }
  // An action row, as the suite writes them: its one key in brackets, then what it does.
  const note = draft.note ? `Edit note — ${clipToWidth(stripTerminalControls(draft.note), 48)}` : "Add a note";
  append("  ", `${model.theme.fg("dim", "[n]")} ${model.theme.fg(draft.note ? "muted" : "dim", note)}`, 4);
  return lines;
}

function renderReview(model: QuestionnaireRenderModel, width: number): string[] {
  const { lines, append, option } = viewRows(model, width);
  Arr.forEach(model.state.request.questions, (question, index) => {
    const draft = model.state.drafts[index];
    const answer = draft?.answer;
    const value =
      answer?.kind === "choices" && question.mode !== "text"
        ? Arr.join(
            Arr.flatMap(question.choices, (choice) => (answer.values.includes(choice.value) ? [choice.label] : [])),
            ", ",
          )
        : answer && answer.kind !== "choices"
          ? answer.text
          : "Unanswered";
    // An unanswered question awaits the user's decision; it is not a problem.
    const mark = answer ? "success" : "attention";
    const tone = managerNoticeColor(mark);
    append(
      " ",
      `${model.theme.fg(tone, `${managerNoticeGlyph(mark)} `)}${model.theme.fg(answer ? "muted" : tone, `${titleLabel(question.title)}: `)}${model.theme.fg(answer ? "text" : tone, stripTerminalControls(value))}`,
      2,
    );
    if (draft?.note) append("   ", model.theme.fg("dim", `Note: ${stripTerminalControls(draft.note)}`));
  });
  lines.push("");
  const complete = isQuestionnaireComplete(model.state);
  const actions = [complete ? "Submit answers" : "Answer next question", "Cancel"];
  Arr.forEach(actions, (action, index) => option(model.state.reviewCursor === index, action));
  return lines;
}

function renderInput(model: QuestionnaireRenderModel, input: DialogInputMode, question: AskUserQuestion, width: number): string[] {
  const { lines, append } = viewRows(model, width);
  const note = input.kind === "note";
  append(" ", model.theme.fg("text", note ? `Note for ${titleLabel(question.title)}` : stripTerminalControls(question.prompt)));
  lines.push(...input.editor.render(width));
  const maximum = note ? MAX_NOTE_LENGTH : MAX_CUSTOM_ANSWER_LENGTH;
  const characterCount = Str.trim(input.editor.getExpandedText()).length;
  append(" ", model.theme.fg(characterCount >= maximum * 0.9 ? "warning" : "dim", `${formatCount(characterCount)} / ${formatCount(maximum)} characters`));
  if (model.externalEditorBusy) append(" ", model.theme.fg("warning", "External editor is open…"));
  if (model.inputError) append(" ", model.theme.fg("warning", model.inputError));
  return lines;
}

function renderQuestionPane(model: QuestionnaireRenderModel, question: AskUserQuestion, draft: QuestionDraft, width: number): string[] {
  const choices = question.mode === "text" ? [] : question.choices;
  const choice = choices[draft.cursor];
  model.preview.setChoice(choice?.preview ? choice : undefined);
  const preview = Arr.some(choices, (candidate) => candidate.preview !== undefined && candidate.preview !== "");
  const split = preview && width >= 92;
  const leftWidth = split ? Math.max(36, Math.floor(width * 0.48)) : width;
  const rightWidth = split ? Math.max(8, width - leftWidth - 2) : width;
  const questionLines = renderQuestion(model, question, draft, leftWidth);
  const lines = split ? joinColumns(questionLines, model.preview.render(rightWidth), leftWidth, rightWidth) : questionLines;
  if (preview && !split) lines.push("", ...model.preview.render(width));
  if (model.inputError) appendWrapped(lines, " ", model.theme.fg("warning", model.inputError), width);
  return lines;
}

/** Default hints stay first; `?` appends aliases and secondary keys rather than replacing them. */
function helpBar({ state, keys, input, alternateHelp }: QuestionnaireRenderModel): string {
  const single = isSingleQuestion(state);
  if (input) {
    const { submit, newLine, externalEditor } = keys;
    const commit = input.kind !== "note" && single ? "Submit" : "Save";
    const hints = [keyHint(submit, commit), newLine && keyHint(newLine, "Newline"), externalEditor && keyHint(externalEditor, "Editor")];
    return keyHintBar({ hints, exit: "nested" }, false);
  }
  const question = state.request.questions[state.currentTab];
  const { cursor, answer } = state.drafts[state.currentTab] ?? { cursor: 0 };
  const choices = question && question.mode !== "text" ? question.choices.length : undefined;
  const choice = choices !== undefined && cursor < choices;
  const toggles = choice && question?.mode === "multiple";
  const choose = question?.mode === "multiple" ? "Toggle" : single ? "Choose & Submit" : "Choose";
  const moves = question?.mode !== "text";
  let verb: string;
  if (!question) verb = state.reviewCursor === 1 ? "Cancel" : isQuestionnaireComplete(state) ? "Submit" : "Answer";
  else if (choice) verb = choose;
  else if (choices !== undefined && cursor > choices) verb = single ? "Submit" : "Continue";
  else verb = answer && answer.kind !== "choices" ? "Edit" : "Write";
  return keyHintBar(
    {
      hints: [moves && moveKeyHint(), keyHint(toggles ? "Space" : "Enter", verb), !single && keyHint("←→", "Switch")],
      more: [
        toggles && keyHint("Enter", "Toggle"),
        choices !== undefined && keyHint(keyRangeLabel(1, choices), choose),
        moves && keyHint("j/k", "Move"),
        question && keyHint("n", "Note"),
        !single && keyHint("Tab/⇧Tab/h/l", "Switch"),
        keyHint("b", `Hide (${RESUME_HINT})`),
        keyHint("PgUp/PgDn", "Scroll"),
        keyHint("Home/End", "Jump"),
      ],
      exit: "decision",
    },
    alternateHelp,
  );
}

function renderBody(model: QuestionnaireRenderModel, width: number): string[] {
  if (model.input) {
    const question = model.state.request.questions[model.input.question];
    return question ? renderInput(model, model.input, question, width) : [];
  }
  const question = model.state.request.questions[model.state.currentTab];
  const draft = model.state.drafts[model.state.currentTab];
  return question && draft ? renderQuestionPane(model, question, draft, width) : renderReview(model, width);
}

export function renderQuestionnaireView(model: QuestionnaireRenderModel, width: number): string[] {
  const lines = [borderLine(width, model.theme), ...renderHeading(model, width), "", ...renderBody(model, width), ""];
  // One hint line, in the same place whether the user is choosing or writing.
  const help = helpBar(model);
  for (const hint of wrapKeyHints(help, Math.max(1, width - 1))) appendWrapped(lines, " ", model.theme.fg("dim", hint), width);
  lines.push(borderLine(width, model.theme));
  return lines;
}
