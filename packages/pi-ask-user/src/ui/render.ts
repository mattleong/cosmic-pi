import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Editor, visibleWidth } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Str from "effect/String";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { isQuestionnaireComplete } from "../questionnaire/reducer.ts";
import type { QuestionDraft, QuestionnaireState } from "../questionnaire/model.ts";
import {
  MAX_CUSTOM_ANSWER_LENGTH,
  MAX_NOTE_LENGTH,
  type AskUserQuestion,
} from "../questionnaire/schema.ts";
import type { PreviewPane } from "./preview-pane.ts";
import { RESUME_HINT } from "../boundary/host-ui.ts";
import {
  appendPacked,
  appendHintBar,
  appendWrapped,
  askerLabel,
  borderLine,
  joinColumns,
  titleLabel,
} from "./layout.ts";
import type { EditorKeyLabels } from "./key-hints.ts";
import { SELECTION_MARKER } from "./viewport.ts";
import { clipToWidth, managerNoticeColor, managerNoticeGlyph } from "pi-cosmic-ui/manager";
import { keyHint, keyHintBar, keyRangeLabel, moveKeyHint } from "pi-cosmic-ui/manager/key-labels";
import { LIST_CURSOR, selectionMarker } from "pi-cosmic-ui/manager/style";
import { formatCount } from "pi-cosmic-core/display";

export interface DialogInputMode {
  readonly kind: "custom" | "text" | "note";
  readonly question: number;
  readonly editor: Editor;
}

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
export const isSingleQuestion = (state: QuestionnaireState): boolean =>
  state.request.questions.length === 1;

// Answered tabs carry the suite's done mark; unanswered ones stay unmarked rather than borrowing
// the queued glyph, and Review has no mark until it is the current tab.
function renderTabs(model: QuestionnaireRenderModel, width: number): string[] {
  const parts = Arr.map(model.state.request.questions, (question, index) => {
    const answered = model.state.drafts[index]?.answer !== undefined;
    const label = titleLabel(question.title);
    if (index === model.state.currentTab)
      return model.theme.bg(
        "selectedBg",
        model.theme.fg("text", ` ${answered ? "✓ " : ""}${label} `),
      );
    return answered
      ? ` ${model.theme.fg("success", "✓")} ${model.theme.fg("muted", label)} `
      : model.theme.fg("muted", ` ${label} `);
  });
  const review = " Review ";
  parts.push(
    model.state.currentTab === model.state.request.questions.length
      ? model.theme.bg("selectedBg", model.theme.fg("text", review))
      : model.theme.fg(isQuestionnaireComplete(model.state) ? "accent" : "dim", review),
  );
  const lines: string[] = [];
  appendPacked(lines, parts, width, { separator: " ", prefix: " ", continuation: " " });
  return lines;
}

function renderHeading(model: QuestionnaireRenderModel, width: number): string[] {
  const { state, theme } = model;
  const { questions, askedBy } = state.request;
  const lines: string[] = [];
  const line = (text: string) => appendWrapped(lines, " ", text, width);
  if (askedBy !== undefined)
    line(`${theme.fg("text", askerLabel(askedBy))} ${theme.fg("dim", "asks")}`);
  if (isSingleQuestion(state)) {
    const [question] = questions;
    if (question) line(theme.fg("accent", theme.bold(titleLabel(question.title))));
  } else {
    lines.push(...renderTabs(model, width));
    const total = questions.length;
    const answered = Arr.filter(state.drafts, (draft) => draft.answer !== undefined).length;
    const position =
      state.currentTab === total ? "" : `Question ${state.currentTab + 1} of ${total} · `;
    line(theme.fg("dim", `${position}${answered} of ${total} answered`));
  }
  return lines;
}

function focusPrefix(model: QuestionnaireRenderModel, focused: boolean): string {
  return focused ? SELECTION_MARKER + model.theme.fg("accent", `${LIST_CURSOR} `) : "  ";
}

type AppendLine = (prefix: string, value: string, hang?: number) => void;

