import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Match from "effect/Match";
import * as MutableRef from "effect/MutableRef";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { AgentDirectory } from "pi-cosmic-core/platform/agent-directory";
import {
  createSubscriptionRefresh,
  recoverRefreshFailure,
} from "pi-cosmic-core/coordination/subscription-refresh";
import { failureMessage } from "pi-cosmic-core/message-text";
import { frozenProjection } from "pi-cosmic-core/projection";
import { invokeHostCallback, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import { JsonHttpClient } from "pi-cosmic-core/platform/json-http";
import { sanitizeDiagnosticError } from "pi-cosmic-core/security";
import { sha256Text } from "pi-cosmic-core/security/sha256";
import { type RefreshRequest } from "pi-cosmic-core/coordination/refresh-coordinator";
import { getCodexCredentials } from "../auth/codex-auth.ts";
import type { ResolvedConfig } from "../config/schema.ts";
import { OpenAIConfigService } from "../config/store.ts";
import {
  formatUsageDetails,
  formatUsageSnapshot,
  requestCodexUsageWithCredentials,
  type UsageSnapshot,
} from "./format.ts";
import {
  HIDDEN_USAGE_STATUS_TEXT,
  hostModelKey,
  initialProjection,
  isOpenAISubscriptionModel,
  synchronizedProjection,
  usageRefreshChanged,
  type OpenAIProjection,
} from "./projection.ts";

const SPAN_PREFIX = "pi-better-openai.usage";
const LOG_LABEL = "Better OpenAI";

// Only a transient failure with the same credentials may keep an earlier reading.
// The digest stays private to the controller, never in a UI projection.
type UsageState = OpenAIProjection & { readonly tokenDigest?: string | undefined };

interface UsageFailure {
  readonly message: string;
  readonly accountId?: string;
  readonly transientTokenDigest?: string;
}

export type UsageFetchOutcome = Data.TaggedEnum<{
  Missing: Record<never, never>;
  Failure: UsageFailure;
  Success: {
    readonly snapshot: UsageSnapshot;
    readonly accountId: string;
    readonly tokenDigest: string;
  };
}>;

export const UsageFetchOutcome = Data.taggedEnum<UsageFetchOutcome>();

const hostHasUi = (ctx: ExtensionContext): boolean => invokeHostCallback(() => ctx.hasUI, true);

type RefreshValue = Data.TaggedEnum<{
  Skipped: Record<never, never>;
  Disabled: { readonly notify: boolean };
  Hidden: { readonly notify: boolean };
  Fetched: {
    readonly outcome: UsageFetchOutcome;
    readonly notify: boolean;
    readonly fetchedAt: number;
  };
}>;

const RefreshValue = Data.taggedEnum<RefreshValue>();

export interface UsageRefreshControllerOptions {
  readonly context: MutableRef.MutableRef<ExtensionContext>;
  readonly projection: MutableRef.MutableRef<OpenAIProjection>;
  readonly onChange: () => void;
  readonly canPublish?: (() => boolean) | undefined;
  readonly backgroundEnabled?: (() => boolean) | undefined;
  readonly initialConfig: ResolvedConfig;
  readonly fetchOutcome: (
    ctx: ExtensionContext,
  ) => Effect.Effect<UsageFetchOutcome, never, JsonHttpClient>;
}

export const makeUsageRefreshController = Effect.fn("UsageRefreshController.make")(function* (
  options: UsageRefreshControllerOptions,
) {
  const { context, projection, onChange } = options;
  // Refreshes run from polling and host callbacks, so capture HTTP and tracing at construction.
  const dependencies = (yield* Effect.context<JsonHttpClient>()).pipe(
    Context.pick(JsonHttpClient, Tracer.Tracer),
  );
  const path = yield* Path.Path;
  const provideDependencies = <A, E2>(
    effect: Effect.Effect<A, E2, JsonHttpClient>,
  ): Effect.Effect<A, E2> => Effect.provideContext(effect, dependencies);
  const agentDir = yield* AgentDirectory;
  const authPath = path.join(agentDir, "auth.json");
  const state = yield* frozenProjection<UsageState, OpenAIProjection>(
    { ...initialProjection(), config: options.initialConfig, authPath },
    ({ tokenDigest: _, ...view }) => view,
    (published) => {
      if (options.canPublish?.() !== false) MutableRef.set(projection, published);
    },
  );
  const updateState = (f: (current: UsageState) => UsageState) =>
    state
      .transition((current) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          const next = f(current);
          const statusLine =
            next.snapshot && next.config
              ? formatUsageSnapshot(next.snapshot, next.config.usage, now)
              : undefined;
          const updated = { ...next, statusLine };
          return [updated, updated] as const;
        }),
      )
      .pipe(Effect.orDie);
  const notifyHost = (operation: string, action: () => void) =>
    Effect.try(() => {
      if (options.canPublish?.() !== false) action();
    }).pipe(
      Effect.catch(() => Effect.logWarning(`${LOG_LABEL} UI recovery: ${operation}_failed.`)),
    );
  const notifyChanged = notifyHost("render", onChange);
  const notifyUser = (message: string, level: "info" | "warning") =>
    notifyHost("notify", () => notifyAtHostBoundary(MutableRef.get(context), message, level));
  const synchronize = (clearUsage: boolean, config?: ResolvedConfig) =>
    updateState((current) =>
      synchronizedProjection(
        config === undefined ? current : { ...current, config },
        MutableRef.get(context),
        clearUsage,
      ),
    ).pipe(Effect.asVoid);
  yield* synchronize(true);

  // A failed manual read always warns, even when the footer can keep a stale reading.
  const installState = Effect.fnUntraced(function* (
    next: (current: UsageState) => UsageState,
    notify: boolean,
  ) {
    const latest = yield* updateState(next);
    yield* notifyChanged;
    if (notify)
      yield* notifyUser(latest.statusText, latest.error === undefined ? "info" : "warning");
  });
  const installHidden = (statusText: string, notify: boolean) =>
    installState(
      (current) => ({
        ...initialProjection(),
        config: current.config,
        authPath: current.authPath,
        statusText,
      }),
      notify,
    );
  const installUnavailable = (
    { message, accountId, transientTokenDigest }: UsageFailure,
    fetchedAt: number,
    notify: boolean,
  ) =>
    installState((current) => {
      const modelKey = hostModelKey(MutableRef.get(context));
      const retain =
        transientTokenDigest !== undefined &&
        current.tokenDigest === transientTokenDigest &&
        current.accountId !== undefined &&
        current.accountId === accountId &&
        current.modelKey === modelKey &&
        options.backgroundEnabled?.() !== false;
      return {
        ...current,
        eligible: true,
        modelKey,
        snapshot: retain ? current.snapshot : undefined,
        updatedAt: retain ? current.updatedAt : undefined,
        tokenDigest: retain ? current.tokenDigest : undefined,
        error: message,
        statusText: `Usage unavailable: ${failureMessage(message, "unknown error")}`,
        lastFetchAt: fetchedAt,
        authFound: accountId !== undefined,
        accountId,
      };
    }, notify);

  const key = Effect.gen(function* () {
    const ctx = MutableRef.get(context);
    const current = yield* state.getState;
    const segments = [
      hostModelKey(ctx),
      String(options.backgroundEnabled?.() ?? true),
      String(isOpenAISubscriptionModel(ctx, current.config)),
    ];
    return Arr.join(segments, ":");
  });
  const refreshEngine = yield* createSubscriptionRefresh<
    string,
    RefreshValue,
    never,
    JsonHttpClient
  >({
    currentKey: key,
    interval: state.getState.pipe(
      Effect.map((current) => current.config?.usage.refreshIntervalMs ?? 60_000),
    ),
    fetch: Effect.fnUntraced(function* (request) {
      const notify = request.notify === true;
      const ctx = MutableRef.get(context);
      const current = yield* state.getState;
      const cfg = current.config;
      if (options.canPublish?.() === false || !cfg || !hostHasUi(ctx))
        return RefreshValue.Skipped();
      const now = yield* Clock.currentTimeMillis;
      if (!notify && options.backgroundEnabled?.() === false)
        return RefreshValue.Disabled({ notify });
      if (!isOpenAISubscriptionModel(ctx, cfg)) return RefreshValue.Hidden({ notify });
      if (
        !request.force &&
        !request.notify &&
        current.lastFetchAt !== undefined &&
        now - current.lastFetchAt < cfg.usage.refreshIntervalMs
      )
        return RefreshValue.Skipped();
      const outcome = yield* options.fetchOutcome(ctx);
      return RefreshValue.Fetched({ outcome, notify, fetchedAt: now });
    }),
    commit: (value) =>
      Match.valueTags(value, {
        Skipped: () => Effect.void,
        Disabled: ({ notify }) => installHidden("Usage is hidden in Cosmic UI", notify),
        Hidden: ({ notify }) => installHidden(HIDDEN_USAGE_STATUS_TEXT, notify),
        Fetched: ({ outcome, notify, fetchedAt }) =>
          Match.valueTags(outcome, {
            Missing: () =>
              Effect.logWarning(`${LOG_LABEL} usage recovery: credentials_missing.`).pipe(
                Effect.andThen(
                  installUnavailable(
                    { message: "Sign in with /login openai-codex" },
                    fetchedAt,
                    notify,
                  ),
                ),
              ),
            Failure: (failure) =>
              Effect.logWarning(`${LOG_LABEL} usage recovery: refresh_failed.`).pipe(
                Effect.andThen(installUnavailable(failure, fetchedAt, notify)),
              ),
            Success: ({ snapshot, accountId, tokenDigest }) =>
              installState(
                (current) => ({
                  ...current,
                  eligible: true,
                  modelKey: hostModelKey(MutableRef.get(context)),
                  snapshot: options.backgroundEnabled?.() === false ? undefined : snapshot,
                  tokenDigest,
                  statusText: formatUsageDetails(snapshot, fetchedAt),
                  error: undefined,
                  updatedAt: fetchedAt,
                  lastFetchAt: fetchedAt,
                  accountId,
                  authFound: true,
                }),
                notify,
              ),
          }),
      }),
    spanName: `${SPAN_PREFIX}.refresh`,
  });
  const refresh = (request: RefreshRequest = {}) =>
    provideDependencies(refreshEngine.request(request));
  // The controller is the projection's only writer, so hosts render after this transition.
  const contextChanged = (clearUsage = true) =>
    refreshEngine.invalidateWith(synchronize(clearUsage)).pipe(Effect.andThen(notifyChanged));
  const configure = (
    config: ResolvedConfig,
    configureOptions?: { readonly invalidate?: boolean },
  ) => {
    const invalidate = configureOptions?.invalidate !== false;
    const install = synchronize(invalidate, config);
    return invalidate ? refreshEngine.invalidateWith(install) : install;
  };
  const startPolling = () =>
    refresh({ force: true }).pipe(
      recoverRefreshFailure(`${SPAN_PREFIX}.initial-refresh`),
      Effect.andThen(provideDependencies(refreshEngine.startPolling({}))),
      Effect.forkScoped,
      Effect.asVoid,
    );
  return {
    refresh,
    startPolling,
    contextChanged,
    getState: Effect.sync(state.getSnapshot),
    configure,
  };
});

