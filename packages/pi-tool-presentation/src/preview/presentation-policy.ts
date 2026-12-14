import { Text, type Component } from "@earendil-works/pi-tui";
import { sharedPresentation, type SharedPresentation } from "../config/state";

interface RenderPolicy {
  readonly appearance: SharedPresentation;
  readonly historical: boolean;
}

// A renderer can return a lazy component whose headings and syntax are built only on draw.
// Scope both synchronous calls, including nested rows, without changing published settings
// or passing a runtime through Pi's renderer context. Never propagate this scope to async work.
let drawing: RenderPolicy | undefined;

export const captureCodePreviewPresentationPolicy = (): SharedPresentation => drawing?.appearance ?? sharedPresentation();
export const renderingHistory = (): boolean => drawing?.historical === true;

export function bindRenderPolicy(policy: RenderPolicy) {
  const run = <A>(draw: () => A): A => {
    const prior = drawing;
    drawing = policy;
    try {
      return draw();
    } finally {
      drawing = prior;
    }
  };
  const originals = new WeakMap<Component, Component>();
  const components = new WeakMap<Component, Component>();
  return {
    original: (component: Component | undefined) => component && (originals.get(component) ?? component),
    draw: (create: () => Component): Component => {
      const body = run(create);
      // Plain Pi text is already materialized; preserve its identity for downstream renderers.
      if (body instanceof Text) return body;
      const prior = components.get(body);
      if (prior) return prior;
      const component: Component = {
        render: (width) => run(() => body.render(width)),
        invalidate: () => run(() => body.invalidate()),
        ...(body.handleMouse && { handleMouse: (event) => run(() => body.handleMouse?.(event)) }),
        ...(body.handleInput && { handleInput: (data) => run(() => body.handleInput?.(data)) }),
        ...(body.wantsKeyRelease && { wantsKeyRelease: true }),
        ...(body.capturesViewportInput && { capturesViewportInput: true }),
      };
      components.set(body, component);
      originals.set(component, body);
      return component;
    },
  };
}
