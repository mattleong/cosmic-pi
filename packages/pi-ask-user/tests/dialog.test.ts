import { initTheme } from "@earendil-works/pi-coding-agent";
import { deferredPromise } from "pi-cosmic-core/testing";
import { submitted } from "./support/questionnaire.ts";
import {
  DOWN,
  ENTER,
  ESCAPE,
  EXTERNAL_EDITOR,
  RIGHT,
  makeDialog as makeSupportDialog,
  typeText,
} from "./support/dialog.ts";
import { CURSOR_MARKER } from "@earendil-works/pi-tui";
import { it as effectIt } from "@effect/vitest";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Str from "effect/String";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { AskUserRequest } from "../src/questionnaire/schema.ts";
import type { AskUserDialog } from "../src/ui/dialog.ts";

beforeAll(() => initTheme("dark", false));

const request = (mode: "single" | "multiple" = "single") =>
  ({
    questions: [
      {
        key: "approach",
        title: "Approach",
        prompt: "Which implementation approach should we use for this change?",
        mode,
        choices: [
          { value: "first", label: "First", description: "First option.", preview: "First" },
          { value: "second", label: "Second", description: "Use the second authored option." },
        ],
      },
    ],
  }) satisfies AskUserRequest;

const severalQuestions: AskUserRequest = {
  questions: [
    ...request().questions,
    { key: "details", title: "Details", prompt: "Describe it.", mode: "text" },
  ],
};

const makeDialog = (
  selectedRequest: AskUserRequest = request(),
  editExternally?: (value: string) => Promise<string | undefined>,
) => makeSupportDialog(selectedRequest, editExternally);

const rendered = (dialog: AskUserDialog, width: number): string =>
  Arr.join(dialog.render(width), "\n");

const PAGE_UP = "\x1b[5~";
const PAGE_DOWN = "\x1b[6~";
const HOME = "\x1b[H";
const END = "\x1b[F";
const UNDO = "\x1f"; // Ctrl+-

const openCustomInput = (dialog: AskUserDialog): void => {
  dialog.handleInput(DOWN);
  dialog.handleInput(DOWN);
  dialog.handleInput(ENTER);
};

const textRequest: AskUserRequest = {
  questions: [
    { key: "details", title: "Details", prompt: "Describe the requirement.", mode: "text" },
  ],
};

