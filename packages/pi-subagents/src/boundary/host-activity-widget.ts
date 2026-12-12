import * as Fn from "effect/Function";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { notifyListeners } from "pi-cosmic-core/coordination/listeners";
import { synchronousNow } from "pi-cosmic-core/platform/native-clock";
import type { SubagentProjection } from "../run/model.ts";
import {
  EMPTY_ACTIVITY_PRESENTATION,
  hasSubagentActivityPanelContent,
  projectSubagentActivityPanel,
  renderProjectedSubagentActivityPanel,
  subagentActivityPanelCadence,
  type SubagentActivityAwaitMode,
  type SubagentActivityPanelProjection,
  type SubagentActivityPresentationSnapshot,
} from "../ui/activity-panel.ts";
import {
  adaptiveHostRefreshTicker,
  type AdaptiveHostRefreshTicker,
} from "./host-refresh-ticker.ts";

const WIDGET_KEY = "pi-subagents.activity";

export interface SubagentToolPresentation {
  readonly beginStart: (requestedCount: number) => () => void;
  readonly beginAwait: (
    runIds: ReadonlyArray<string>,
    until: SubagentActivityAwaitMode,
  ) => () => void;
  readonly isLiveHierarchyAvailable: () => boolean;
}

interface SubagentActivityPresentationController {
  readonly get: () => SubagentActivityPresentationSnapshot;
  readonly subscribe: (listener: () => void) => () => void;
  readonly bindToolPresentation: () => SubagentToolPresentation;
  readonly isPanelAvailable: () => boolean;
  readonly setPanelAvailable: (available: boolean) => void;
  readonly clear: () => void;
}

export const subagentActivityPresentation = (): SubagentActivityPresentationController => {
  let generation = 0;
  let panelAvailable = false;
  let snapshot = EMPTY_ACTIVITY_PRESENTATION;
  const starts = new Set<SubagentActivityPresentationSnapshot["starts"][number]>();
  const awaits = new Set<SubagentActivityPresentationSnapshot["awaits"][number]>();
  const listeners = new Set<() => void>();

  const publish = () => {
    snapshot = Object.freeze({
      starts: Object.freeze([...starts]),
      awaits: Object.freeze([...awaits]),
    });
    notifyListeners(listeners);
  };
  // Each frozen lease is its own token, even when two calls request the same runs.
  const acquire = <A extends object>(leases: Set<A>, lease: A) => {
    leases.add(Object.freeze(lease));
    publish();
    return () => {
      if (leases.delete(lease)) publish();
    };
  };

  return {
    get: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bindToolPresentation: () => {
      const ownerGeneration = generation;
      return {
        beginStart: (requestedCount) =>
          ownerGeneration === generation
            ? acquire(starts, {
                requestedCount: Number.isFinite(requestedCount)
                  ? Math.max(0, Math.floor(requestedCount))
                  : 0,
              })
            : Fn.constVoid,
        beginAwait: (runIds, until) =>
          ownerGeneration === generation
            ? acquire(awaits, { runIds: Object.freeze([...new Set(runIds)]), until })
            : Fn.constVoid,
        isLiveHierarchyAvailable: () => ownerGeneration === generation && panelAvailable,
      };
    },
    isPanelAvailable: () => panelAvailable,
    setPanelAvailable: (available) => {
      if (panelAvailable === available) return;
      panelAvailable = available;
      notifyListeners(listeners);
    },
    clear: () => {
      generation += 1;
      const changed = panelAvailable || starts.size > 0 || awaits.size > 0;
      panelAvailable = false;
      starts.clear();
      awaits.clear();
      if (changed) publish();
    },
  };
};

interface ActivityWidgetComponentOptions extends Omit<SubagentActivityWidgetHostOptions, "getNow"> {
  readonly theme: Theme;
  readonly tui: TUI;
  readonly getNow: () => number;
  readonly onDispose: () => void;
}

class SubagentActivityWidgetComponent implements Component {
  private readonly options: ActivityWidgetComponentOptions;
  private readonly unsubscribeProjection: () => void;
  private readonly unsubscribePresentation: () => void;
  private refreshTicker: AdaptiveHostRefreshTicker | undefined;
  private panelCache:
    | {
        readonly projection: SubagentProjection;
        readonly presentation: SubagentActivityPresentationSnapshot;
        readonly panel: SubagentActivityPanelProjection;
      }
    | undefined;
  private renderCache:
    | {
        readonly panel: SubagentActivityPanelProjection;
        readonly width: number;
        readonly lines: string[];
      }
    | undefined;
  private disposed = false;

