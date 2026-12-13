import type { JsonObject } from "pi-cosmic-core";
import * as Arr from "effect/Array";
import * as Predicate from "effect/Predicate";
import { type DeclaredProfileRoute, type ProfileCandidate } from "../profiles/model.ts";
import { decodeDeclaredProfileRoute } from "./schema.ts";

/** Undo writes the opening declaration back exactly, including its key order. */
export const captureRestoreDeclaration = (
  declaration: JsonObject[string] | undefined,
): { readonly declaration: JsonObject[string] | undefined } | undefined => {
  if (declaration === undefined) return { declaration: undefined };
  return decodeDeclaredProfileRoute(declaration) ? { declaration: structuredClone(declaration) } : undefined;
};

export const candidateJson = (value: ProfileCandidate): JsonObject => ({
  model: value.model,
  effort: value.effort,
  context: value.context,
  writeIntent: value.writeIntent,
  ...(value.openaiFastMode && { openaiFastMode: value.openaiFastMode }),
});

export const routeJson = (route: DeclaredProfileRoute): JsonObject[string] => {
  if (route === "disabled") return route;
  return Arr.isArray<DeclaredProfileRoute>(route) ? Arr.map(route, (candidate) => candidateJson(candidate)) : candidateJson(route);
};

export const isRecord = (value: JsonObject[string] | undefined): value is JsonObject => Predicate.isObject(value);

// Compare editable JSON without sorting or hashing mutable drafts. Object order is not a change; route order is.
export const sameJson = (left: JsonObject[string] | undefined, right: JsonObject[string] | undefined): boolean => {
  if (left === right) return true;
  if (Array.isArray(left)) return Array.isArray(right) && left.length === right.length && left.every((value, index) => sameJson(value, right[index]));
  if (!isRecord(left) || !isRecord(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]));
};
