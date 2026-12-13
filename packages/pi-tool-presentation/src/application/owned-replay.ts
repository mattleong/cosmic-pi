import { defineTool, type ExtensionAPI, type ToolRenderers } from "@earendil-works/pi-coding-agent";
import { invokeHostCallback } from "pi-cosmic-core/host-session";
import { capturePreviewHostTools, isSameExtensionSource } from "../boundary/host-tool-renderers";
import { withCodePreviewShell } from "../tools/cooperative-tools";
import { answerToolRendererLookups } from "./renderer-lookup";
import { rendererFields, RetainedRendererGate, retainedCodePreviewRenderers } from "./renderer-row";

export interface CodePreviewReplayOptions {
  readonly command: string;
  readonly tools: readonly string[];
}

export interface CodePreviewReplay {
  readonly shell: typeof withCodePreviewShell;
  readonly publish: () => void;
  readonly finishStartup: () => void;
  readonly retire: () => void;
}

export function registerCodePreviewReplay(pi: ExtensionAPI, options: CodePreviewReplayOptions): CodePreviewReplay {
  const names = new Set(options.tools);
  // Keep the live and retained renderers together: publication admits both against one source.
  const rows = new Map<string, { retained: ToolRenderers; live: ToolRenderers }>();
  const gate = new RetainedRendererGate();
  answerToolRendererLookups(pi.events, (name) => (gate.live && gate.ready ? rows.get(name)?.live : undefined));
  pi.registerToolRenderer((name, next) => {
    const downstream = rendererFields(next());
    if (!gate.live || gate.ready || !names.has(name) || downstream) return downstream;
    return retainedCodePreviewRenderers(name, undefined, gate, () => rows.get(name)?.retained);
  });

  const shell: typeof withCodePreviewShell = (tool, shellOptions) => {
    const wrapped = withCodePreviewShell(tool, shellOptions);
    if (gate.live && !gate.ready && names.has(tool.name)) {
      const replay = withCodePreviewShell(tool, { ...shellOptions, selfShell: true });
      const retained = rendererFields(defineTool(replay));
      const live = rendererFields(defineTool(wrapped));
      if (retained && live) rows.set(tool.name, { retained, live });
    }
    return wrapped;
  };
  const retire = () => {
    gate.retire();
    rows.clear();
  };
  return {
    shell,
    publish: () => {
      if (!gate.live || gate.ready) return;
      const host = invokeHostCallback(() => capturePreviewHostTools(pi, options.command), undefined);
      for (const name of rows.keys()) {
        if (!host || !isSameExtensionSource(host.tools.get(name), host.previewSource)) rows.delete(name);
      }
      gate.markReady();
    },
    finishStartup: () => {
      if (!gate.ready) retire();
    },
    retire,
  };
}
