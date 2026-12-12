import type { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import { findOrUndefined } from "pi-cosmic-core/array";
import * as Str from "effect/String";
import { clipToWidth } from "../manager/chrome.ts";
import { managerTone } from "../manager/style.ts";
import { paintFacts } from "../tool/presentation.ts";

import type { GroupedActivityRow } from "./grouped-tree.ts";

type Tone = Parameters<Theme["fg"]>[0];

export interface ActivityStatusPart {
  readonly text: string;
  /** Higher numbers give way first when the status column is cramped. */
  readonly drop?: number;
  readonly clip?: number;
  /** Shown before `text` only when another part precedes it, such as `· ` before an elapsed time. */
  readonly lead?: string;
}
export const STATUS_DROP = { state: 1, progress: 2, elapsed: 3, waitWord: 4 } as const;

// A title keeps at least this many columns, ellipsis included, before an identity moves below it.
const TITLE_FLOOR = 12;

interface ActivityRowVisual {
  readonly entry: Extract<GroupedActivityRow, { type: "member" }>;
  readonly interactive: boolean;
  readonly kind: string;
  readonly glyph: string;
  readonly color: Tone;
  readonly status: readonly ActivityStatusPart[];
  readonly statusSeparator: string;
  readonly statusColor: Tone;
  readonly profile: string | undefined;
  /** An agent's model: `label` adds effort and qualifiers to `name` (`provider/model`). */
  readonly model: { readonly name: string; readonly label: string } | undefined;
  /** Live progress after the name, such as a task's latest output line; dropped when cramped. */
  readonly activity: string | undefined;
}

const MINIMUM_ACTIVITY_WIDTH = 8;

// Every tree uses three-column connectors. In the manager a branch's fold marker takes the
// connector's second stroke (`├▾ `, `└▸ `), so glyphs line up whether or not a row has children.
const GUIDE_WIDTH = 3;
const through = (continues: boolean) => (continues ? "│  " : "   ");
const treeGuide = (continuations: readonly boolean[], levels: number, fold: string | undefined): string => {
  const clipped = continuations.length > levels;
  const shown = levels > 0 ? continuations.slice(-levels) : [];
  const stroke = fold !== undefined && Str.isNonEmpty(fold) ? fold : "─";
  const last = (continues: boolean) => `${continues ? "├" : "└"}${stroke} `;
  const root = fold && shown.length === 0 ? `${fold} ` : "";
  return `${clipped ? "… " : ""}${root}${Arr.join(
    Arr.map(shown, (continues, index) => (index === shown.length - 1 ? last(continues) : through(continues))),
    "",
  )}`;
};
/** The guide beneath a row: its ancestors' rules continue, and so does its own branch. */
const continuationGuide = (continuations: readonly boolean[], levels: number): string => {
  const shown = levels > 0 ? continuations.slice(-levels) : [];
  return `${continuations.length > levels ? "  " : ""}${Arr.join(Arr.map(shown, through), "")}`;
};
const guideLevels = (continuations: readonly boolean[], budget: number): number => {
  const all = Math.min(12, continuations.length);
  if (all * GUIDE_WIDTH <= budget) return all;
  return Math.min(all, Math.max(0, Math.floor((budget - 2) / GUIDE_WIDTH)));
};

const fitStatus = (parts: readonly ActivityStatusPart[], separator: string, budget: number): string => {
  const kept = Arr.filter(parts, (part) => part.text.length > 0);
  const text = () =>
    Arr.join(
      Arr.map(kept, (part, index) => (index === 0 ? part.text : `${part.lead ?? ""}${part.text}`)),
      separator,
    );
  while (visibleWidth(text()) > budget) {
    // Later parts give way first on ties.
    const index = Arr.reduce(kept, -1, (best, part, i) => (part.drop && part.drop >= (kept[best]?.drop ?? 0) ? i : best));
    const part = kept[index];
    if (!part) break;
    const room = budget - (visibleWidth(text()) - visibleWidth(part.text));
    if (part.clip !== undefined && room >= part.clip) {
      kept[index] = { ...part, text: clipToWidth(part.text, room, "…") };
      break;
    }
    kept.splice(index, 1);
  }
  return text();
};

type Paint = (tone: Tone, text: string) => string;

const joinIdentity = (profile: string | undefined, model: string): string => (profile ? `${profile} → ${model}` : model);

/**
 * What follows the title quietly, widest first: the profile, or the row's kind when it has none, then for an agent the model it runs on. As room runs out the
 * model's qualifiers go first, then the profile; the `provider/model` itself stays. Variants that keep the profile come first.
 */
const rowSuffixes = (row: ActivityRowVisual): readonly string[] => {
  const { model, profile } = row;
  if (!model) return [profile ?? row.kind];
  const withProfile = Arr.dedupe([joinIdentity(profile, model.label), joinIdentity(profile, model.name)]);
  return profile ? [...withProfile, model.name] : withProfile;
};

const statusColumnWidth = (status: string, width: number, rightBudget: number): number | undefined => {
  if (status.length === 0 || rightBudget < Math.min(9, visibleWidth(status))) return undefined;
  if (width < 32) return undefined;
  return Math.min(visibleWidth(status), rightBudget);
};

const nameWidth = (title: string, omitted: string, suffix: string): number =>
  visibleWidth(title) + visibleWidth(omitted) + (suffix ? visibleWidth(suffix) + 3 : 0);

/**
 * Fits the title and its identity into `room`. Live activity gives way first, then the model's qualifiers, then the profile, then the title shortens to its
 * floor. Past that the manager moves the identity to a continuation line so `provider/model` is never cut; the widget, which keeps one line per row, cuts the
 * title further and the model only as a last resort.
 */
const fitName = (row: ActivityRowVisual, omitted: string, suffixes: readonly string[], room: number, activityRoom: (used: number) => number) => {
  const {
    interactive,
    entry: { title },
  } = row;
  const narrowest = suffixes.at(-1) ?? "";
  const fits = (suffix: string) => nameWidth(title, omitted, suffix) <= room;
  // Live activity outranks the model's qualifiers but not the profile.
  const withProfile = row.model && row.profile ? suffixes.slice(0, -1) : suffixes;
  if (row.activity) {
    for (const suffix of withProfile) {
      const used = nameWidth(title, omitted, suffix);
      if (used > room || activityRoom(used) < MINIMUM_ACTIVITY_WIDTH) continue;
      return { title: title, suffix, activity: clipToWidth(row.activity, activityRoom(used)) };
    }
  }
  const whole = findOrUndefined(suffixes, fits);
  if (whole !== undefined) return { title: title, suffix: whole };
  const titleRoom = room - nameWidth("", omitted, narrowest);
  const floor = Math.min(TITLE_FLOOR, visibleWidth(title));
  if (titleRoom >= floor || (!interactive && titleRoom >= 2)) return { title: clipToWidth(title, titleRoom), suffix: narrowest };
  // Only a manager row can move the identity to its own line.
  return interactive ? undefined : { title: title, suffix: narrowest };
};

const padTo = (text: string, width: number): string => `${text}${Fn.pipe(" ", Str.repeat(Math.max(0, width - visibleWidth(text))))}`;

/**
 * One Activity row: tree guide, glyph, title, identity, and a right-aligned status. In the manager a row that can't keep its whole `provider/model` beside a
 * readable title takes a second line for the identity.
 */
export function renderActivityRowLines(
  row: ActivityRowVisual,
  width: number,
  theme: Pick<Theme, "fg"> | undefined,
  focusedStyle?: (text: string) => string,
): readonly string[] {
  const { entry, interactive } = row;
  const {
    title: name,
    children,
    expanded,
    history,
    row: { awaited: waiting, omittedChildren },
  } = entry;
  const continuations = interactive ? entry.continuations : entry.continuations.slice(1);
  const awaited = waiting ? "◎ " : "";
  const fold = interactive && children ? (expanded ? "▾" : "▸") : undefined;
  const omitted = interactive && omittedChildren ? ` · ≥${omittedChildren} omitted` : "";
  const paint: Paint = (tone, text) => theme?.fg(tone, text) ?? text;
  const facts = (text: string) => (theme ? paintFacts(theme, text, "muted") : text);
  const quietName = (title: string, suffix = "") => {
    const quiet = suffix ? ` · ${suffix}` : "";
    if (focusedStyle) return focusedStyle(title + quiet) + paint("dim", omitted);
    const identity = interactive ? (history ? "muted" : managerTone.identity) : "text";
    return paint(identity, title) + paint("dim", omitted) + facts(quiet);
  };
  const markerWidth = visibleWidth(awaited);
  const suffixes = rowSuffixes(row);
  const narrowest = suffixes.at(-1) ?? "";
  const fullGuide = treeGuide(continuations, Math.min(12, continuations.length), fold);
  // Only the widget needs to keep the narrowest model on this line.
  const minimum = Math.min(TITLE_FLOOR, nameWidth(name, omitted, ""));
  const reserve = !interactive && narrowest ? visibleWidth(narrowest) + 3 : 0;
  const statusBudget = width - visibleWidth(fullGuide) - markerWidth - 4 - minimum - reserve;
  const status = fitStatus(row.status, row.statusSeparator, statusBudget);
  const rightWidth = statusColumnWidth(status, width, Math.max(0, statusBudget));
  const leftWidth = Math.max(0, width - (rightWidth === undefined ? 0 : rightWidth + 2));
  const levels = guideLevels(continuations, leftWidth - markerWidth - 2 - Math.min(TITLE_FLOOR, visibleWidth(name)));
  const guide = treeGuide(continuations, levels, fold);
  const prefixWidth = visibleWidth(guide) + markerWidth + 2;
  const prefix = `${paint("dim", guide)}${paint("accent", awaited)}${paint(row.color, row.glyph)} `;
  const room = Math.max(0, leftWidth - prefixWidth);
  // Keep one space before the status column so the activity never runs into it.
  const activityRoom = (used: number) => room - used - 3 - Number(rightWidth !== undefined);
  const fit = fitName(row, omitted, suffixes, room, activityRoom);
  const statusText = rightWidth === undefined ? "" : paint(row.statusColor, clipToWidth(status, rightWidth, "…"));
  const withStatus = (left: string) => (rightWidth === undefined ? left : `${padTo(left, width - rightWidth)}${statusText}`);
  if (fit) {
    const activity = fit.activity ? facts(` · ${fit.activity}`) : "";
    return [withStatus(clipToWidth(prefix + quietName(fit.title, fit.suffix) + activity, leftWidth))];
  }
  const short = clipToWidth(name, Math.max(1, room - visibleWidth(omitted)));
  const title = clipToWidth(prefix + quietName(short), leftWidth);
  // Beneath the row its own children's branch continues from the glyph column.
  const below = padTo(`${continuationGuide(continuations, levels)}${children && expanded ? "│" : ""}`, prefixWidth);
  const identityRoom = Math.max(1, width - prefixWidth);
  const identity = findOrUndefined(suffixes, (suffix) => visibleWidth(suffix) <= identityRoom) ?? clipToWidth(narrowest, identityRoom);
  const quiet = focusedStyle ? focusedStyle(identity) : facts(identity);
  return [withStatus(title), `${paint("dim", below)}${quiet}`];
}
