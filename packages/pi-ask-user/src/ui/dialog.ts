import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
  Editor,
  type Focusable,
  isKeyRepeat,
  Key,
  matchesKey,
  type KeyId,
  type TUI,
} from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import {
  FullScreenKeymap,
  type FullScreenAction,
  type FullScreenSelectionKeybindingId,
} from "pi-cosmic-ui/manager/keymap";
import {
  cancelQuestionnaire,
  createQuestionnaireState,
  reduceQuestionnaire,
  submitQuestionnaire,
} from "../questionnaire/reducer.ts";
import type {
  AskUserOutcome,
  QuestionDraft,
  QuestionnaireAction,
  QuestionnaireState,
} from "../questionnaire/model.ts";
import {
  MAX_CHOICES,
  type AskUserChoiceQuestion,
  type AskUserQuestion,
  type AskUserRequest,
} from "../questionnaire/schema.ts";
import { validateQuestionnaireInput } from "../questionnaire/validation.ts";
import { PreviewPane } from "./preview-pane.ts";
import { DialogViewport } from "./viewport.ts";
import { type DialogInputMode, isSingleQuestion, renderQuestionnaireView } from "./render.ts";
import { editorKeyLabels } from "./key-hints.ts";
import { editorTheme } from "./layout.ts";

const DIGIT_SHORTCUTS: readonly KeyId[] = ["1", "2", "3", "4", "5", "6", "7", "8", "9"];
const CHOICE_SHORTCUTS = DIGIT_SHORTCUTS.slice(0, MAX_CHOICES);

const DIALOG_SHORTCUTS = new Set(["b", "n"]);
const TAB_MOVES = new Map<FullScreenAction, -1 | 1>([
  ["forward", 1],
  ["next-pane", 1],
  ["back", -1],
  ["previous-pane", -1],
]);

interface AskUserDialogOptions {
  readonly tui: TUI;
  readonly getHeight?: () => number;
  readonly theme: Theme;
  readonly keybindings: Pick<KeybindingsManager, "matches" | "getKeys">;
  readonly request: AskUserRequest;
  readonly done: (outcome: AskUserOutcome) => void;
  readonly editExternally: (value: string) => Promise<string | undefined>;
  readonly collapse: () => void;
}

interface RenderedView {
  readonly revision: number;
  readonly width: number;
  readonly height: number;
  readonly rows: number;
  readonly lines: string[];
}

export class AskUserDialog implements Focusable {
  private readonly options: Omit<AskUserDialogOptions, "request">;
  private state: QuestionnaireState;
  private input: DialogInputMode | undefined;
  private inputError: string | undefined;
  private readonly enteredTextQuestions = new Set<number>();
  private readonly textBuffers = new Map<number, string>();
  private alternateHelp = false;
  private externalEditorBusy = false;
  private readonly preview: PreviewPane;
  private readonly keymap = new FullScreenKeymap();
  private readonly viewport = new DialogViewport();
  private hasFocus = false;
  // Pi renders the visible dialog every frame. Input, refresh, focus, and invalidation bump the
  // revision so an unchanged dialog reuses its last view instead of rebuilding its layout.
  private revision = 0;
  private view: RenderedView | undefined;
  private readonly matchesKeybinding = (input: string, id: FullScreenSelectionKeybindingId) =>
    this.options.keybindings.matches(input, id);

  constructor({ request, ...options }: AskUserDialogOptions) {
    this.state = createQuestionnaireState(request);
    this.options = options;
    this.preview = new PreviewPane(options.theme);
    this.enterTextQuestion();
  }

  get focused(): boolean {
    return this.hasFocus;
  }

  set focused(value: boolean) {
    this.revision++;
    this.hasFocus = value;
    if (this.input) this.input.editor.focused = value;
  }

  private refresh(): void {
    this.revision++;
    this.options.tui.requestRender();
  }

  private dispatch(action: QuestionnaireAction): void {
    this.inputError = undefined;
    this.viewport.follow();
    this.state = reduceQuestionnaire(this.state, action);
    if (action.type === "set-tab" || action.type === "move-tab") this.enterTextQuestion();
  }

  private enterTextQuestion(): void {
    if (
      this.currentQuestion()?.mode !== "text" ||
      this.enteredTextQuestions.has(this.state.currentTab)
    )
      return;
    this.enteredTextQuestions.add(this.state.currentTab);
    this.openInput("text");
  }

  private currentQuestion(): AskUserQuestion | undefined {
    return this.state.request.questions[this.state.currentTab];
  }

  private setCursor(cursor: number): void {
    const question = this.currentQuestion();
    if (!question) return;
    const limit =
      question.mode === "text"
        ? 0
        : question.choices.length + (question.mode === "multiple" ? 1 : 0);
    this.dispatch({
      type: "set-cursor",
      question: this.state.currentTab,
      cursor: Math.max(0, Math.min(limit, cursor)),
    });
    this.refresh();
  }