export class OpenAIBoundaryError extends Schema.TaggedError<
  OpenAIBoundaryError,
  { readonly brand: unique symbol }
>()("OpenAIBoundaryError", {
  operation: Schema.Literals(["runtime", "config"]),
  message: Schema.String,
}) {}
export const sessionNotStarted = (operation: OpenAIBoundaryError["operation"] = "runtime") =>
  OpenAIBoundaryError.make({ operation, message: "Better OpenAI session has not started." });
const timedDiagnosticResult = <
  A,
  E extends { readonly message: string; readonly operation: string },
  R,
>(
  effect: Effect.Effect<A, E, R>,
  timeoutMessage: string,
) =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail({ message: timeoutMessage, operation: "timeout" }),
    }),
    Effect.mapError(({ message, operation }) => ({
      message: sanitizeDiagnosticError(message),
      transient: operation === "request" || operation === "decode" || operation === "timeout",
    })),
    Effect.result,
  );

const codexUsageOutcome = Effect.fnUntraced(function* (ctx: ExtensionContext) {
  const authAttempt = yield* timedDiagnosticResult(
    getCodexCredentials(ctx),
    "Codex credential lookup timed out.",
  );
  if (Result.isFailure(authAttempt))
    return UsageFetchOutcome.Failure({ message: authAttempt.failure.message });
  const credentials = authAttempt.success;
  if (credentials === undefined) return UsageFetchOutcome.Missing();
  const { accountId } = credentials;
  const tokenDigest = sha256Text(Redacted.value(credentials.accessToken));
  const usage = yield* timedDiagnosticResult(
    requestCodexUsageWithCredentials(credentials),
    "Codex usage request timed out.",
  );
  if (Result.isFailure(usage))
    return UsageFetchOutcome.Failure({
      message: usage.failure.message,
      accountId,
      ...(usage.failure.transient && { transientTokenDigest: tokenDigest }),
    });
  return UsageFetchOutcome.Success({ snapshot: usage.success, accountId, tokenDigest });
});

