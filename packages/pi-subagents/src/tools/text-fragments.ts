import * as Arr from "effect/Array";
import * as Rec from "effect/Record";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";

export const nonBlankIds = (ids: readonly string[]) =>
  Arr.filter(
    Arr.map(ids, (id) => Str.trim(id)),
    Str.isNonEmpty,
  );

/** Preserve each state's first appearance for counts and grouped listings. */
export const stateGroups = <A extends { readonly state: string }>(entries: readonly A[]) => Rec.values(Arr.groupBy(entries, (entry): string => entry.state));

/** Group state labels in first-seen order for a combined heading counter. */
export const stateCounter = <A>(entries: readonly A[], label: (entry: A) => string): string =>
  Arr.join(
    Arr.map(Rec.toEntries(Arr.groupBy(entries, label)), ([state, group]) => `${group.length} ${state}`),
    " · ",
  );

type Fragment = string | false | null | undefined;

/** Keeps the present, non-empty fragments of optional display text before joining. */
export const isTextFragment = (fragment: Fragment): fragment is string => Predicate.isString(fragment) && Str.isNonEmpty(fragment);

/** Optional facts separated by middle dots, without empty segments. */
export const joinFacts = (...fragments: readonly Fragment[]): string => Arr.join(Arr.filter(fragments, isTextFragment), " · ");

/** Optional lines without blank rows. */
export const joinLines = (...lines: readonly Fragment[]) => Arr.join(Arr.filter(lines, isTextFragment), "\n");
