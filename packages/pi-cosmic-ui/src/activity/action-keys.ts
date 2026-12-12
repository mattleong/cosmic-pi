import * as Arr from "effect/Array";
import { joinKeyHints, keyHint, keyRangeLabel } from "../manager/key-labels.ts";
import type { ActivityAction } from "./model.ts";

/** Actions without a letter key are numbered, nine to a page. */
export const ACTIVITY_ACTION_PAGE_SIZE = 9;

const ACTIVITY_ACTION_KEYS: ReadonlyArray<readonly [string, ReadonlyArray<string>]> = [
  ["o", ["open"]],
  ["p", ["pane"]],
  ["x", ["stop"]],
  ["i", ["interrupt"]],
  ["u", ["resume"]],
  ["m", ["reply", "message"]],
  ["e", ["rename"]],
  ["c", ["clear"]],
];

const NUMBER_KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const;

export const activityShortcuts: ReadonlySet<string> = new Set([
  "a",
  "r",
  "w",
  "z",
  "f",
  "t",
  ...Arr.map(ACTIVITY_ACTION_KEYS, ([key]) => key),
  ...NUMBER_KEYS,
]);

type KeyedActivityAction = { readonly key: string; readonly action: ActivityAction };
export type ActivityActionKeys = ReturnType<typeof activityActionKeys>;

/**
 * Gives every action exactly one key: its letter when it has one, otherwise a digit on the
 * current page. The pane, the hint bar, and key handling all read this assignment.
 */
export const activityActionKeys = (all: readonly ActivityAction[], page = 0) => {
  const letters = new Map<ActivityAction, string>();
  for (const [key, ids] of ACTIVITY_ACTION_KEYS) {
    // Synonyms share a letter; the first offered one takes it and any other is numbered.
    const match = Arr.flatMap(ids, (id) => Arr.filter(all, (action) => action.id === id)).at(0);
    if (match) letters.set(match, key);
  }
  const unlettered = Arr.filter(all, (action) => !letters.has(action));
  const pages = Math.max(1, Math.ceil(unlettered.length / ACTIVITY_ACTION_PAGE_SIZE));
  const current = Math.min(Math.max(0, page), pages - 1);
  const start = current * ACTIVITY_ACTION_PAGE_SIZE;
  const keys = new Map(letters);
  for (const [index, action] of unlettered
    .slice(start, start + ACTIVITY_ACTION_PAGE_SIZE)
    .entries())
    keys.set(action, NUMBER_KEYS[index] ?? "");
  const shown = Arr.flatMap(all, (action) => {
    const key = keys.get(action);
    return key ? [{ key, action }] : [];
  });
  return { shown, page: current, pages };
};

/** An action that acts on its item's whole section, which Activity offers on the heading. */
export const isSectionAction = (action: ActivityAction): boolean => action.scope === "section";

const actionHint = ({ key, action }: KeyedActivityAction) => keyHint(key, action.label);

/**
 * Hints for the actions on screen. A row lists its own actions; its section's actions still run
 * from it but are named only in expanded help. A section heading passes `heading`, where its
 * section actions are its own.
 */
export function activityActionHints(keys: ActivityActionKeys, heading: boolean) {
  const primary: string[] = [];
  const section: string[] = [];
  const numbered: KeyedActivityAction[] = [];
  for (const entry of keys.shown) {
    if (!heading && isSectionAction(entry.action)) section.push(actionHint(entry));
    else if (/^[1-9]$/u.test(entry.key)) numbered.push(entry);
    else primary.push(actionHint(entry));
  }
  const first = numbered[0];
  const last = numbered.at(-1);
  if (first && last)
    primary.push(
      first === last ? actionHint(first) : keyHint(keyRangeLabel(first.key, last.key), "Actions"),
    );
  if (keys.pages > 1) primary.push(keyHint("a", "More actions"));
  return { primary: joinKeyHints(primary) || undefined, section };
}
