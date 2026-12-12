import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { decodeUnknownOrUndefined } from "pi-cosmic-core/schema/decode";
import { invokeHostCallback, notifyAtHostBoundary } from "pi-cosmic-core/host-session";
import type { ActivityPresentation } from "../activity/component.ts";
import { isFinished, type ActivityRow } from "../activity/model.ts";
import { ACTIVITY_DISCOVER, ACTIVITY_EVENT, ACTIVITY_HOST, ActivityEnvelopeSchema, type ActivityEnvelope } from "../activity/protocol.ts";
import { ActivityError, type ActivityActionRequest, type ActivityServiceContract, type ActivityServiceOptions } from "../activity/service.ts";
import { renderActivityWidget } from "../activity/widget.ts";
import { activityWidgetHeight, widgetFailuresExpire } from "../activity/widget-projection.ts";
import { fullScreenKeybindingOptions } from "../manager/key-labels.ts";
import { openOwnedSurface } from "./host-surface.ts";
import type { ActivitySection } from "../activity/view-protocol.ts";
import { installActivityView, type ActivityHostRun } from "./host-activity-view.ts";
import { inputDockVisible } from "./host-input-dock.ts";
import { plainActivityDetail } from "../activity/detail.ts";

const COMPACT_WIDGET_ROWS = 3;

const isDiscovery = Schema.is(Schema.Struct({ version: Schema.Literal(1), sessionId: Schema.String }));
const safe = (run: () => void): void => invokeHostCallback(run, undefined);
const neutral = () => ({ render: () => [], invalidate() {} });
class Binding {
  readonly service: ActivityServiceContract;
  rows: readonly ActivityRow[] = [];
  now = 0;
  starting = 0;
  presentation: ActivityPresentation | undefined;
  readonly nonce = {};
  readonly cleanups: Array<() => void> = [];
  active = false;
  installed = false;
  ctx?: ExtensionContext;
  sessionId?: string;
  render: () => void = () => undefined;
  update: () => void = () => undefined;
  close: () => void = () => undefined;
  manager: object | undefined;
  constructor(service: ActivityServiceContract) {
    this.service = service;
  }
}
const decodeEnvelope = decodeUnknownOrUndefined(ActivityEnvelopeSchema);

export interface ActivityHost {
  readonly serviceOptions: () => Required<ActivityServiceOptions>;
  readonly activate: (ctx: ExtensionContext, service: ActivityServiceContract) => void;
  readonly deactivate: () => void;
  readonly open: (ctx: ExtensionContext, section?: ActivitySection) => Effect.Effect<boolean, ActivityError>;
}