describe("AskUserDialog", () => {
  it("picks each of six choices by its digit shortcut", () => {
    const choices = Array.from({ length: 6 }, (_, index) => ({
      value: `v${index + 1}`,
      label: `Choice ${index + 1}`,
      description: "A concrete option.",
    }));
    const { dialog, done } = makeDialog({
      questions: [{ key: "pick", title: "Pick", prompt: "Pick one.", mode: "single", choices }],
    });
    dialog.handleInput("6");
    expect(done).toHaveBeenCalledWith(
      submitted({ key: "pick", kind: "choices", values: ["v6"], labels: ["Choice 6"] }),
    );
  });

  it("names the agent whose questions it shows, whether one question or several", () => {
    for (const asked of [request(), severalQuestions]) {
      expect(rendered(makeDialog(asked).dialog, 80)).not.toContain("Pane tour");
      expect(rendered(makeDialog({ ...asked, askedBy: "Pane tour" }).dialog, 80)).toContain(
        "Pane tour",
      );
    }
  });

  it("opens text input directly, preserves literal shortcuts and drafts across escape, notes and hide", () => {
    const { dialog, done, collapse } = makeDialog(textRequest);
    dialog.focused = true;
    typeText(dialog, "bq1234");
    dialog.handleInput("\x1b[200~\nnext line\x1b[201~");
    expect(collapse).not.toHaveBeenCalled();
    dialog.handleInput(ESCAPE);
    dialog.handleInput("b");
    expect(collapse).toHaveBeenCalledOnce();
    dialog.handleInput("n");
    typeText(dialog, "context");
    dialog.handleInput(ENTER);
    expect(done).not.toHaveBeenCalled();
    dialog.handleInput(ENTER);
    typeText(dialog, " revised");
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted({
        key: "details",
        kind: "text",
        text: "bq1234\nnext line revised",
        note: "context",
      }),
    );
  });

  it("keeps a buffered answer on its own question and out of the next question's undo", () => {
    const { dialog, done } = makeDialog({
      questions: [
        ...textRequest.questions,
        { key: "reason", title: "Reason", prompt: "Why?", mode: "text" },
      ],
    });
    typeText(dialog, "first");
    dialog.handleInput(ESCAPE);
    dialog.handleInput(RIGHT);
    dialog.handleInput(UNDO);
    typeText(dialog, "second");
    dialog.handleInput(ENTER);

    dialog.handleInput(ENTER); // Review returns to the unanswered question.
    dialog.handleInput(ENTER);
    dialog.handleInput(ENTER);
    dialog.handleInput(RIGHT);
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted(
        { key: "details", kind: "text", text: "first" },
        { key: "reason", kind: "text", text: "second" },
      ),
    );
  });

  it("keeps discarded custom answers and notes out of each other's undo", () => {
    const { dialog, done } = makeDialog();
    openCustomInput(dialog);
    typeText(dialog, "discarded answer");
    dialog.handleInput(ESCAPE);
    dialog.handleInput("n");
    dialog.handleInput(UNDO);
    typeText(dialog, "context");
    dialog.handleInput(ENTER);

    dialog.handleInput("n");
    typeText(dialog, " discarded edit");
    dialog.handleInput(ESCAPE);
    dialog.handleInput(ENTER);
    dialog.handleInput(UNDO);
    typeText(dialog, "answer");
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted({ key: "approach", kind: "custom", text: "answer", note: "context" }),
    );
  });

  it("submits a lone question as soon as it is answered and ignores tab moves", () => {
    const { dialog, done } = makeDialog();
    dialog.handleInput(RIGHT);
    dialog.handleInput(DOWN);
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledOnce();
    expect(done).toHaveBeenCalledWith(
      submitted({ key: "approach", kind: "choices", values: ["second"], labels: ["Second"] }),
    );
  });

  it("submits a lone multiple-choice question from its submit row", () => {
    const { dialog, done } = makeDialog(request("multiple"));
    dialog.handleInput("1");
    dialog.handleInput("2");
    expect(done).not.toHaveBeenCalled();
    dialog.handleInput(DOWN);
    dialog.handleInput(DOWN);
    dialog.handleInput(DOWN);
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted({
        key: "approach",
        kind: "choices",
        values: ["first", "second"],
        labels: ["First", "Second"],
      }),
    );
  });

  it("requires a fresh confirm for a choice, a text answer and the final review", () => {
    const repeat = "\x1b[13;1:2u";
    const { dialog, done } = makeDialog(severalQuestions);
    dialog.handleInput(repeat);
    dialog.handleInput("2");
    typeText(dialog, "Keep");
    dialog.handleInput(repeat);
    typeText(dialog, " it small");
    dialog.handleInput(ENTER);
    dialog.handleInput(repeat);
    expect(done).not.toHaveBeenCalled();
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted(
        { key: "approach", kind: "choices", values: ["second"], labels: ["Second"] },
        { key: "details", kind: "text", text: "Keep it small" },
      ),
    );
  });

  it("clears a rejected answer's warning as soon as the draft is edited", () => {
    const { dialog } = makeDialog(textRequest);
    const clean = makeDialog(textRequest).dialog;
    dialog.handleInput(ENTER);
    expect(dialog.render(80)).not.toEqual(clean.render(80));
    for (const view of [dialog, clean]) typeText(view, "Revised");
    expect(dialog.render(80)).toEqual(clean.render(80));
  });

  it("clears an unanswered warning on a choice shortcut or leaving the question", () => {
    const questions = [
      ...request("multiple").questions,
      { ...request().questions[0]!, key: "other", title: "Other" },
    ];
    for (const correction of ["1", RIGHT]) {
      const { dialog } = makeDialog({ questions });
      const clean = makeDialog({ questions }).dialog;
      dialog.handleInput("\x1b[Z"); // Back from the first question to review.
      dialog.handleInput(ENTER);
      expect(dialog.render(80)).not.toEqual(clean.render(80));
      for (const view of [dialog, clean]) view.handleInput(correction);
      expect(dialog.render(80)).toEqual(clean.render(80));
    }
  });

  it("keeps the review step for several questions", () => {
    const { dialog, done } = makeDialog(severalQuestions);
    dialog.focused = true;
    dialog.handleInput("2");
    typeText(dialog, "Keep it small");
    dialog.handleInput(ENTER);
    expect(done).not.toHaveBeenCalled();
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith({
      outcome: "submitted",
      answers: [
        { key: "approach", kind: "choices", values: ["second"], labels: ["Second"] },
        { key: "details", kind: "text", text: "Keep it small" },
      ],
    });
  });

  effectIt.effect(
    "suppresses concurrent external editors and ignores a result for a replaced input",
    () =>
      Effect.gen(function* () {
        const external = deferredPromise<string | undefined>();
        const editExternally = vi.fn(() => external.promise);
        const { dialog, done } = makeDialog(request(), editExternally);
        openCustomInput(dialog);

        dialog.handleInput(EXTERNAL_EDITOR);
        dialog.handleInput(EXTERNAL_EDITOR);
        expect(editExternally).toHaveBeenCalledOnce();

        dialog.handleInput(ESCAPE);
        openCustomInput(dialog);
        typeText(dialog, "fresh");
        external.resolve("stale");

        yield* Effect.promise(() => external.promise);
        dialog.handleInput(ENTER);

        expect(done).toHaveBeenCalledWith(
          submitted({ key: "approach", kind: "custom", text: "fresh" }),
        );
      }),
  );

  effectIt.effect("shows external edits immediately and lets undo restore the current draft", () =>
    Effect.gen(function* () {
      const external = deferredPromise<string | undefined>();
      const { dialog, done } = makeDialog(request(), () => external.promise);
      openCustomInput(dialog);
      typeText(dialog, "original");
      const idle = dialog.render(100);

      dialog.handleInput(EXTERNAL_EDITOR);
      expect(dialog.render(100)).not.toEqual(idle);

      external.resolve("written in the editor");
      yield* Effect.promise(() =>
        vi.waitFor(() => expect(rendered(dialog, 100)).toContain("written in the editor")),
      );
      dialog.handleInput(UNDO);
      dialog.handleInput(ENTER);
      expect(done).toHaveBeenCalledWith(
        submitted({ key: "approach", kind: "custom", text: "original" }),
      );
    }),
  );

  it("shows the focused choice's own preview at every width", () => {
    const { dialog } = makeDialog({
      questions: [
        {
          key: "layout",
          title: "Layout",
          prompt: "Pick a layout.",
          mode: "single",
          choices: [
            { value: "grid", label: "Grid", description: "Tiles.", preview: "Grid preview body" },
            { value: "list", label: "List", description: "Rows.", preview: "List preview body" },
          ],
        },
      ],
    });
    expect(rendered(dialog, 120)).toContain("Grid preview body");
    dialog.handleInput(DOWN);
    for (const width of [120, 80, 120]) {
      expect(rendered(dialog, width)).toContain("List preview body");
      expect(rendered(dialog, width)).not.toContain("Grid preview body");
    }
  });

  it("pages through a long prompt without leaving the draft and follows the next edit", () => {
    const prompt = [
      "Compatibility: support both API versions.",
      "The existing client cannot be upgraded yet.",
      "The new client needs optional pagination.",
      "How should we roll out the change?",
    ];
    const { dialog, done } = makeSupportDialog(
      { questions: [{ ...textRequest.questions[0]!, prompt: Arr.join(prompt, "\n") }] },
      undefined,
      5,
    );
    dialog.focused = true;
    dialog.handleInput("\x1b[200~Plan\nKeep\x1b[201~");
    const view = () => rendered(dialog, 57);
    expect(view()).toContain(CURSOR_MARKER);
    expect(view()).not.toContain("Compatibility");
    dialog.handleInput(PAGE_UP);
    expect(view()).toContain("Compatibility");
    dialog.invalidate();
    expect(view()).not.toContain(CURSOR_MARKER);
    expect(dialog.focused).toBe(true);
    dialog.handleInput(PAGE_DOWN);
    expect(view()).toContain(CURSOR_MARKER);

    dialog.handleInput(PAGE_UP);
    expect(view()).toContain("Compatibility");
    typeText(dialog, " both");
    expect(view()).toContain(CURSOR_MARKER);
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted({ key: "details", kind: "text", text: "Plan\nKeep both" }),
    );
  });

  it("keeps Home and End in the editor and reveals its cursor even with one body row", () => {
    const { dialog, done } = makeSupportDialog(textRequest, undefined, 2);
    dialog.focused = true;
    typeText(dialog, "middle");
    const view = () => rendered(dialog, 57);
    expect(view()).toContain(CURSOR_MARKER);
    dialog.handleInput(PAGE_UP);
    expect(view()).not.toContain(CURSOR_MARKER);
    dialog.handleInput(HOME);
    expect(view()).toContain(CURSOR_MARKER);
    typeText(dialog, "start ");
    dialog.handleInput(PAGE_DOWN);
    expect(view()).not.toContain(CURSOR_MARKER);
    dialog.handleInput(END);
    expect(view()).toContain(CURSOR_MARKER);
    typeText(dialog, " end");
    dialog.handleInput(ENTER);
    expect(done).toHaveBeenCalledWith(
      submitted({ key: "details", kind: "text", text: "start middle end" }),
    );
  });

  it("places the input cursor only while the dialog has focus", () => {
    const { dialog } = makeDialog(textRequest);
    const hasCursor = () => Arr.some(dialog.render(100), Str.includes(CURSOR_MARKER));
    expect(hasCursor()).toBe(false);
    dialog.focused = true;
    expect(hasCursor()).toBe(true);
    dialog.focused = false;
    expect(hasCursor()).toBe(false);
  });
});
