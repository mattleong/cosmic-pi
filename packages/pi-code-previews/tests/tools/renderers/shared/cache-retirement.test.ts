import assert from "node:assert/strict";
import { Text } from "@earendil-works/pi-tui";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { provideBuiltLayer } from "pi-cosmic-core/testing";
import {
  clearCodePreviewSessionCapability,
  captureCodePreviewSessionCapability,
  installCodePreviewSessionCapability,
} from "../../../../src/application/capability";
import { CodePreviewSchedulerService } from "../../../../src/application/scheduler";
import { cachedDeferredPreview } from "../../../../src/tools/renderers/shared/cache";
import { builtinRenderers, plainTheme, textResult } from "../../../support/render";
import { inertCapability } from "../../../support/renderer-host";
import { createToolPresentationHarness, renderContextFixture } from "../../../../testing";
import { defaultCodePreviewSettings } from "../../../../src/config/defaults";
import { setCodePreviewSettings } from "../../../../src/config/state";
import { createSimpleDiff } from "../../../../src/diff/structured";
import { acquireProjectionOwnership } from "../../../../src/shared/projection-ownership";
import { clearSyntaxProjection, installSyntaxRequests } from "../../../../src/syntax/projection";
import { editPreviewRenderers } from "../../../../src/tools/renderers/edit";
import { writePreviewRenderers } from "../../../../src/tools/renderers/write";
import * as Arr from "effect/Array";
import * as Fn from "effect/Function";
import * as Str from "effect/String";

for (const transition of ["shutdown", "replacement"] as const)
  it.effect(
    `retained previews remain readable when ${transition} cancels their pending render`,
    () =>
      Effect.gen(function* () {
        const preview = yield* CodePreviewSchedulerService.use((scheduler) =>
          Effect.sync(() => {
            installCodePreviewSessionCapability(inertCapability(scheduler));
            return cachedDeferredPreview(
              {},
              "preview",
              ["source"],
              20_000,
              "loading",
              plainTheme,
              () => new Text("retained source"),
              () => assert.fail("a retired preview cannot invalidate its host"),
              captureCodePreviewSessionCapability(),
            );
          }),
        ).pipe(provideBuiltLayer(CodePreviewSchedulerService.layer));
        clearCodePreviewSessionCapability();
        if (transition === "replacement")
          installCodePreviewSessionCapability(
            inertCapability({
              defer: () => assert.fail("a retained row cannot borrow its replacement's scheduler"),
              schedule: () => assert.fail("a retained row cannot animate through its replacement"),
            }),
          );
        for (let turn = 0; turn < 10; turn++) yield* Effect.yieldNow;
        assert.match(Arr.join(preview.render(80), "\n"), /retained source/u);
      }).pipe(Effect.ensuring(Effect.sync(() => clearCodePreviewSessionCapability()))),
  );

for (const scenario of ["active", "oversized", "shutdown", "replacement"] as const)
  it(`expanded grep preserves matches and requests syntax only for active, bounded output (${scenario})`, () => {
    const syntaxOwner = acquireProjectionOwnership(scenario);
    const pending: Array<() => void> = [];
    let requested = false;
    const request = () => {
      requested = true;
    };
    try {
      installCodePreviewSessionCapability(
        inertCapability({
          defer: (task) => {
            pending.push(task);
            return () => undefined;
          },
        }),
      );
      const renderers = builtinRenderers("grep");
      assert.ok(renderers);
      const harness = createToolPresentationHarness(renderers);
      const matches = Fn.pipe(
        "source.ts:1: const match = 1;\n",
        Str.repeat(scenario === "oversized" ? 3_000 : 400),
      );
      harness.call({ pattern: "match" }, { expanded: true });
      harness.result(textResult(`${matches}source.ts:2: const matchEnd = 2;`));
      const draw = () => Arr.join(harness.render(), "\n");
      assert.doesNotMatch(draw(), /matchEnd/u);

      if (scenario === "shutdown") clearCodePreviewSessionCapability();
      if (scenario === "replacement") installCodePreviewSessionCapability(inertCapability());
      installSyntaxRequests(syntaxOwner, { initialize: request, language: request });
      for (const task of pending.splice(0)) task();
      assert.match(draw(), /matchEnd/u);
      if (scenario === "replacement") {
        // Rebuilding the row with fresh argument objects must not adopt the new session, either.
        harness.call({ pattern: "match" }, { expanded: true });
        assert.match(draw(), /matchEnd/u);
      }
      assert.equal(requested, scenario === "active");
    } finally {
      clearSyntaxProjection(syntaxOwner);
      clearCodePreviewSessionCapability();
    }
  });