  constructor(options: ActivityWidgetComponentOptions) {
    this.options = options;
    const refresh = () => {
      if (this.disposed) return;
      this.panelCache = undefined;
      this.renderCache = undefined;
      this.refreshTicker?.sync();
      invokeHostCallback(() => this.options.tui.requestRender(), undefined);
    };
    this.unsubscribeProjection = options.subscribeProjection(refresh);
    this.unsubscribePresentation = options.presentation.subscribe(refresh);
    this.refreshTicker = adaptiveHostRefreshTicker({
      getCadence: () => subagentActivityPanelCadence(this.getPanel()),
      startTicker: options.startTicker,
      requestRender: () => {
        this.renderCache = undefined;
        options.tui.requestRender();
      },
    });
  }

  private getPanel(): SubagentActivityPanelProjection {
    const projection = this.options.getProjection();
    const presentation = this.options.presentation.get();
    if (this.panelCache?.projection === projection && this.panelCache.presentation === presentation)
      return this.panelCache.panel;
    const panel = projectSubagentActivityPanel(projection, presentation);
    this.panelCache = { projection, presentation, panel };
    return panel;
  }

  render(width: number): string[] {
    if (this.disposed) return [];
    const safeWidth = Math.max(0, Math.floor(width));
    const panel = this.getPanel();
    if (this.renderCache?.panel === panel && this.renderCache.width === safeWidth)
      return this.renderCache.lines;
    const lines = renderProjectedSubagentActivityPanel(
      panel,
      safeWidth,
      this.options.theme,
      this.options.getNow(),
    );
    this.renderCache = { panel, width: safeWidth, lines };
    return lines;
  }

  invalidate(): void {
    this.renderCache = undefined;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeProjection();
    this.unsubscribePresentation();
    this.refreshTicker?.dispose();
    this.refreshTicker = undefined;
    this.panelCache = undefined;
    this.renderCache = undefined;
    invokeHostCallback(() => this.options.onDispose(), undefined);
  }
}

const emptyActivityWidget = (): Component => ({ render: () => [], invalidate: () => undefined });

interface SubagentActivityWidgetHost {
  readonly setContext: (ctx: ExtensionContext | undefined) => void;
  readonly clear: () => void;
}

interface SubagentActivityWidgetHostOptions {
  readonly getProjection: () => SubagentProjection;
  readonly subscribeProjection: (listener: () => void) => () => void;
  readonly presentation: SubagentActivityPresentationController;
  readonly startTicker: (intervalMs: number, tick: () => void) => () => void;
  readonly getNow?: (() => number) | undefined;
}

export const subagentActivityWidgetHost = (
  options: SubagentActivityWidgetHostOptions,
): SubagentActivityWidgetHost => {
  let context: ExtensionContext | undefined;
  let component: SubagentActivityWidgetComponent | undefined;
  let generation = 0;
  const getNow = options.getNow ?? synchronousNow;

  const disposeComponent = () => {
    component?.dispose();
    component = undefined;
  };
  const clearCurrent = () => {
    generation += 1;
    disposeComponent();
    options.presentation.setPanelAvailable(false);
    const previous = context;
    context = undefined;
    if (!previous) return;
    invokeHostCallback(
      () => previous.ui.setWidget(WIDGET_KEY, undefined, { placement: "aboveEditor" }),
      undefined,
    );
  };

  return {
    setContext: (next) => {
      if (context === next && options.presentation.isPanelAvailable()) return;
      clearCurrent();
      if (!next || !invokeHostCallback(() => next.hasUI && next.mode === "tui", false)) return;
      context = next;
      const ownerGeneration = generation;
      let factoryFailed = false;
      try {
        next.ui.setWidget(
          WIDGET_KEY,
          (tui, theme) => {
            if (ownerGeneration !== generation || context !== next) return emptyActivityWidget();
            disposeComponent();
            try {
              const created = new SubagentActivityWidgetComponent({
                ...options,
                theme,
                tui,
                getNow,
                onDispose: () => {
                  if (ownerGeneration === generation && context === next)
                    options.presentation.setPanelAvailable(false);
                },
              });
              component = created;
              return created;
            } catch {
              factoryFailed = true;
              options.presentation.setPanelAvailable(false);
              return emptyActivityWidget();
            }
          },
          { placement: "aboveEditor" },
        );
        options.presentation.setPanelAvailable(!factoryFailed);
      } catch {
        context = undefined;
        disposeComponent();
        options.presentation.setPanelAvailable(false);
      }
    },
    clear: clearCurrent,
  };
};

export const shouldSuppressSubagentFooter = (
  projection: SubagentProjection,
  presentation: SubagentActivityPresentationController,
): boolean =>
  presentation.isPanelAvailable() &&
  hasSubagentActivityPanelContent(projection, presentation.get());
