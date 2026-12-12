import type { KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { Editor, type Focusable, isKeyRepeat, Key, matchesKey, type KeyId, type TUI } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { FullScreenKeymap, type FullScreenAction, type FullScreenSelectionKeybindingId } from "pi-cosmic-ui/manager/keymap";
import { cancelQuestionnaire, createQuestionnaireState, reduceQuestionnaire, submitQuestionnaire } from "../questionnaire/reducer.ts";
import type { AskUserOutcome, QuestionnaireAction, QuestionnaireState } from "../questionnaire/model.ts";
import { MAX_CHOICES, type AskUserQuestion, type AskUserRequest } from "../questionnaire/schema.ts";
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
  private readonly matchesKeybinding = (input: string, id: FullScreenSelectionKeybindingId) => this.options.keybindings.matches(input, id);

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
    if (this.currentQuestion()?.mode !== "text" || this.enteredTextQuestions.has(this.state.currentTab)) return;
    this.enteredTextQuestions.add(this.state.currentTab);
    this.openInput("text");
  }

  private currentQuestion(): AskUserQuestion | undefined {
    return this.state.request.questions[this.state.currentTab];
  }

  /** A lone question submits as soon as it is answered; otherwise move on to the next tab. */
  private advance(): void {
    if (isSingleQuestion(this.state)) return this.submit();
    this.dispatch({ type: "set-tab", tab: this.state.currentTab + 1 });
    this.refresh();
  }

  private initialInputValue(kind: DialogInputMode["kind"], question: number): string {
    const draft = this.state.drafts[question];
    if (kind === "note") return draft?.note ?? "";
    const answer = draft?.answer;
    const saved = answer && answer.kind !== "choices" ? answer.text : "";
    return kind === "text" ? (this.textBuffers.get(question) ?? saved) : saved;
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
    const { kind, question } = input;
    const { value: text } = checked;
    this.dispatch(kind === "note" ? { type: "set-note", question, note: text } : { type: kind === "text" ? "set-text" : "set-custom", question, text });
    this.input = undefined;
    if (kind === "text") this.textBuffers.delete(question);
    if (kind === "note") this.refresh();
    else this.advance();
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
        if (this.input === active) this.inputError = "The external editor failed; your draft is unchanged.";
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
    if (isKeyRepeat(data) && this.options.keybindings.matches(data, this.input ? "tui.input.submit" : "tui.select.confirm")) return;
    this.revision++;
    if (this.input) return this.handleEditorInput(this.input, data);
    const resolution = this.keymap.resolve(data, { mode: "navigation", matchesKeybinding: this.matchesKeybinding, reservedKeys: DIALOG_SHORTCUTS });
    if (Predicate.isTagged(resolution, "Shortcut")) return this.handleShortcut(resolution.key);
    if (Predicate.isTagged(resolution, "Action") && this.handleAction(resolution.action)) return;
    this.handleSelection(data);
  }

  private handleEditorInput(input: DialogInputMode, data: string): void {
    const resolution = this.keymap.resolve(data, { mode: "text-input", matchesKeybinding: this.matchesKeybinding });
    // Only plain page keys scroll a clipped dialog. Home/End and modified keys stay in Pi's editor.
    const pageUp = matchesKey(data, Key.pageUp);
    if (this.viewport.canScroll && (pageUp || matchesKey(data, Key.pageDown))) {
      this.handleAction(pageUp ? "full-page-up" : "full-page-down");
      return;
    }
    this.viewport.follow();
    if (Predicate.isTagged(resolution, "Action") && resolution.action === "cancel") return this.closeInput(input);
    if (this.options.keybindings.matches(data, "app.editor.external")) return this.openExternalEditor(input);
    input.editor.handleInput(data);
    this.refresh();
  }

  private handleShortcut(key: string): void {
    if (key === "b") this.options.collapse();
    else if (key === "n" && !this.onReview()) this.openInput("note");
  }

  private handleAction(action: FullScreenAction): boolean {
    if (action === "cancel") this.options.done(cancelQuestionnaire());
    else if (this.viewport.page(action)) this.refresh();
    else if (action === "up" || action === "down") this.moveCursor(action === "up" ? -1 : 1);
    else if (action === "help") {
      this.alternateHelp = !this.alternateHelp;
      this.refresh();
    } else {
      const delta = TAB_MOVES.get(action);
      if (!delta) return action === "quit";
      // A lone question has no review step to move to.
      if (!isSingleQuestion(this.state)) {
        this.dispatch({ type: "move-tab", delta });
        this.refresh();
      }
    }
    return true;
  }

  private moveCursor(delta: -1 | 1): void {
    const { currentTab, reviewCursor, drafts } = this.state;
    const question = this.currentQuestion();
    const draft = drafts[currentTab];
    if (this.onReview()) this.dispatch({ type: "set-review-cursor", cursor: reviewCursor === 0 ? 1 : 0 });
    else if (question && draft) {
      const limit = question.mode === "text" ? 0 : question.choices.length + Number(question.mode === "multiple");
      const cursor = Math.max(0, Math.min(limit, draft.cursor + delta));
      this.dispatch({ type: "set-cursor", question: currentTab, cursor });
    } else return;
    this.refresh();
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

  private handleSelection(data: string): void {
    const confirm = () => this.options.keybindings.matches(data, "tui.select.confirm");
    const { currentTab: index, reviewCursor, drafts } = this.state;
    if (this.onReview()) {
      if (!confirm()) return;
      return reviewCursor === 1 ? this.options.done(cancelQuestionnaire()) : this.submit();
    }
    const question = this.currentQuestion();
    const draft = drafts[index];
    if (!question || !draft) return;
    if (question.mode === "text") {
      if (confirm()) this.openInput("text");
      return;
    }
    const count = question.choices.length;
    const shortcut = Arr.findFirstIndex(CHOICE_SHORTCUTS.slice(0, count), (key) => matchesKey(data, key));
    const { cursor } = draft;
    if (Option.isSome(shortcut)) {
      if (isKeyRepeat(data)) return;
    } else if (!(matchesKey(data, Key.space) && question.mode === "multiple" && cursor < count) && !confirm()) return;
    const choice = Option.getOrElse(shortcut, () => cursor);
    if (choice === count) return this.openInput("custom");
    if (choice > count) {
      if (draft.answer) return this.advance();
      this.inputError = "Select at least one choice or write a custom answer.";
      return this.refresh();
    }
    if (choice !== cursor) this.dispatch({ type: "set-cursor", question: index, cursor: choice });
    const single = question.mode === "single";
    this.dispatch({ type: single ? "select-one" : "toggle-many", question: index, choice });
    return single ? this.advance() : this.refresh();
  }

  render(width: number): string[] {
    const height = this.options.getHeight?.() ?? Infinity;
    if (width < 1 || height < 1) return [];
    // The editor sizes itself from terminal rows, which can change without changing the height.
    const rows = this.options.tui.terminal.rows;
    const view = this.view;
    if (view?.revision === this.revision && view.width === width && view.height === height && view.rows === rows) return view.lines;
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
