import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as Fn from "effect/Function";
import * as Str from "effect/String";
import { stripTerminalControls } from "pi-cosmic-core/security";
import { clipToWidth } from "pi-cosmic-ui/manager";
import { SUBJECT_MINIMUM } from "./compact-header";

// Columns kept clear between a row's content and its tag.
const TAG_GAP = 2;
const BARE_TAG_WIDTH = 1;
/** The columns a bare `▸` tag takes from a row's content, with its gap. */
export const BARE_TAG_RESERVE = TAG_GAP + BARE_TAG_WIDTH;
// A row narrower than this has no room for a tag beside any content.
const MIN_TAGGED_WIDTH = BARE_TAG_RESERVE + 1;

/** A drawn row's width without the blank columns that pad it to the row's width. */
const contentWidth = (row: string): number => visibleWidth(Str.trimEnd(stripTerminalControls(row)));

/**
 * A collapsed row's first row with its expansion tag flush right: a bare `▸`, at least two columns after the row's content. A row whose content leaves no room
 * for even a bare `▸` is cut by the tag's width with `…`. Undefined `label` leaves the row as drawn.
 */
export function placeHeadingTag(row: string, label: string | undefined, theme: Pick<Theme, "fg">, width: number): string {
  if (label === undefined || width < MIN_TAGGED_WIDTH) return row;
  const used = contentWidth(row);
  const content = used < visibleWidth(row) ? clipToWidth(row, used, "") : row;
  const tag = theme.fg("dim", "▸");
  const tagWidth = visibleWidth(tag);
  const shown = used + TAG_GAP + tagWidth <= width ? content : clipToWidth(row, width - TAG_GAP - tagWidth);
  return `${shown}${Fn.pipe(" ", Str.repeat(width - contentWidth(shown) - tagWidth))}${tag}`;
}

/** What a one-row heading layout shows, which a tag's reserve must not cost it. */
export interface TaggableHeading {
  readonly row: string;
  /** The counter or outcome fact the row shows beside its subject, if any. */
  readonly fact: string | undefined;
  /** Whether the row shows its tool's name, and action, whole. */
  readonly identityComplete: boolean;
}

/** A one-row heading laid out at a width, keeping its subject at least `subjectMinimum` columns (or whole, if shorter) beside a fact. */
export type TaggableLayout<Layout extends TaggableHeading> = (width: number, subjectMinimum: number) => Layout;

/**
 * A one-row heading laid out beside its expansion tag, so the tag never overlaps it. The layout gets the room a bare `▸` leaves; where that would drop the
 * first fact the row shows untagged, the reserve comes out of the subject's minimum instead. A row whose tool name the tag would cut draws no tag.
 */
export function layoutTaggedHeading<Layout extends TaggableHeading>(
  label: string | undefined,
  theme: Pick<Theme, "fg">,
  width: number,
  layout: TaggableLayout<Layout>,
): Layout {
  const untagged = () => layout(width, SUBJECT_MINIMUM);
  if (label === undefined || width < MIN_TAGGED_WIDTH) return untagged();
  const room = width - BARE_TAG_RESERVE;
  let bare = layout(room, SUBJECT_MINIMUM);
  if (!bare.identityComplete) return untagged();
  if (bare.fact === undefined && untagged().fact !== undefined) {
    const tight = layout(room, Math.max(1, SUBJECT_MINIMUM - BARE_TAG_RESERVE));
    if (tight.fact !== undefined) bare = tight;
  }
  return { ...bare, row: placeHeadingTag(bare.row, label, theme, width) };
}

/** Rows with the tag on the first; rows that draw nothing gain no row for it. */
export function tagFirstRow(rows: readonly string[], label: string | undefined, theme: Pick<Theme, "fg">, width: number): string[] {
  const [first, ...rest] = rows;
  return first === undefined || label === undefined ? [...rows] : [placeHeadingTag(first, label, theme, width), ...rest];
}