export function createActivityHost(
  pi: ExtensionAPI,
  submit: (effect: Effect.Effect<void, ActivityError>, signal?: AbortSignal) => void,
  run?: ActivityHostRun,
  loadComponent = () => import("../activity/component.ts"),
): ActivityHost {
  const bindings = new Map<ActivityServiceContract, Binding>();
  let current: Binding | undefined;
  const announce = (binding: Binding) =>
    safe(() =>
      pi.events.emit(ACTIVITY_HOST, { version: 1, sessionId: binding.sessionId, hostToken: binding.nonce, available: binding.active && binding.installed }),
    );
  const release = (binding: Binding) => {
    binding.active = false;
    if (current === binding) announce(binding);
    for (const cleanup of binding.cleanups.splice(0)) safe(cleanup);
    safe(binding.close);
    binding.manager = undefined;
    if (current === binding) {
      current = undefined;
      safe(() => binding.ctx?.ui.setWidget("cosmic-activity", undefined));
    }
    binding.installed = false;
    binding.render = () => undefined;
    binding.update = () => undefined;
  };
  const host: ActivityHost = {
    serviceOptions() {
      let binding: Binding | undefined;
      return {
        publish: (rows, starting) => {
          if (!binding) return;
          binding.rows = rows;
          binding.starting = starting;
          if (binding.active) safe(binding.render);
        },
        changed: () => {
          if (binding?.active && current === binding) safe(binding.update);
        },
        tick: (now) => {
          if (!binding) return;
          const previous = binding.now;
          binding.now = now;
          // Finished rows show fixed times, so only live work, the open manager's ages, or an
          // expiring failure line change.
          if (
            binding.active &&
            (binding.starting > 0 ||
              binding.manager !== undefined ||
              Arr.some(binding.rows, (row) => !isFinished(row)) ||
              widgetFailuresExpire(binding.rows, previous, now))
          )
            safe(binding.render);
        },
        connect: (service) => {
          const bound = new Binding(service);
          binding = bound;
          bindings.set(service, bound);
          return () => {
            release(bound);
            bindings.delete(service);
            if (binding === bound) binding = undefined;
          };
        },
      };
    },
    activate(ctx, service) {
      const binding = bindings.get(service);
      if (!binding || ctx.mode !== "tui") return;
      if (current) release(current);
      current = binding;
      binding.ctx = ctx;
      const sessionId = ctx.sessionManager.getSessionId();
      binding.sessionId = sessionId;
      binding.active = true;
      const isCurrent = () => binding.active && current === binding;
      const ready = () => isCurrent() && binding.installed;
      const listen = (install: () => () => void) => safe(() => binding.cleanups.push(install()));
      listen(() =>
        pi.events.on(ACTIVITY_EVENT, (data) =>
          safe(() => {
            if (!ready()) return;
            const envelope = decodeEnvelope(data);
            if (!envelope || envelope.sessionId !== binding.sessionId || envelope.hostToken !== binding.nonce) return;
            if (envelope.operation === "register" && (!envelope.invoke || !envelope.acknowledge)) return;
            const { acknowledge } = envelope;
            const event: ActivityEnvelope = acknowledge
              ? {
                  ...envelope,
                  acknowledge: (available) =>
                    safe(() => {
                      if (isCurrent()) acknowledge(available && binding.installed);
                    }),
                }
              : envelope;
            submit(Effect.suspend(() => (ready() ? service.receive(event) : Effect.void)));
          }),
        ),
      );
      listen(() =>
        pi.events.on(ACTIVITY_DISCOVER, (data) =>
          safe(() => {
            if (isCurrent() && isDiscovery(data) && data.sessionId === binding.sessionId) announce(binding);
          }),
        ),
      );
      if (run)
        listen(() =>
          installActivityView(pi.events, {
            sessionId,
            hostToken: binding.nonce,
            current: ready,
            open: (section, signal) =>
              run(
                Effect.suspend(() => (ready() ? host.open(ctx, section) : Effect.fail(ActivityError.make({ reason: "stale" })))),
                signal,
              ),
          }),
        );
      let returned = false;
      let mounted = false;
      let disposed = false;
      const acknowledgeInstall = () => {
        if (!returned || !mounted || disposed || !isCurrent()) return;
        binding.installed = true;
        announce(binding);
      };
      try {
        ctx.ui.setWidget(
          "cosmic-activity",
          (tui, theme) => {
            if (!isCurrent() || disposed) return neutral();
            binding.render = () => tui.requestRender();
            mounted = true;
            acknowledgeInstall();
            return {
              render: (width) => {
                if (!ready()) return [];
                const docked = inputDockVisible();
                const { rows, starting, now, presentation } = binding;
                const height = activityWidgetHeight(rows, tui.terminal.rows);
                return renderActivityWidget(rows, width, docked ? Math.min(height, COMPACT_WIDGET_ROWS) : height, {
                  starting,
                  theme,
                  now,
                  inputDockVisible: docked,
                  ...(presentation && { collapsed: presentation.collapsed, inspected: presentation.inspected }),
                });
              },
              invalidate() {},
              dispose() {
                disposed = true;
                if (isCurrent()) {
                  binding.installed = false;
                  safe(binding.close);
                  announce(binding);
                }
              },
            };
          },
          { placement: "aboveEditor" },
        );
        returned = true;
        acknowledgeInstall();
      } catch {
        disposed = true;
        binding.installed = false;
        announce(binding);
      }
    },
    deactivate() {
      if (current) release(current);
    },
    open: Effect.fn("ActivityHost.open")(function* (ctx, section) {
      const binding = current;
      if (!binding?.active || !binding.installed || ctx.mode !== "tui" || ctx.sessionManager.getSessionId() !== binding.sessionId) return false;
      if (binding.manager) return yield* ActivityError.make({ reason: "stale" });
      const owner = {};
      binding.manager = owner;
      const currentHost = () => binding.active && binding.installed && current === binding;
      const currentManager = () => binding.active && current === binding && binding.manager === owner;
      const previousRender = binding.render;
      let closing = false;
      let detailController: AbortController | undefined;
      const cancelDetail = () => safe(() => detailController?.abort());
      const invoke = (request: ActivityActionRequest) =>
        Effect.suspend(() => (currentHost() ? binding.service.invoke(request) : Effect.void)).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              if (currentHost()) notifyAtHostBoundary(ctx, "That action is no longer available", "warning");
            }),
          ),
        );
      const action = yield* Effect.tryPromise(loadComponent).pipe(
        Effect.flatMap(({ ActivityComponent, freshActivityPresentation }) => {
          if (!currentHost() || binding.manager !== owner) return Effect.undefined;
          return openOwnedSurface<ActivityActionRequest | undefined>(ctx, {
            placement: "screen",
            closedValue: undefined,
            isCurrent: currentManager,
            onControl: (close) => {
              binding.close = close;
            },
            onClose: () => {
              closing = true;
              cancelDetail();
            },
            create: ({ tui, theme, keybindings, getHeight, finish }) => {
              binding.render = () => {
                previousRender();
                tui.requestRender();
              };
              const owned = () => !closing && currentManager();
              const component = new ActivityComponent({
                snapshot: () => binding.rows,
                ...(section && { initialSection: section }),
                starting: () => binding.starting,
                presentation: (binding.presentation ??= freshActivityPresentation()),
                theme,
                now: () => binding.now,
                height: getHeight,
                close: finish,
                invoke: (request) => {
                  if (owned()) submit(invoke(request));
                },
                requestRender: () => tui.requestRender(),
                ...fullScreenKeybindingOptions(keybindings),
                cancelDetail,
                loadDetail: (request, deliver) => {
                  cancelDetail();
                  if (closing) return;
                  detailController = new AbortController();
                  const { signal } = detailController;
                  const load = binding.service.detail(request).pipe(
                    Effect.orElseSucceed(() => plainActivityDetail("Details aren't available; the item may have changed")),
                    Effect.flatMap((detail) =>
                      Effect.sync(() =>
                        safe(() => {
                          if (!signal.aborted && owned()) deliver(detail);
                        }),
                      ),
                    ),
                  );
                  submit(load, signal);
                },
              });
              binding.update = () => {
                if (owned()) component.update();
              };
              return component;
            },
          });
        }),
        Effect.mapError(() => ActivityError.make({ reason: "failed" })),
        Effect.ensuring(
          Effect.sync(() => {
            if (binding.manager !== owner) return;
            binding.manager = undefined;
            binding.close = () => undefined;
            binding.update = () => undefined;
            binding.render = previousRender;
            if (binding.active) safe(binding.render);
          }),
        ),
      );
      if (action && currentHost()) yield* invoke(action);
      return true;
    }),
  };
  return host;
}
