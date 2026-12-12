import { decodePrintableKey, isKeyRepeat, Key, matchesKey, type KeyId } from "@earendil-works/pi-tui";
import type { ListMotion } from "./list-navigation.ts";
import * as Arr from "effect/Array";
import * as Data from "effect/Data";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";

export type FullScreenMode = "navigation" | "search" | "text-input" | "confirmation" | "busy";

export type FullScreenSelectionKeybindingId =
  | "tui.select.up"
  | "tui.select.down"
  | "tui.select.pageUp"
  | "tui.select.pageDown"
  | "tui.select.confirm"
  | "tui.select.cancel";

export type FullScreenAction =
  | ListMotion
  | "cancel"
  | "confirm"
  | "back"
  | "forward"
  | "previous-pane"
  | "next-pane"
  | "search"
  | "quit"
  | "help"
  | "pending-first";

export type FullScreenResolution = Data.TaggedEnum<{ Action: { readonly action: FullScreenAction }; Shortcut: { readonly key: string } }>;
export const FullScreenResolution = Data.taggedEnum<FullScreenResolution>();

export interface FullScreenKeymapOptions {
  readonly mode: FullScreenMode;
  readonly matchesKeybinding?: ((data: string, id: FullScreenSelectionKeybindingId) => boolean) | undefined;
  readonly reservedKeys?: ReadonlySet<string> | undefined;
}

export const decodeFullScreenPrintable = (data: string): string | undefined => {
  const printable = data.length === 1 && Option.exists(Str.charCodeAt(data, 0), (code) => code >= 32) ? data : decodePrintableKey(data);
  return printable !== undefined && Option.contains(Str.charCodeAt(printable, 0), 127) ? undefined : printable;
};

const action = (value: FullScreenAction): FullScreenResolution => FullScreenResolution.Action({ action: value });

const SELECTION_MOTIONS: ReadonlyArray<readonly [KeyId, FullScreenAction, FullScreenSelectionKeybindingId?]> = [
  [Key.up, "up", "tui.select.up"],
  [Key.down, "down", "tui.select.down"],
  [Key.home, "first"],
  [Key.end, "last"],
  [Key.pageUp, "full-page-up", "tui.select.pageUp"],
  [Key.pageDown, "full-page-down", "tui.select.pageDown"],
];

const NAVIGATION_KEYS: ReadonlyArray<readonly [FullScreenAction, ReadonlyArray<string>, KeyId?]> = [
  ["last", ["G"]],
  ["down", ["j"]],
  ["up", ["k"]],
  ["previous-pane", [], Key.shift("tab")],
  ["next-pane", [], Key.tab],
  ["back", ["h"], Key.left],
  ["forward", ["l"], Key.right],
  ["half-page-up", [], Key.ctrl("u")],
  ["half-page-down", [], Key.ctrl("d")],
  ["search", ["/"]],
  ["quit", ["q", "Q"]],
  ["help", ["?"]],
];

export const FULL_SCREEN_NAVIGATION_SHORTCUTS: ReadonlySet<string> = new Set(["g", ...Arr.flatMap(NAVIGATION_KEYS, ([, keys]) => keys)]);

export class FullScreenKeymap {
  private pendingFirst = false;

  resetChord(): void {
    this.pendingFirst = false;
  }

  /** Selection-only surfaces don't register shortcuts. */
  action(data: string, mode: FullScreenMode = "navigation", matchesKeybinding?: FullScreenKeymapOptions["matchesKeybinding"]) {
    const resolution = this.resolve(data, { mode, matchesKeybinding });
    return Predicate.isTagged(resolution, "Action") ? resolution.action : undefined;
  }

  resolve(data: string, options: FullScreenKeymapOptions): FullScreenResolution | undefined {
    const pendingFirst = this.pendingFirst;
    this.resetChord();
    const { mode, matchesKeybinding, reservedKeys } = options;
    const printable = decodeFullScreenPrintable(data);
    if ((mode === "navigation" || mode === "confirmation") && printable !== undefined && reservedKeys?.has(printable))
      return isKeyRepeat(data) ? undefined : FullScreenResolution.Shortcut({ key: printable });
    if (mode === "confirmation" && isKeyRepeat(data)) return undefined;

    // Text entry and shared navigation keys take precedence over configured selection aliases.
    const typing = mode === "search" || mode === "text-input";
    const reserved = printable !== undefined && (typing || (mode === "navigation" && FULL_SCREEN_NAVIGATION_SHORTCUTS.has(printable)));
    const configured = (id: FullScreenSelectionKeybindingId) => !reserved && matchesKeybinding?.(data, id);
    if (matchesKey(data, Key.escape) || configured("tui.select.cancel")) return action("cancel");
    if (mode === "busy" || mode === "confirmation") {
      if (printable && Str.toLowerCase(printable) === "q") return action(mode === "busy" ? "quit" : "cancel");
      if (mode === "busy") return undefined;
    }
    if (matchesKey(data, Key.enter) || configured("tui.select.confirm")) return action("confirm");
    if (mode !== "navigation" && (mode !== "search" || printable !== undefined)) return undefined;
    for (const [key, motion, id] of SELECTION_MOTIONS) if (matchesKey(data, key) || (id && configured(id))) return action(motion);
    if (mode === "search") return undefined;
    if (printable === "g") return this.firstChord(data, pendingFirst);
    for (const [motion, printables, key] of NAVIGATION_KEYS)
      if ((printable !== undefined && printables.includes(printable)) || (key !== undefined && matchesKey(data, key))) return action(motion);
    return undefined;
  }

  private firstChord(data: string, pendingFirst: boolean): FullScreenResolution | undefined {
    if (isKeyRepeat(data)) {
      this.pendingFirst = pendingFirst;
      return undefined;
    }
    this.pendingFirst = !pendingFirst;
    return action(pendingFirst ? "first" : "pending-first");
  }
}

export interface PageSteps {
  readonly page: number;
  readonly half: number;
}

export const pageSteps = (pageSize: number): PageSteps => {
  const page = Math.max(1, pageSize);
  return { page, half: Math.max(1, Math.floor(page / 2)) };
};
