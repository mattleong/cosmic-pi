import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";

export const nonBlankIds = (ids: readonly string[]) =>
  Arr.filter(
    Arr.map(ids, (id) => Str.trim(id)),
    Str.isNonEmpty,
  );

type Fragment = string | false | null | undefined;

/** Keeps the present, non-empty fragments of optional display text before joining. */
export const isTextFragment = (fragment: Fragment): fragment is string => Predicate.isString(fragment) && Str.isNonEmpty(fragment);

/** Optional facts separated by middle dots, without empty segments. */
export const joinFacts = (...fragments: readonly Fragment[]): string => Arr.join(Arr.filter(fragments, isTextFragment), " · ");

/** Optional lines without blank rows. */
export const joinLines = (...lines: readonly Fragment[]) => Arr.join(Arr.filter(lines, isTextFragment), "\n");
