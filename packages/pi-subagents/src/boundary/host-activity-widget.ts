import * as Fn from "effect/Function";
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { notifyListeners } from "pi-cosmic-core/coordination/listeners";
import { synchronousNow } from "pi-cosmic-core/platform/native-clock";
import type { SubagentProjection } from "../run/model.ts";
import * as Panel from "../ui/activity-panel.ts";
import { adaptiveHostRefreshTicker } from "./host-refresh-ticker.ts";

const WIDGET_KEY = "pi-subagents.activity";

export interface SubagentToolPresentation {
  readonly beginStart: (requestedCount: number) => () => void;
  readonly beginAwait: (runIds: ReadonlyArray<string>, until: Panel.SubagentActivityAwaitMode) => () => void;
  readonly isLiveHierarchyAvailable: () => boolean;
}

export const subagentActivityPresentation = () => {
  let generation = 0;
  let panelAvailable = false;
  let snapshot = Panel.EMPTY_ACTIVITY_PRESENTATION;
  const starts = new Set<Panel.SubagentActivityPresentationSnapshot["starts"][number]>();
  const awaits = new Set<Panel.SubagentActivityPresentationSnapshot["awaits"][number]>();
  const listeners = new Set<() => void>();

  const publish = () => {
    snapshot = Object.freeze({ starts: Object.freeze([...starts]), awaits: Object.freeze([...awaits]) });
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
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    bindToolPresentation: (): SubagentToolPresentation => {
      const ownerGeneration = generation;
      return {
        beginStart: (requestedCount) =>
          ownerGeneration === generation
            ? acquire(starts, { requestedCount: Number.isFinite(requestedCount) ? Math.max(0, Math.floor(requestedCount)) : 0 })
            : Fn.constVoid,
        beginAwait: (runIds, until) =>
          ownerGeneration === generation ? acquire(awaits, { runIds: Object.freeze([...new Set(runIds)]), until }) : Fn.constVoid,
        isLiveHierarchyAvailable: () => ownerGeneration === generation && panelAvailable,
      };
    },
    isPanelAvailable: () => panelAvailable,
    setPanelAvailable: (available: boolean) => {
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

const activityWidget = (
  { getProjection, presentation, subscribeProjection, startTicker, getNow = synchronousNow }: SubagentActivityWidgetHostOptions,
  tui: TUI,
  theme: Theme,
  onDispose: () => void,
) => {
  let disposed = false;
  let ticker: ReturnType<typeof adaptiveHostRefreshTicker> | undefined;
  let panel: Panel.SubagentActivityPanelProjection | undefined;
  let cache: { width: number; lines: string[] } | undefined;
  let projection: SubagentProjection | undefined;
  let snapshot: Panel.SubagentActivityPresentationSnapshot | undefined;
  const getPanel = () => {
    const next = getProjection();
    const leases = presentation.get();
    if (!panel || projection !== next || snapshot !== leases) {
      panel = Panel.projectSubagentActivityPanel(next, leases);
      projection = next;
      snapshot = leases;
      invalidate();
    }
    return panel;
  };
  const invalidate = () => {
    cache = undefined;
  };
  const requestRender = () => {
    invalidate();
    tui.requestRender();
  };
  const refresh = () => {
    if (disposed) return;
    panel = undefined;
    invalidate();
    ticker?.sync();
    invokeHostCallback(requestRender, undefined);
  };
  const detachProjection = subscribeProjection(refresh);
  const detachPresentation = presentation.subscribe(refresh);
  ticker = adaptiveHostRefreshTicker({ getCadence: () => Panel.subagentActivityPanelCadence(getPanel()), startTicker, requestRender });

  return {
    render: (width: number): string[] => {
      if (disposed) return [];
      const safeWidth = Math.max(0, Math.floor(width));
      const current = getPanel();
      if (cache?.width === safeWidth) return cache.lines;
      const lines = Panel.renderProjectedSubagentActivityPanel(current, safeWidth, theme, getNow());
      cache = { width: safeWidth, lines };
      return lines;
    },
    invalidate,
    dispose: () => {
      if (disposed) return;
      disposed = true;
      detachProjection();
      detachPresentation();
      ticker?.dispose();
      ticker = undefined;
      panel = undefined;
      snapshot = projection = undefined;
      invalidate();
      invokeHostCallback(onDispose, undefined);
    },
  };
};

const emptyActivityWidget = (): Component => ({ render: () => [], invalidate: Fn.constVoid });

interface SubagentActivityWidgetHostOptions {
  readonly getProjection: () => SubagentProjection;
  readonly subscribeProjection: (listener: () => void) => () => void;
  readonly presentation: ReturnType<typeof subagentActivityPresentation>;
  readonly startTicker: (intervalMs: number, tick: () => void) => () => void;
  readonly getNow?: (() => number) | undefined;
}

export const subagentActivityWidgetHost = (options: SubagentActivityWidgetHostOptions) => {
  let context: ExtensionContext | undefined;
  let component: ReturnType<typeof activityWidget> | undefined;
  let generation = 0;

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
    invokeHostCallback(() => previous.ui.setWidget(WIDGET_KEY, undefined, { placement: "aboveEditor" }), undefined);
  };

  return {
    setContext: (next: ExtensionContext | undefined) => {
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
            const current = () => ownerGeneration === generation && context === next;
            if (!current()) return emptyActivityWidget();
            disposeComponent();
            try {
              component = activityWidget(options, tui, theme, () => {
                if (current()) options.presentation.setPanelAvailable(false);
              });
              return component;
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

export const shouldSuppressSubagentFooter = (projection: SubagentProjection, presentation: ReturnType<typeof subagentActivityPresentation>): boolean =>
  presentation.isPanelAvailable() && Panel.hasSubagentActivityPanelContent(projection, presentation.get());
