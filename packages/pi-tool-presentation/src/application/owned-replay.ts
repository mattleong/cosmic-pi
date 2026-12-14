import { defineTool, type ExtensionAPI, type SourceInfo, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { capturePreviewHostTools, isSameExtensionSource } from "../boundary/host-tool-renderers";
import { sharedPresentation } from "../config/state";
import { withCodePreviewShell } from "../tools/cooperative-tools";
import { answerToolRendererLookups } from "./renderer-lookup";
import { rendererFields, RetainedRendererGate, retainedCodePreviewRenderers } from "./renderer-row";

export interface CodePreviewReplayOptions {
  readonly command: string;
  readonly tools: readonly string[];
}

interface RendererRegistration {
  readonly shell: typeof withCodePreviewShell;
  readonly publish: () => void;
}

export interface CodePreviewReplay extends RendererRegistration {
  readonly beginActivation: (isCurrent: () => boolean, adoptHistory?: boolean) => RendererRegistration;
  readonly revokeLive: () => void;
  readonly finishStartup: () => void;
  readonly retire: () => void;
}

interface LiveRegistration {
  readonly isCurrent: () => boolean;
  readonly rows: ReadonlyMap<string, ToolRenderers>;
  readonly source: SourceInfo;
}

export function registerCodePreviewReplay(pi: ExtensionAPI, options: CodePreviewReplayOptions): CodePreviewReplay {
  const names = new Set(options.tools);
  const history = new RetainedRendererGate();
  const retained = new Map<string, ToolRenderers>();
  const captureHost = () => invokeHostCallback(() => capturePreviewHostTools(pi, options.command), undefined);
  let live: LiveRegistration | undefined;
  let generation = 0;
  let retired = false;
  answerToolRendererLookups(pi.events, (name) => {
    const owner = live;
    const row = owner?.rows.get(name);
    if (!owner || !row || !owner.isCurrent()) return undefined;
    // Pi can replace a tool or its command without refreshing this extension's registration.
    const host = captureHost();
    const tool = host?.tools.get(name);
    return isSameExtensionSource(tool, owner.source) && isSameExtensionSource(tool, host?.previewSource) && owner === live && owner.isCurrent()
      ? row
      : undefined;
  });
  pi.registerToolRenderer((name, next) => {
    const downstream = rendererFields(next());
    if (!history.live || history.ready || !names.has(name) || downstream) return downstream;
    return retainedCodePreviewRenderers(name, undefined, history, () => retained.get(name));
  });

  const revokeLive = () => {
    generation++;
    live = undefined;
  };
  const beginActivation = (isCurrent: () => boolean, adoptHistory = true): RendererRegistration => {
    revokeLive();
    const token = generation;
    if (!adoptHistory && !history.ready) history.retire();
    let snapshot: ReturnType<typeof sharedPresentation> | undefined;
    const staged = new Map<string, ToolRenderers>();
    const cold = new Map<string, ToolRenderers>();
    let published = false;
    const current = () => !retired && token === generation && isCurrent();
    const active = () => !published && current();
    const shell: typeof withCodePreviewShell = (tool, shellOptions) => {
      const appearance = (snapshot ??= shellOptions?.appearance ?? sharedPresentation());
      const schedule = shellOptions?.scheduleAnimation;
      const wrapped = withCodePreviewShell(tool, {
        ...shellOptions,
        appearance,
        scheduleAnimation:
          schedule &&
          ((interval, tick) =>
            current()
              ? schedule(interval, () => {
                  if (current()) tick();
                })
              : undefined),
      });
      if (names.has(tool.name) && active()) {
        const fields = rendererFields(defineTool(wrapped));
        if (fields) staged.set(tool.name, fields);
        if (history.live && !history.ready) {
          const replay = withCodePreviewShell(tool, { ...shellOptions, appearance, selfShell: true, historical: true, scheduleAnimation: undefined });
          const row = rendererFields(defineTool(replay));
          if (row) cold.set(tool.name, row);
        }
      }
      return wrapped;
    };
    return {
      shell,
      publish: () => {
        if (!active()) return;
        const host = captureHost();
        if (!active()) return;
        published = true;
        if (host?.previewSource) {
          for (const name of staged.keys()) {
            if (!isSameExtensionSource(host.tools.get(name), host.previewSource)) staged.delete(name);
          }
          live = { isCurrent, rows: staged, source: { ...host.previewSource } };
          if (history.live && !history.ready) {
            for (const [name, row] of cold) if (staged.has(name)) retained.set(name, row);
          }
        }
        cold.clear();
        if (history.live && !history.ready) history.markReady();
      },
    };
  };
  // A single-start owner can wrap and publish directly. Replacement owners take a fresh lease.
  const initial = beginActivation(() => history.live);
  return {
    ...initial,
    beginActivation,
    revokeLive,
    finishStartup: () => {
      if (history.live && !history.ready) {
        history.retire();
        revokeLive();
      }
    },
    retire: () => {
      retired = true;
      revokeLive();
      history.retire();
      retained.clear();
    },
  };
}