  /** A lone question submits as soon as it is answered; otherwise move on to the next tab. */
  private advance(): void {
    if (isSingleQuestion(this.state)) {
      this.submit();
      return;
    }
    this.dispatch({
      type: "set-tab",
      tab: Math.min(this.state.request.questions.length, this.state.currentTab + 1),
    });
    this.refresh();
  }

  private initialInputValue(kind: DialogInputMode["kind"], question: number): string {
    const draft = this.state.drafts[question];
    if (kind === "note") return draft?.note ?? "";
    const buffered = kind === "text" ? this.textBuffers.get(question) : undefined;
    if (buffered !== undefined) return buffered;
    return draft?.answer?.kind === "custom" || draft?.answer?.kind === "text"
      ? draft.answer.text
      : "";
  }

  private openInput(kind: DialogInputMode["kind"]): void {
    const question = this.state.currentTab;
    // Pi makes setText undoable, so each opening needs its own editor and undo history.
    const { tui, theme } = this.options;
    const editor = new Editor(tui, editorTheme(theme), { paddingX: 1 });
    editor.setText(this.initialInputValue(kind, question));
    editor.focused = this.hasFocus;
    editor.onChange = () => {
      this.inputError = undefined;
    };
    editor.onSubmit = (value) => this.commitInput(value);
    this.viewport.follow();
    this.input = { kind, question, editor };
    this.inputError = undefined;
    this.refresh();
  }

  private closeInput(input: DialogInputMode): void {
    if (input.kind === "text") this.textBuffers.set(input.question, input.editor.getExpandedText());
    this.input = undefined;
    this.inputError = undefined;
    this.refresh();
  }

  private commitInput(value: string): void {
    const input = this.input;
    if (!input) return;
    const checked = validateQuestionnaireInput(value, input.kind);
    if (checked.error !== undefined) {
      input.editor.setText(value);
      this.inputError = checked.error;
      this.refresh();
      return;
    }
    this.dispatch(
      input.kind === "note"
        ? { type: "set-note", question: input.question, note: checked.value }
        : {
            type: input.kind === "text" ? "set-text" : "set-custom",
            question: input.question,
            text: checked.value,
          },
    );
    this.input = undefined;
    if (input.kind === "text") this.textBuffers.delete(input.question);
    if (input.kind !== "note") this.advance();
    else this.refresh();
  }

  private openExternalEditor(active: DialogInputMode): void {
    if (this.externalEditorBusy) return;
    this.externalEditorBusy = true;
    this.inputError = undefined;
    this.refresh();
    void this.options
      .editExternally(active.editor.getExpandedText())
      .then((value) => {
        if (this.input === active && value !== undefined) active.editor.setText(value);
        return undefined;
      })
      .catch(() => {
        if (this.input === active)
          this.inputError = "The external editor failed; your draft is unchanged.";
      })
      .finally(() => {
        this.externalEditorBusy = false;
        invokeHostCallback(() => this.refresh(), undefined);
      });
  }

  private onReview(): boolean {
    return this.state.currentTab === this.state.request.questions.length;
  }

  handleInput(data: string): void {
    // A held key can outlive the question or editor where it was first pressed.
    if (
      isKeyRepeat(data) &&
      this.options.keybindings.matches(data, this.input ? "tui.input.submit" : "tui.select.confirm")
    )
      return;
    this.revision++;
    if (this.input) {
      this.handleEditorInput(this.input, data);
      return;
    }
    const resolution = this.keymap.resolve(data, {
      mode: "navigation",
      matchesKeybinding: this.matchesKeybinding,
      reservedKeys: DIALOG_SHORTCUTS,
    });
    if (Predicate.isTagged(resolution, "Shortcut")) {
      this.handleShortcut(resolution.key);
      return;
    }
    if (Predicate.isTagged(resolution, "Action") && this.handleAction(resolution.action)) return;
    if (this.onReview()) this.handleReviewInput(data);
    else this.handleQuestionInput(data);
  }

  private handleEditorInput(input: DialogInputMode, data: string): void {
    const resolution = this.keymap.resolve(data, {
      mode: "text-input",
      matchesKeybinding: this.matchesKeybinding,
    });
    // Only plain page keys scroll a clipped dialog. Home/End and modified keys stay in Pi's editor.
    const pageUp = matchesKey(data, Key.pageUp);
    if (this.viewport.canScroll && (pageUp || matchesKey(data, Key.pageDown))) {
      this.handleAction(pageUp ? "full-page-up" : "full-page-down");
      return;
    }
    this.viewport.follow();
    if (Predicate.isTagged(resolution, "Action") && resolution.action === "cancel") {
      this.closeInput(input);
      return;
    }
    if (this.options.keybindings.matches(data, "app.editor.external")) {
      this.openExternalEditor(input);
      return;
    }
    input.editor.handleInput(data);
    this.refresh();
  }

  private handleShortcut(key: string): void {
    if (key === "b") this.options.collapse();
    else if (key === "n" && !this.onReview()) this.openInput("note");
  }

