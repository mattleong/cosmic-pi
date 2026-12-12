import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import * as Str from "effect/String";

type Fragment = string | false | null | undefined;

/** Keeps the present, non-empty fragments of optional display text before joining. */
export const isTextFragment = (fragment: Fragment): fragment is string =>
  Predicate.isString(fragment) && Str.isNonEmpty(fragment);

/** Optional facts separated by middle dots, without empty segments. */
export const joinFacts = (...fragments: readonly Fragment[]): string =>
  Arr.join(Arr.filter(fragments, isTextFragment), " · ");

/** Optional lines without blank rows. */
export const joinLines = (...lines: readonly Fragment[]) =>
  Arr.join(Arr.filter(lines, isTextFragment), "\n");
