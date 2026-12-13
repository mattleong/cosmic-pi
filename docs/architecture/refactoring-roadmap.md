# Architecture refactoring roadmap

All seven stages are implemented. This document records the decisions and where to verify them. Numbers in parentheses refer to the original 15 review topics. The [Effect](effect-v4.md), [Pi](pi-boundaries.md) and [presentation](tool-presentation.md) contracts describe how to extend the workspace.

## 1. Dependency boundaries and lint policy (8, 15)

`pnpm check` runs `pnpm architecture:check` before typechecking. It checks declared runtime, optional and peer dependencies between workspace packages. Shared packages can depend only on earlier entries in this order: `pi-cosmic-core`, `pi-cosmic-ui`, `pi-tool-presentation`. Code Previews is a feature, not a prerequisite for any other feature. Subagents consumes two feature contracts: Ask User’s questionnaire protocol and Better OpenAI’s fast-model support. Review new edges in [the dependency policy](../../scripts/package-boundaries.ts).

[Oxlint](../../tools/oxlint/anti-slop/rules/package-boundaries.ts) checks string-literal ESM imports, re-exports and dynamic imports. Use public package specifiers rather than paths into sibling packages. Keep testing entrypoints out of runtime code. Tests, testing helpers and benchmarks may consume them. The manifest check does not infer undeclared imports; lint also checks import cycles.

Native array, string and record operations are allowed alongside Effect helpers. Existing helper calls need no rewrite. Runner boundaries, error semantics, schema decoding and resource checks remain enforced.

## 2. Bind host operations to one activation (5, 11)

The [session slot](../../packages/pi-cosmic-core/src/runtime/session-runtime.ts) issues a handle only after startup. Its callbacks use the captured runtime, not the current slot. Replacement revokes the handle synchronously, even while disposal is pending. Startup gets a separate authority check. Shutdown remains non-throwing; disposal diagnostics carry only a bounded failure class, never the raw cause.

[Lifecycle tests](../../packages/pi-cosmic-core/tests/session-runtime.test.ts) cover replacement, failed construction, late callbacks and repeated shutdown. [Logger tests](../../packages/pi-cosmic-core/tests/host-logger.test.ts) exercise real finalizer failure.

## 3. Model cleanup before moving code (2, 10, 14)

The [cleanup state machine](../../packages/pi-subagents/src/run/cleanup-state.ts) admits a single attempt per backend generation, including candidate handover, quarantine and verification. [Resource ownership](../../packages/pi-subagents/src/run/record-cleanup.ts) stays separate. The cleanup scope outlives ordinary operations. A caller may abandon a join without interrupting that work. No generic shared-work cache is needed: writer handover and verification have different retry rules from process stops.

[Model tests](../../packages/pi-subagents/tests/run/cleanup-state.test.ts) compare short operation sequences with a reference model. [Ownership tests](../../packages/pi-subagents/tests/run/cleanup-ownership.test.ts) cover stale attempts and interrupted waiters.

## 4. Restrict run mutation and expose real capabilities (3, 4, 9, 11)

The private [RunRegistry Layer](../../packages/pi-subagents/src/run/registry.ts) owns membership, the shared lock, usage, revision subscriptions and publication. Single-record commits check membership by identity. Assignment and spawn operations check their own attempt evidence. Tree-wide admission, writer ownership and stop still need coordinated changes across records. The map is read-only to consumers, but its records are not immutable. Keep explicit multi-record transactions rather than splitting their locks or introducing STM without a measured benefit.

[Settlement](../../packages/pi-subagents/src/run/settlement.ts) reserves an assignment under the lock, saves outside it and revalidates before committing. Conflicting operations use the report barrier. See [archive concurrency](../../packages/pi-subagents/tests/run/report-archive-lock.test.ts), [exit races](../../packages/pi-subagents/tests/run/report-exit-race.test.ts) and [late input](../../packages/pi-subagents/tests/run/late-guidance.test.ts).

## 5. Apply ownership rules to background tasks (5, 9, 10)

[Task admission, monitoring and read claims](../../packages/pi-background-task/src/task/) have separate responsibilities. A read captures cursor evidence and registers its notice claim under the same lock. The parked task owner survives reload; the activation handle cannot publish to its successor. [Process lifecycle](../../packages/pi-background-task/docs/process-lifecycle.md) describes stop escalation, shutdown, output bounds and reattachment.

## 6. Separate reusable presentation from code previews (6)

[Tool Presentation](../../packages/pi-tool-presentation/ARCHITECTURE.md) is a registration-free library. It owns shells, replay, scheduling, the shared settings document and renderer testing. [Code Previews](../../packages/pi-code-previews/ARCHITECTURE.md) owns the settings UI, native integrations, syntax, diffs and before-write evidence. `pnpm pack:smoke` installs and renders Ask User without Code Previews before checking the complete packed integration.

## 7. Organize by behavior and reassess core (7, 12, 13, 1)

Follow a completion from settlement to [delivery](../../packages/pi-subagents/src/completions/delivery.ts), [routing](../../packages/pi-subagents/src/completions/routing.ts) and [observation](../../packages/pi-subagents/src/completions/observations.ts). The notification protocol and formatting are independent of the Pi sender. [Messaging](../../packages/pi-subagents/src/messaging/) groups policy, operations, watches and the main-agent adapter.

Core’s [host integration](../../packages/pi-cosmic-core/src/host/) is separate from platform code behind unchanged public subpaths. It remains in core because host utilities and runtime boundaries share dependencies in both directions. Splitting a package here would introduce a cycle rather than remove one.

Review new work by who can admit, commit, publish and release resources, not by file size. A useful check is whether an interrupted or superseded caller could still change someone else’s state. Run the relevant package checks and tests, then `pnpm validate`.
