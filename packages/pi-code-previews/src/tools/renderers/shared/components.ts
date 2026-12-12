import { Container, type Component } from "@earendil-works/pi-tui";

export function stack(...parts: ReadonlyArray<Component | undefined>): Container {
  const body = new Container();
  for (const part of parts) if (part) body.addChild(part);
  return body;
}

/** Wait for the first draw; invalidation before a draw should not acquire anything. */
export function lazyPreview(create: () => Component): Component {
  let preview: Component | undefined;
  return { render: (width) => (preview ??= create()).render(width), invalidate: () => preview?.invalidate() };
}

/** Coverage depends on the heading or provider rows just drawn at this width. */
export const hiddenWhen = (section: Component, hidden: (width: number) => boolean): Component => ({
  render: (width) => (hidden(width) ? [] : section.render(width)),
  invalidate: () => section.invalidate(),
});
