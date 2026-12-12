import type { Theme } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Order from "effect/Order";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";
import { stripTerminalControls } from "pi-cosmic-core/security";
import {
  fuzzyFilter,
  Input,
  visibleWidth,
  type Component,
  type Focusable,
  type SelectItem,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { clipToWidth, INLINE_SEPARATOR } from "./chrome.ts";
import {
  FRAME_GUTTER,
  firstLines,
  framedBodyWithHints,
  framedFill,
  framedGutter,
  framedScreen,
  listDetailFrame,
} from "./list-detail-shell.ts";
import { listWindowStart } from "./list-detail.ts";
import { isListMotion, nextListMotionIndex } from "./list-navigation.ts";
import {
  FULL_SCREEN_NAVIGATION_SHORTCUTS,
  FullScreenKeymap,
  pageSteps,
  type FullScreenSelectionKeybindingId,
} from "./keymap.ts";
import {
  configuredKeyLabels,
  framedKeyHintBar,
  framedKeyHints,
  keyHint,
  keyHintRows,
  TEXT_INPUT_KEY_LABELS,
  type FramedKeyHints,
  type KeyHintPart,
} from "./key-labels.ts";
import { focusedField, LIST_CURSOR, selectionMarker } from "./style.ts";

/** Labels keep this column, so descriptions shown with `? More` line up. */
const PRIMARY_COLUMN = 32;
const MIN_DESCRIPTION_WIDTH = 10;
const CURSOR = `${LIST_CURSOR} `;
const NO_CURSOR = "  ";
// Bodies shorter than this drop the subtitle and spacing to keep list rows.
const COMPACT_BELOW = 8;
// A title and subtitle longer than this together read as a sentence, so they keep two lines.
const SHARED_HEADING_WIDTH = 60;

const singleLine = (text: string): string => Str.trim(Fn.pipe(text, Str.replace(/[\r\n]+/g, " ")));

export interface SearchableSelectPageChoice<A> {
  readonly value: string;
  readonly item: SelectItem;
  readonly searchText: string;
  readonly payload: A;
  readonly enabled?: boolean | undefined;
  readonly disabledReason?: string | undefined;
  readonly disabledHint?: string | undefined;
  readonly tone?: Parameters<Theme["fg"]>[0] | undefined;
  /**
   * The heading this choice is listed under, such as a model's provider. Choices of one group are
   * listed together under one heading, in the order their groups first appear; ungrouped choices,
   * such as an inherit row, come first with no heading. Headings can't be selected or counted.
   */
  readonly group?: string | undefined;
}

/** A group title or an index in the filtered choices. Only indices can be selected. */
type ListRow = string | number;

export interface SearchableSelectHostOptions {
  readonly getHeight: () => number;
  readonly requestRender: () => void;
  readonly matchesKeybinding?:
    | ((data: string, id: FullScreenSelectionKeybindingId) => boolean)
    | undefined;
  readonly keybindingLabel?:
    | ((id: FullScreenSelectionKeybindingId, fallback: string) => string)
    | undefined;
}

export interface SearchableSelectPageOptions<A> extends SearchableSelectHostOptions {
  readonly theme: Theme;
  readonly breadcrumb: string;
  readonly title: string;
  readonly subtitle: string;
  readonly choices: ReadonlyArray<SearchableSelectPageChoice<A>>;
  /** The row focused on opening. */
  readonly current?: string | undefined;
  /**
   * A value picker's current value. When set, every row carries a single-select marker and this
   * value reads `(•)`. Action and navigation lists leave it unset.
   */
  readonly markedValue?: string | undefined;
  readonly notice?: string | undefined;
  readonly emptyText?: string | undefined;
  readonly initialQuery?: string | undefined;
  readonly initialSearchMode?: boolean | undefined;
  readonly cancelBehavior?: "close" | "clear-search" | undefined;
  /** Extra default pairs for keys the host handles, such as a picker's `Tab` scope switch. */
  readonly hints?: ReadonlyArray<KeyHintPart> | undefined;
  readonly select: (value: A) => void;
  readonly cancel: () => void;
}

interface SearchableSelectSearchState {
  readonly query: string;
  readonly active: boolean;
}

/**
 * A searchable choice list. `render` draws it as a full-screen framed page. A host can instead
 * place it inside one pane of its own frame: `renderBody` draws the rows without a frame and
 * `keyHints` returns the bar for the host's border, while `handleInput` works the same.
 */
export class SearchableSelectPage<A> implements Component, Focusable {
  private readonly input = new Input();
  private readonly options: SearchableSelectPageOptions<A>;
  private readonly groups = new Map<string, number>();
  private query: string;
  private filtered: ReadonlyArray<SearchableSelectPageChoice<A>>;
  private rows: ListRow[] = [];
  private selectedIndex = 0;
  private listHeight: number;
  private feedback: string | undefined;
  private searchMode: boolean;
  private selectedIdentity: string | undefined;
  private alternateHelp = false;
  private hasFocus = false;
  private readonly keymap = new FullScreenKeymap();

  constructor(options: SearchableSelectPageOptions<A>) {
    this.options = options;
    for (const { group } of options.choices)
      if (group !== undefined && !this.groups.has(group)) this.groups.set(group, this.groups.size);
    this.query = options.initialQuery ?? "";
    this.filtered = options.choices;
    const height = options.getHeight();
    this.listHeight = Math.max(1, height < 10 ? height - 3 : height - 10);
    this.searchMode = options.initialSearchMode ?? Boolean(options.initialQuery);
    this.selectedIdentity = options.current ?? this.grouped(options.choices)[0]?.value;
    if (this.query) this.input.setValue(this.query);
    this.refilter();
    this.input.focused = false;
  }

  get focused(): boolean {
    return this.hasFocus;
  }

  get selectedValue(): string | undefined {
    return this.selectedIdentity;
  }

  get searchState(): SearchableSelectSearchState {
    return { query: this.query, active: this.searchMode };
  }

  set focused(value: boolean) {
    this.hasFocus = value;
    this.input.focused = value && this.searchMode;
  }

  // Stable sorting keeps fuzzy rank within each group; ungrouped choices always come first.
  private grouped(choices: readonly SearchableSelectPageChoice<A>[]) {
    return this.groups.size === 0
      ? choices
      : Arr.sortWith(
          choices,
          ({ group }) => (group === undefined ? -1 : (this.groups.get(group) ?? 0)),
          Order.Number,
        );
  }

  private refilter(): void {
    this.filtered = this.grouped(
      fuzzyFilter([...this.options.choices], this.query, (choice) => choice.searchText),
    );
    this.rows = [];
    for (const [index, { group }] of this.filtered.entries()) {
      if (group !== undefined && group !== this.filtered[index - 1]?.group) this.rows.push(group);
      this.rows.push(index);
    }
    const preferred = this.selectedIdentity
      ? Arr.findFirstIndex(this.filtered, (choice) => choice.value === this.selectedIdentity)
      : Option.none();
    this.selectedIndex = Option.getOrElse(preferred, () => 0);
  }

  private rowLabel(choice: SearchableSelectPageChoice<A>): string {
    const marked = this.options.markedValue;
    const marker =
      marked === undefined ? "" : `${selectionMarker("single", choice.value === marked)} `;
    const label = stripTerminalControls(choice.item.label || choice.item.value);
    const hint = choice.enabled === false && choice.disabledHint ? ` · ${choice.disabledHint}` : "";
    return `${marker}${label}${hint}`;
  }

  // `? More` adds each row's description in a second column when there is room for it.
  private rowColumns(choice: SearchableSelectPageChoice<A>, width: number) {
    const label = this.rowLabel(choice);
    const description =
      this.alternateHelp && choice.item.description
        ? singleLine(stripTerminalControls(choice.item.description))
        : "";
    const column = Math.min(PRIMARY_COLUMN, width - 4);
    if (description && column > 2 && width - column > MIN_DESCRIPTION_WIDTH) {
      const shown = clipToWidth(label, column - 2, "…");
      return {
        label: `${shown}${Fn.pipe(" ", Str.repeat(column - visibleWidth(shown)))}`,
        description: clipToWidth(description, width - column, "…"),
      };
    }
    return { label: clipToWidth(label, Math.max(1, width), "…"), description: "" };
  }

  // The row Enter would select is highlighted while the search input has the keys, too.
  private renderRow(choice: SearchableSelectPageChoice<A>, focused: boolean, width: number) {
    const theme = this.options.theme;
    const { label, description } = this.rowColumns(choice, Math.max(1, width - CURSOR.length));
    const disabled = choice.enabled === false;
    if (focused) {
      if (!disabled) return focusedField(theme, `${CURSOR}${label}${description}`);
      const dim = theme.bold(theme.fg("dim", `${CURSOR}${label}${description}`));
      return theme.bg?.("selectedBg", dim) ?? dim;
    }
    const styled = theme.fg(disabled ? "dim" : (choice.tone ?? "text"), label);
    return `${NO_CURSOR}${styled}${description ? theme.fg("muted", description) : ""}`;
  }

  /** Keep the section heading where its first visible row would be, unless that row is selected. */
  private windowRows(height: number) {
    const selected = Math.max(0, this.rows.indexOf(this.selectedIndex));
    const start = listWindowStart(this.rows.length, selected, height);
    const shown = this.rows.slice(start, start + height);
    const [first, second] = shown;
    if (
      start > 0 &&
      selected !== start &&
      Predicate.isNumber(first) &&
      Predicate.isNumber(second)
    ) {
      const group = this.filtered[first]?.group;
      if (group !== undefined && group === this.filtered[second]?.group) shown[0] = group;
    }
    return shown;
  }

  private renderList(width: number): string[] {
    const { theme, emptyText = "No matching options" } = this.options;
    const total = this.filtered.length;
    if (!total) return [theme.fg("warning", clipToWidth(`  ${emptyText}`, width))];
    const scrolls = this.rows.length > this.listHeight && this.listHeight > 1;
    const lines = Arr.map(this.windowRows(this.listHeight - Number(scrolls)), (row) => {
      if (Predicate.isString(row))
        return theme.fg("muted", theme.bold(clipToWidth(stripTerminalControls(row), width)));
      const choice = this.filtered[row];
      return choice ? this.renderRow(choice, row === this.selectedIndex, width) : "";
    });
    if (scrolls)
      lines.push(theme.fg("dim", clipToWidth(`  ${this.selectedIndex + 1} of ${total}`, width)));
    return lines;
  }

  private choose(): void {
    const choice = this.filtered[this.selectedIndex];
    if (!choice)
      this.feedback = `${this.options.emptyText ?? "No matching options"}; change the search or go back.`;
    else if (choice.enabled === false)
      this.feedback =
        choice.disabledReason ?? `${choice.item.label || choice.value} is unavailable.`;
    else {
      this.selectedIdentity = choice.value;
      this.options.select(choice.payload);
    }
  }

  handleInput(data: string): void {
    const resolution = this.keymap.resolve(data, {
      mode: this.searchMode ? "search" : "navigation",
      matchesKeybinding: this.options.matchesKeybinding,
    });
    const action = Predicate.isTagged(resolution, "Action") ? resolution.action : undefined;
    if (!action) {
      if (!this.searchMode) return;
      this.input.handleInput(data);
      const next = this.input.getValue();
      if (next !== this.query) {
        this.query = next;
        this.feedback = undefined;
        this.refilter();
      }
    } else if (isListMotion(action)) {
      if (this.filtered.length) {
        this.selectedIndex = nextListMotionIndex(
          action,
          this.selectedIndex,
          this.filtered.length,
          pageSteps(this.listHeight - 1),
          true,
        );
        this.selectedIdentity = this.filtered[this.selectedIndex]?.value ?? this.selectedIdentity;
      }
      this.feedback = undefined;
    } else if (action === "cancel" && this.searchMode && this.options.cancelBehavior !== "close") {
      this.setSearchMode(false);
      if (this.query) {
        this.query = "";
        this.input.setValue("");
        this.refilter();
      }
    } else if (action === "cancel" || action === "quit" || action === "back") this.options.cancel();
    else if (action === "confirm" || action === "forward") this.choose();
    else if (action === "help") this.alternateHelp = !this.alternateHelp;
    else if (action === "search") this.setSearchMode(true);
    this.options.requestRender();
  }

  private setSearchMode(active: boolean): void {
    if (this.searchMode === active) return;
    this.searchMode = active;
    this.keymap.resetChord();
    this.input.focused = this.hasFocus && active;
    this.feedback = undefined;
  }

  private keys() {
    return configuredKeyLabels(
      this.options.keybindingLabel,
      this.searchMode ? TEXT_INPUT_KEY_LABELS : FULL_SCREEN_NAVIGATION_SHORTCUTS,
    );
  }

  private searchCancel(): string {
    const verb = this.options.cancelBehavior === "close" ? "Cancel" : "Clear";
    return keyHint(this.keys().primary("tui.select.cancel", "Esc"), verb);
  }

  /**
   * The page's key hints for a border `inner` columns wide: the border text and the pairs that
   * overflow it. A host embedding the page puts these in its own border, wrapping the overflow
   * with `keyHintRows`. Default bars name only the primary configured keys; cancel aliases such as
   * `C-c` join the expanded exit pair.
   */
  keyHints(inner: number): FramedKeyHints {
    const { key, binding, primary, movement } = this.keys();
    const cancel = binding("tui.select.cancel", "Esc");
    const move = keyHint(movement ?? "↑↓", "Move");
    const select = keyHint(primary("tui.select.confirm", "Enter"), "Select");
    const extra = this.options.hints ?? [];
    if (this.searchMode)
      return framedKeyHints(
        ["Type to filter", move, select, ...extra],
        [this.searchCancel()],
        inner,
      );
    const pages = `${key("tui.select.pageUp", "PgUp")}/${key("tui.select.pageDown", "PgDn")}`;
    return framedKeyHintBar(
      {
        hints: [move, select, keyHint("/", "Filter"), ...extra],
        more: [
          keyHint("j/k", "Move"),
          keyHint(`${pages}/C-u/C-d`, "Page"),
          keyHint("gg/G", "Ends"),
          keyHint("l", "Select"),
        ],
        exit: "nested",
        exitKey: cancel.key,
        exitAliases: [...cancel.aliases, "h", "q"],
      },
      this.alternateHelp,
      inner,
    );
  }

  // A short title and subtitle share one line when both fit it whole.
  private headingLines(width: number): string[] {
    const theme = this.options.theme;
    const { title, subtitle } = this.options;
    const titleLine = theme.fg("accent", theme.bold(title));
    if (!subtitle) return [titleLine];
    if (
      visibleWidth(`${title}${INLINE_SEPARATOR}${subtitle}`) <=
      Math.min(width, SHARED_HEADING_WIDTH)
    )
      return [`${titleLine}${theme.fg("dim", `${INLINE_SEPARATOR}${subtitle}`)}`];
    return [titleLine, theme.fg("dim", clipToWidth(subtitle, width, "…"))];
  }

  /**
   * The page without a frame: heading, notice, query, and list for a pane `width` columns wide
   * (its text width, inside any gutters) and `height` rows tall. Short panes drop the subtitle and
   * spacing first. Put `keyHints` in the host's border.
   */
  renderBody(width: number, height: number): string[] {
    const safeWidth = Math.max(0, Math.floor(width));
    const safeHeight = Math.max(0, Math.floor(height));
    if (safeWidth === 0 || safeHeight === 0) return [];
    const { theme, title } = this.options;
    const notice = this.feedback ?? this.options.notice;
    const compact = safeHeight < COMPACT_BELOW;
    const notices = notice
      ? Arr.map(
          compact
            ? [clipToWidth(notice, safeWidth)]
            : firstLines(wrapTextWithAnsi(notice, safeWidth), 2, safeWidth),
          (line) => theme.fg("warning", line),
        )
      : [];
    const search = this.searchMode
      ? Arr.map(this.input.render(safeWidth), (line) => theme.fg("accent", line))
      : [];
    const header: string[] = [];
    if (compact) {
      if (safeHeight === 1) {
        const single = search[0] ?? notices[0];
        if (single) return [single];
      } else {
        if (search[0]) header.push(search[0]);
        if (notices[0] && header.length < safeHeight - 1) header.push(notices[0]);
        if (safeHeight > 3) header.push(theme.fg("accent", theme.bold(title)));
      }
    } else header.push(...this.headingLines(safeWidth), ...notices, ...search, "");
    this.listHeight = Math.max(1, safeHeight - header.length);
    return [...header, ...this.renderList(safeWidth).slice(0, this.listHeight)];
  }

  render(width: number): string[] {
    const safeWidth = Math.max(0, Math.floor(width));
    const height = Math.max(0, Math.floor(this.options.getHeight()));
    if (safeWidth === 0 || height === 0) return [];
    if (safeWidth < 4)
      return Array.from({ length: height }, () => Fn.pipe(" ", Str.repeat(safeWidth)));
    const inner = safeWidth - 2;
    const textWidth = Math.max(1, inner - 2 * FRAME_GUTTER);
    const title = clipToWidth(` ${this.options.breadcrumb} `, inner, "");
    const frame = listDetailFrame(this.options.theme, "list");
    const footer = this.keyHints(inner);
    const hints = keyHintRows(footer.overflow, inner, (row) => this.options.theme.fg("dim", row));
    return framedScreen(frame, {
      width: safeWidth,
      height,
      top: title,
      bottom: footer.border,
      body: (fullHeight) =>
        framedBodyWithHints(frame, { height: fullHeight, inner, hints }, (bodyHeight) =>
          framedFill(
            frame,
            // Text keeps a one-column gutter on each side of the frame.
            framedGutter(this.renderBody(textWidth, bodyHeight), inner),
            bodyHeight,
            inner,
            "list",
          ),
        ),
    });
  }

  invalidate(): void {
    this.input.invalidate();
  }
}
