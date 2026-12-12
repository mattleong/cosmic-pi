import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fn from "effect/Function";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Str from "effect/String";
import { clampPercent, formatClockTime, formatDuration } from "pi-cosmic-core/display";
import { JsonHttpClient } from "pi-cosmic-core/platform/json-http";
import type { CodexCredentials } from "../auth/codex-auth.ts";

export type UsageSnapshot = {
  capturedAt: number;
  fiveHourLeftPercent: number | null;
  sevenDayLeftPercent: number | null;
  fiveHourResetInSeconds: number | null;
  sevenDayResetInSeconds: number | null;
};
export const USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";

const MAX_RESET_SECONDS = 366 * 86_400;
const UsageWindowSchema = Schema.Struct({
  used_percent: Schema.optional(Schema.NullOr(Schema.Finite)),
  reset_after_seconds: Schema.optional(Schema.NullOr(Schema.Finite)),
  reset_at: Schema.optional(Schema.NullOr(Schema.Finite)),
});
const RateLimitBucketSchema = Schema.Struct({
  allowed: Schema.optional(Schema.Boolean),
  limit_reached: Schema.optional(Schema.Boolean),
  primary_window: Schema.optional(Schema.NullOr(UsageWindowSchema)),
  secondary_window: Schema.optional(Schema.NullOr(UsageWindowSchema)),
});
const CodexUsageSchema = Schema.Struct({
  rate_limit: Schema.optional(Schema.NullOr(RateLimitBucketSchema)),
});
type CodexUsageResponse = typeof CodexUsageSchema.Type;
type UsageWindow = typeof UsageWindowSchema.Type;

export class CodexUsageError extends Schema.TaggedError<
  CodexUsageError,
  { readonly brand: unique symbol }
>()("CodexUsageError", {
  operation: Schema.Literals(["decode", "request", "rejected"]),
  message: Schema.String,
}) {}

const boundedResetSeconds = (value: number | null | undefined): number | null =>
  Predicate.isNumber(value) && value >= 0 && value <= MAX_RESET_SECONDS ? value : null;

function resetSeconds(window: UsageWindow | null | undefined, now: number): number | null {
  const resetAfter = boundedResetSeconds(window?.reset_after_seconds);
  if (resetAfter !== null) return resetAfter;

  const resetAtValue = window?.reset_at;
  if (
    !Predicate.isNumber(resetAtValue) ||
    !Number.isFinite(resetAtValue) ||
    resetAtValue < 0 ||
    !Number.isFinite(now)
  )
    return null;

  const resetAt = resetAtValue > 100_000_000_000 ? resetAtValue / 1000 : resetAtValue;
  return boundedResetSeconds(Math.max(0, resetAt - now / 1000));
}

function parseUsageSnapshot(data: CodexUsageResponse, now: number): UsageSnapshot {
  const primary = data.rate_limit?.primary_window ?? null;
  const secondary = data.rate_limit?.secondary_window ?? null;
  const fiveHour = secondary ? primary : null;
  const sevenDay = secondary ?? primary;
  return {
    capturedAt: now,
    fiveHourLeftPercent: usedToLeftPercent(fiveHour?.used_percent),
    sevenDayLeftPercent: usedToLeftPercent(sevenDay?.used_percent),
    fiveHourResetInSeconds: resetSeconds(fiveHour, now),
    sevenDayResetInSeconds: resetSeconds(sevenDay, now),
  };
}

/** A reset countdown in the suite's duration form: `42s`, `2h 3m`, `6d 1h`. */
function formatResetCountdown(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  return total < 60 ? `${total}s` : formatDuration(total * 1000);
}

function resetMoment(resetInSeconds: number | null, capturedAt: number, now: number) {
  if (resetInSeconds === null) return undefined;
  const seconds = resetInSeconds - (now - capturedAt) / 1000;
  if (!Number.isFinite(seconds) || !Number.isFinite(now)) return undefined;
  const reset = DateTime.make(now + seconds * 1000);
  return Option.isSome(reset)
    ? { countdown: formatResetCountdown(seconds), at: formatClockTime(reset.value, now) }
    : undefined;
}

function usedToLeftPercent(value: number | null | undefined): number | null {
  return Predicate.isNumber(value) && Number.isFinite(value) ? clampPercent(100 - value) : null;
}

/** A diagnostic timestamp in the local short form, always with its date: `Nov 3, 10:59 PM`. */
export function formatTimestampOrNever(value: number | undefined): string {
  if (value === undefined) return "never";
  return Option.match(DateTime.make(value), {
    onNone: () => "unknown",
    onSome: (at) => formatClockTime(at),
  });
}