for (const { kind, draw, owned } of [
  { kind: "write-result", draw: true, owned: true },
  { kind: "edit-call", draw: true, owned: true },
  { kind: "edit-call", draw: false, owned: false },
  { kind: "write-call", draw: false, owned: false },
] as const)
  it.effect(
    `${owned ? "retired" : "unowned"} ${kind} (${draw ? "pending" : "undrawn"}) preserves its source without using replacement syntax`,
    () => {
      const syntaxOwner = acquireProjectionOwnership("replacement");
      return Effect.gen(function* () {
        setCodePreviewSettings({
          ...defaultCodePreviewSettings,
          writeCollapsedLines: 100,
          editCollapsedLines: "all",
        });
        const oldText = `${Fn.pipe("const oldValue = 1;\n", Str.repeat(500))}OLD_END\n`;
        const newText = `${Fn.pipe("const newValue = 2;\n", Str.repeat(500))}NEW_END\n`;
        const context = renderContextFixture({
          args: { path: "/project/source.ts", content: newText, edits: [{ oldText, newText }] },
          isPartial: false,
          invalidate: () => assert.fail("retired diff invalidated its original host"),
        });
        const preview = yield* CodePreviewSchedulerService.use((scheduler) =>
          Effect.sync(() => {
            if (owned) installCodePreviewSessionCapability(inertCapability(scheduler));
            else clearCodePreviewSessionCapability();
            const renderers =
              kind === "write-result" || kind === "write-call"
                ? writePreviewRenderers("/project")
                : editPreviewRenderers("/project");
            const result = {
              content: [],
              details: {
                diff: createSimpleDiff(oldText, newText),
                codePreviewBeforeWrite: { kind: "content", content: oldText },
              },
            };
            const component =
              kind === "edit-call" || kind === "write-call"
                ? renderers.renderCall?.(context.args, plainTheme, context)
                : renderers.renderResult?.(
                    result,
                    { expanded: false, isPartial: false },
                    plainTheme,
                    context,
                  );
            assert.ok(component);
            if (draw) component.render(100);
            return component;
          }),
        ).pipe(provideBuiltLayer(CodePreviewSchedulerService.layer));
        installCodePreviewSessionCapability(
          inertCapability({
            defer: () => assert.fail("retained diff borrowed replacement scheduler"),
            schedule: () => assert.fail("retained diff borrowed replacement animation"),
          }),
        );
        let syntaxRequests = 0;
        const request = () => {
          syntaxRequests++;
        };
        installSyntaxRequests(syntaxOwner, { initialize: request, language: request });
        setCodePreviewSettings({
          ...defaultCodePreviewSettings,
          writeCollapsedLines: 1,
          editCollapsedLines: 1,
        });
        const rendered = Arr.join(preview.render(100), "\n");
        assert.match(rendered, kind === "write-call" ? /newValue/u : /oldValue/u);
        if (kind !== "write-result") assert.match(rendered, /NEW_END/u);
        assert.equal(syntaxRequests, 0);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            clearCodePreviewSessionCapability();
            clearSyntaxProjection(syntaxOwner);
            setCodePreviewSettings(defaultCodePreviewSettings);
          }),
        ),
      );
    },
  );