  private handleAction(action: FullScreenAction): boolean {
    if (this.viewport.page(action)) {
      this.refresh();
      return true;
    }
    if (action === "cancel") {
      this.options.done(cancelQuestionnaire());
      return true;
    }
    const delta = TAB_MOVES.get(action);
    if (delta) {
      // A lone question has no other tab and no review step to move to.
      if (isSingleQuestion(this.state)) return true;
      this.dispatch({ type: "move-tab", delta });
      this.refresh();
      return true;
    }
    if (action === "up" || action === "down") {
      this.moveCursor(action === "up" ? -1 : 1);
      return true;
    }
    if (action === "help") {
      this.alternateHelp = !this.alternateHelp;
      this.refresh();
      return true;
    }
    return action === "quit";
  }

  private moveCursor(delta: -1 | 1): void {
    if (this.onReview()) {
      this.dispatch({
        type: "set-review-cursor",
        cursor: this.state.reviewCursor === 0 ? 1 : 0,
      });
      this.refresh();
      return;
    }
    const draft = this.state.drafts[this.state.currentTab];
    if (draft) this.setCursor(draft.cursor + delta);
  }

  private handleReviewInput(data: string): void {
    if (!this.options.keybindings.matches(data, "tui.select.confirm")) return;
    if (this.state.reviewCursor === 1) {
      this.options.done(cancelQuestionnaire());
      return;
    }
    this.submit();
  }

  private submit(): void {
    const unanswered = Arr.findFirstIndex(this.state.drafts, (draft) => draft.answer === undefined);
    if (Option.isSome(unanswered)) {
      this.dispatch({ type: "set-tab", tab: unanswered.value });
      this.inputError = "Answer this question to finish.";
      this.refresh();
      return;
    }
    const outcome = submitQuestionnaire(this.state);
    if (outcome) this.options.done(outcome);
  }

  private handleQuestionInput(data: string): void {
    const question = this.currentQuestion();
    const draft = this.state.drafts[this.state.currentTab];
    if (!question || !draft) return;
    if (question.mode === "text") {
      if (this.options.keybindings.matches(data, "tui.select.confirm")) this.openInput("text");
      return;
    }
    const shortcut = Arr.findFirstIndex(CHOICE_SHORTCUTS.slice(0, question.choices.length), (key) =>
      matchesKey(data, key),
    );
    if (Option.isSome(shortcut)) {
      if (!isKeyRepeat(data)) this.activateChoice(question, shortcut.value);
      return;
    }
    if (
      matchesKey(data, Key.space) &&
      question.mode === "multiple" &&
      draft.cursor < question.choices.length
    ) {
      this.toggleMultiple(draft.cursor);
      return;
    }
    if (this.options.keybindings.matches(data, "tui.select.confirm"))
      this.confirmQuestion(question, draft);
  }

  private confirmQuestion(question: AskUserChoiceQuestion, draft: QuestionDraft): void {
    if (draft.cursor < question.choices.length) {
      this.activateChoice(question, draft.cursor);
      return;
    }
    if (draft.cursor === question.choices.length) {
      this.openInput("custom");
      return;
    }
    if (draft.answer) this.advance();
    else {
      this.inputError = "Select at least one choice or write a custom answer.";
      this.refresh();
    }
  }

  private activateChoice(question: AskUserQuestion, choice: number): void {
    this.dispatch({
      type: "set-cursor",
      question: this.state.currentTab,
      cursor: choice,
    });
    if (question.mode === "single") {
      this.dispatch({
        type: "select-one",
        question: this.state.currentTab,
        choice,
      });
      this.advance();
      return;
    }
    this.toggleMultiple(choice);
  }

  private toggleMultiple(choice: number): void {
    this.dispatch({
      type: "toggle-many",
      question: this.state.currentTab,
      choice,
    });
    this.refresh();
  }

  render(width: number): string[] {
    const height = this.options.getHeight?.() ?? Infinity;
    if (width < 1 || height < 1) return [];
    // The editor sizes itself from terminal rows, which can change without changing the height.
    const rows = this.options.tui.terminal.rows;
    const view = this.view;
    if (
      view?.revision === this.revision &&
      view.width === width &&
      view.height === height &&
      view.rows === rows
    )
      return view.lines;
    const lines = renderQuestionnaireView(
      {
        theme: this.options.theme,
        state: this.state,
        input: this.input,
        inputError: this.inputError,
        alternateHelp: this.alternateHelp,
        externalEditorBusy: this.externalEditorBusy,
        keys: editorKeyLabels(this.options.keybindings),
        preview: this.preview,
      },
      width,
    );
    const visible = this.viewport.render(
      lines,
      width,
      height,
      this.input ? "text-input" : "navigation",
      this.inputError ? this.options.theme.fg("warning", this.inputError) : undefined,
    );
    this.view = { revision: this.revision, width, height, rows, lines: visible };
    return visible;
  }

  invalidate(): void {
    this.revision++;
    this.input?.editor.invalidate();
    this.preview.invalidate();
  }
}
