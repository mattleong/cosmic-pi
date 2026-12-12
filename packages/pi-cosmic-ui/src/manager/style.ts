import type { Theme } from "@earendil-works/pi-coding-agent";
import type { EditorTheme } from "@earendil-works/pi-tui";

export const managerTone = { session: "success", saved: "border", identity: "customMessageLabel", value: "borderAccent" } as const;

/** The questionnaire and session editors share selection colors but use different borders. */
export const editorTheme = (theme: Pick<Theme, "fg">, border: "accent" | "borderMuted"): EditorTheme => ({
  borderColor: (text) => theme.fg(border, text),
  selectList: {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("dim", text),
    noMatch: (text) => theme.fg("warning", text),
  },
});

export const focusedField = (theme: Pick<Theme, "fg" | "bold"> & Partial<Pick<Theme, "bg">>, text: string): string => {
  const styled = theme.bold(theme.fg("accent", text));
  return theme.bg?.("selectedBg", styled) ?? styled;
};

/** Focused-row cursor for every list, picker, and tree. */
export const LIST_CURSOR = "›";

/** `[x]`/`[ ]` for multi-select and `(•)`/`( )` for single-select rows. */
export const selectionMarker = (mode: "multiple" | "single", selected: boolean): string =>
  mode === "multiple" ? (selected ? "[x]" : "[ ]") : selected ? "(•)" : "( )";