function formatPercent(value: number | null): string {
  return Predicate.isNumber(value) && Number.isFinite(value)
    ? `${Math.round(clampPercent(value))}%`
    : "--";
}

const windows = [
  { key: "fiveHour", label: "5h", name: "5-hour" },
  { key: "sevenDay", label: "7d", name: "7-day" },
] as const;
const windowNameWidth = Math.max(...Arr.map(windows, ({ name }) => name.length));

const usageWindows = (snapshot: UsageSnapshot, now: number) =>
  Arr.map(windows, ({ key, name, label }) => {
    const left = snapshot[`${key}LeftPercent`];
    const seconds = snapshot[`${key}ResetInSeconds`];
    return {
      label,
      name,
      percent: formatPercent(left),
      hasReading: left !== null,
      reported: left !== null || seconds !== null,
      reset: () => resetMoment(seconds, snapshot.capturedAt, now),
    };
  });

/**
 * The footer text Cosmic UI parses: `Usage: 5h: 50% | 7d: 90% | 7d ↺ 6d 1h - Nov 9, 10:59 PM`.
 * ` | ` separates protocol segments only; people see Cosmic UI's rendering or
 * {@link formatUsageStatus}.
 */
export function formatUsageSnapshot(
  snapshot: UsageSnapshot,
  options: { readonly showResetTimes: boolean },
  now: number,
): string {
  const visible = Arr.filter(usageWindows(snapshot, now), (window) => window.reported);
  const segments = Arr.map(visible, ({ label, percent }) => `${label}: ${percent}`);
  if (options.showResetTimes) {
    for (const { label, reset } of visible) {
      const moment = reset();
      // Cosmic UI parses this segment; neither part may contain "-" or "|".
      if (moment) segments.push(`${label} ↺ ${moment.countdown} - ${moment.at}`);
    }
  }
  return `Usage: ${Arr.join(segments, " | ") || "--"}`;
}

/**
 * The one-line status Pi shows when Cosmic UI's footer is inactive:
 * `OpenAI 5h 50% left · 7d 90% left · 7d resets Nov 9, 10:59 PM`.
 */
export function formatUsageStatus(
  snapshot: UsageSnapshot,
  options: { readonly showResetTimes: boolean },
  now: number,
  providerLabel: string,
): string | undefined {
  const visible = Arr.filter(usageWindows(snapshot, now), (window) => window.hasReading);
  if (visible.length === 0) return undefined;
  const segments = Arr.map(visible, ({ label, percent }) => `${label} ${percent} left`);
  if (options.showResetTimes) {
    for (const { label, reset } of visible) {
      const moment = reset();
      if (moment) segments.push(`${label} resets ${moment.at}`);
    }
  }
  return `${providerLabel} ${Arr.join(segments, " · ")}`;
}

/**
 * What `/openai usage` shows: when usage was read, then each window and its local reset time, the
 * same absolute form the footer uses. Lines stay short so a narrow pane doesn't wrap them.
 */
export function formatUsageDetails(snapshot: UsageSnapshot, now: number): string {
  const details = Arr.map(usageWindows(snapshot, now), ({ name, percent, hasReading, reset }) => {
    const heading = `  ${Fn.pipe(name, Str.padEnd(windowNameWidth))}  `;
    if (!hasReading) return `${heading}not reported`;
    const moment = reset();
    return `${heading}${percent} left${moment ? ` · resets ${moment.at}` : ""}`;
  });
  return Arr.join(
    [
      `OpenAI subscription usage · updated ${formatClockTime(DateTime.makeUnsafe(now), now)}`,
      ...details,
    ],
    "\n",
  );
}

export const requestCodexUsageWithCredentials = Effect.fn("CodexUsage.requestWithCredentials")(
  function* (credentials: CodexCredentials) {
    const http = yield* JsonHttpClient;
    const response = yield* http
      .request({
        url: USAGE_URL,
        headers: {
          accept: "*/*",
          authorization: `Bearer ${Redacted.value(credentials.accessToken)}`,
          "chatgpt-account-id": credentials.accountId,
        },
        responseSchema: CodexUsageSchema,
      })
      .pipe(
        Effect.mapError((error) => {
          const malformed = error.operation === "decode";
          return CodexUsageError.make({
            operation: malformed ? "decode" : "request",
            message: malformed
              ? "OpenAI returned an unreadable usage response"
              : "Usage request failed",
          });
        }),
      );
    if (Predicate.isTagged(response, "Rejected"))
      return yield* CodexUsageError.make({
        operation:
          response.status === 408 || response.status === 429 || response.status >= 500
            ? "request"
            : "rejected",
        message: `Usage request failed with status ${response.status}`,
      });
    const now = yield* Clock.currentTimeMillis;
    return parseUsageSnapshot(response.body, now);
  },
);