interface OpenAIUsageServiceOptions {
  readonly context: MutableRef.MutableRef<ExtensionContext>;
  readonly projection: MutableRef.MutableRef<OpenAIProjection>;
  readonly onChange: () => void;
  readonly canPublish?: () => boolean;
  readonly startPolling?: boolean;
  readonly isUsageVisible?: () => boolean;
}

export class OpenAIUsageService extends Context.Service<OpenAIUsageService>()(
  "pi-better-openai/usage/controller/OpenAIUsageService",
  {
    make: Effect.fnUntraced(function* (options: OpenAIUsageServiceOptions) {
      const config = yield* OpenAIConfigService;
      const controller = yield* makeUsageRefreshController({
        context: options.context,
        initialConfig: yield* config.get,
        projection: options.projection,
        onChange: options.onChange,
        canPublish: options.canPublish,
        backgroundEnabled: options.isUsageVisible,
        fetchOutcome: codexUsageOutcome,
      });
      yield* config.observe({
        commit: ({ previous, config: next, reason }) =>
          controller.configure(next, {
            invalidate: reason === "load" || usageRefreshChanged(previous, next),
          }),
        settled: ({ previous, config: next, reason }) =>
          reason === "setting" && usageRefreshChanged(previous, next)
            ? controller.refresh({ force: true })
            : Effect.void,
      });
      if (options.startPolling !== false) yield* controller.startPolling();
      const lastVisible = yield* Ref.make(true);
      /**
       * Usage that just became visible or hidden refetches or clears at once, instead of waiting
       * for the next poll. Hosts call this after they observe Cosmic UI state; rendering doesn't.
       */
      const visibilityChanged = Effect.fn("OpenAIUsageService.visibilityChanged")(function* () {
        const visible = options.isUsageVisible?.() ?? true;
        if ((yield* Ref.getAndSet(lastVisible, visible)) === visible) return;
        yield* controller.contextChanged(true);
        yield* controller.refresh({ force: true });
      });
      return {
        refresh: controller.refresh,
        contextChanged: controller.contextChanged,
        visibilityChanged,
      };
    }, Effect.withSpan("pi-better-openai.usage.initialize")),
  },
) {
  static layer(options: OpenAIUsageServiceOptions) {
    return Layer.effect(this, this.make(options));
  }
}