function renderQuestion(
  model: QuestionnaireRenderModel,
  question: AskUserQuestion,
  draft: QuestionDraft,
  width: number,
): string[] {
  const { theme } = model;
  const { cursor, answer } = draft;
  const lines: string[] = [];
  const append: AppendLine = (prefix, value, hang) =>
    appendWrapped(lines, prefix, value, width, hang);
  const option = (index: number, text: string, hang: number) => {
    const focused = cursor === index;
    append(focusPrefix(model, focused), theme.fg(focused ? "accent" : "text", text), hang);
  };
  append(" ", theme.fg("text", stripTerminalControls(question.prompt)));
  lines.push("");
  const choices = question.mode === "text" ? [] : question.choices;
  const mode = question.mode === "multiple" ? "multiple" : "single";
  Arr.forEach(choices, (choice, index) => {
    const selected = answer?.kind === "choices" && answer.values.includes(choice.value);
    const marker = `${selectionMarker(mode, selected)} ${index + 1}. `;
    option(index, marker + stripTerminalControls(choice.label), visibleWidth(marker));
    append("      ", theme.fg("muted", stripTerminalControls(choice.description)));
  });
  const written = answer && answer.kind !== "choices";
  const custom = written ? ` — ${clipToWidth(stripTerminalControls(answer.text), 48)}` : "";
  const label =
    question.mode === "text"
      ? written
        ? "Edit answer"
        : "Write an answer"
      : written
        ? "Edit custom answer"
        : "Write a custom answer";
  option(choices.length, `✎ ${label}${custom}`, 2);

  if (mode === "multiple") {
    const focused = cursor === choices.length + 1;
    const action = isSingleQuestion(model.state) ? "Submit" : "Continue";
    const count = answer?.kind === "choices" ? answer.values.length : 0;
    const value = answer?.kind === "custom" ? "custom answer" : `${count} selected`;
    const color = !answer ? "dim" : focused ? "accent" : "success";
    append(focusPrefix(model, focused), theme.fg(color, `${action} (${value})`));
  }
  // An action row, as the suite writes them: its one key in brackets, then what it does.
  const note = draft.note
    ? `Edit note — ${clipToWidth(stripTerminalControls(draft.note), 48)}`
    : "Add a note";
  append(
    "  ",
    `${model.theme.fg("dim", "[n]")} ${model.theme.fg(draft.note ? "muted" : "dim", note)}`,
    4,
  );
  return lines;
}

function renderReview(model: QuestionnaireRenderModel, width: number): string[] {
  const lines: string[] = [];
  const append: AppendLine = (prefix, value, hang) =>
    appendWrapped(lines, prefix, value, width, hang);
  Arr.forEach(model.state.request.questions, (question, index) => {
    const draft = model.state.drafts[index];
    const answer = draft?.answer;
    const value =
      answer?.kind === "choices" && question.mode !== "text"
        ? Arr.join(
            Arr.map(
              Arr.filter(question.choices, (choice) => answer.values.includes(choice.value)),
              (choice) => choice.label,
            ),
            ", ",
          )
        : answer?.kind === "custom" || answer?.kind === "text"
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
    if (draft?.note)
      append("   ", model.theme.fg("dim", `Note: ${stripTerminalControls(draft.note)}`));
  });
  lines.push("");
  const complete = isQuestionnaireComplete(model.state);
  const actions = [complete ? "Submit answers" : "Answer next question", "Cancel"];
  Arr.forEach(actions, (action, index) => {
    const focused = model.state.reviewCursor === index;
    append(focusPrefix(model, focused), model.theme.fg(focused ? "accent" : "text", action));
  });
  return lines;
}

function renderInput(
  model: QuestionnaireRenderModel,
  input: DialogInputMode,
  question: AskUserQuestion,
  width: number,
): string[] {
  const lines: string[] = [];
  const append = (prefix: string, value: string) => appendWrapped(lines, prefix, value, width);
  const note = input.kind === "note";
  append(
    " ",
    model.theme.fg(
      "text",
      note ? `Note for ${titleLabel(question.title)}` : stripTerminalControls(question.prompt),
    ),
  );
  lines.push(...input.editor.render(width));
  const maximum = note ? MAX_NOTE_LENGTH : MAX_CUSTOM_ANSWER_LENGTH;
  const characterCount = Str.trim(input.editor.getExpandedText()).length;
  append(
    " ",
    model.theme.fg(
      characterCount >= maximum * 0.9 ? "warning" : "dim",
      `${formatCount(characterCount)} / ${formatCount(maximum)} characters`,
    ),
  );
  if (model.externalEditorBusy) append(" ", model.theme.fg("warning", "External editor is open…"));
  if (model.inputError) append(" ", model.theme.fg("warning", model.inputError));
  return lines;
}

function inputHelp(model: QuestionnaireRenderModel, note: boolean): string {
  const { submit, newLine, externalEditor } = model.keys;
  const commit = !note && isSingleQuestion(model.state) ? "Submit" : "Save";
  return keyHintBar(
    {
      hints: [
        keyHint(submit, commit),
        newLine && keyHint(newLine, "Newline"),
        externalEditor && keyHint(externalEditor, "Editor"),
      ],
      exit: "nested",
    },
    false,
  );
}

function renderQuestionPane(
  model: QuestionnaireRenderModel,
  question: AskUserQuestion,
  draft: QuestionDraft,
  width: number,
): string[] {
  const choices = question.mode === "text" ? [] : question.choices;
  const choice = choices[draft.cursor];
  model.preview.setChoice(choice?.preview ? choice : undefined);
  const hasAnyPreview = Arr.some(
    choices,
    (candidate) => candidate.preview !== undefined && candidate.preview !== "",
  );
  const lines: string[] = [];
  if (hasAnyPreview && width >= 92) {
    const leftWidth = Math.max(36, Math.floor(width * 0.48));
    const rightWidth = Math.max(8, width - leftWidth - 2);
    lines.push(
      ...joinColumns(
        renderQuestion(model, question, draft, leftWidth),
        model.preview.render(rightWidth),
        leftWidth,
        rightWidth,
      ),
    );
  } else {
    lines.push(...renderQuestion(model, question, draft, width));
    if (hasAnyPreview) lines.push("", ...model.preview.render(width));
  }
  if (model.inputError)
    appendWrapped(lines, " ", model.theme.fg("warning", model.inputError), width);
  return lines;
}

interface HintSet {
  readonly hints: string[];
  readonly more: string[];
}

function questionHints(model: QuestionnaireRenderModel, question: AskUserQuestion): HintSet {
  const draft = model.state.drafts[model.state.currentTab];
  const single = isSingleQuestion(model.state);
  const choices = question.mode === "text" ? undefined : question.choices.length;
  const cursor = draft?.cursor ?? 0;
  const choice = choices !== undefined && cursor < choices;
  const choose = question.mode === "multiple" ? "Toggle" : single ? "Choose & Submit" : "Choose";
  const written = draft?.answer && draft.answer.kind !== "choices";
  const verb = choice
    ? choose
    : choices !== undefined && cursor > choices
      ? single
        ? "Submit"
        : "Continue"
      : written
        ? "Edit"
        : "Write";
  const toggles = choice && question.mode === "multiple";
  return {
    hints: [
      ...(choices === undefined ? [] : [moveKeyHint()]),
      keyHint(toggles ? "Space" : "Enter", verb),
    ],
    more: [
      ...(toggles ? [keyHint("Enter", "Toggle")] : []),
      ...(choices === undefined
        ? []
        : [keyHint(keyRangeLabel(1, choices), choose), keyHint("j/k", "Move")]),
      keyHint("n", "Note"),
    ],
  };
}

function reviewHints(model: QuestionnaireRenderModel): HintSet {
  const verb =
    model.state.reviewCursor === 1
      ? "Cancel"
      : isQuestionnaireComplete(model.state)
        ? "Submit"
        : "Answer";
  return { hints: [moveKeyHint(), keyHint("Enter", verb)], more: [keyHint("j/k", "Move")] };
}

/** Default hints stay first; `?` appends aliases and secondary keys rather than replacing them. */
function navigationHelp(model: QuestionnaireRenderModel): string {
  const question = model.state.request.questions[model.state.currentTab];
  const { hints, more } = question ? questionHints(model, question) : reviewHints(model);
  const tabs = !isSingleQuestion(model.state);
  return keyHintBar(
    {
      hints: [...hints, tabs && keyHint("←→", "Switch")],
      more: [
        ...more,
        tabs && keyHint("Tab/⇧Tab/h/l", "Switch"),
        keyHint("b", `Hide (${RESUME_HINT})`),
        keyHint("PgUp/PgDn", "Scroll"),
        keyHint("Home/End", "Jump"),
      ],
      exit: "decision",
    },
    model.alternateHelp,
  );
}

function renderBody(model: QuestionnaireRenderModel, width: number): string[] {
  if (model.input) {
    const question = model.state.request.questions[model.input.question];
    return question ? renderInput(model, model.input, question, width) : [];
  }
  const question = model.state.request.questions[model.state.currentTab];
  const draft = model.state.drafts[model.state.currentTab];
  return question && draft
    ? renderQuestionPane(model, question, draft, width)
    : renderReview(model, width);
}

export function renderQuestionnaireView(model: QuestionnaireRenderModel, width: number): string[] {
  const lines = [
    borderLine(width, model.theme),
    ...renderHeading(model, width),
    "",
    ...renderBody(model, width),
    "",
  ];
  // One hint line, in the same place whether the user is choosing or writing.
  const help = model.input ? inputHelp(model, model.input.kind === "note") : navigationHelp(model);
  appendHintBar(lines, help, width, (text) => model.theme.fg("dim", text));
  lines.push(borderLine(width, model.theme));
  return lines;
}
