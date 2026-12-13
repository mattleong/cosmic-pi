# Agent guidance for cosmic-pi

## Repository layout

This is a pnpm workspace. Shared configuration lives at the root; package source and tests live inside each package.

The workspace supports macOS and Linux. Use POSIX paths and process-group lifecycle behavior.

- `packages/pi-ask-user/`: structured user questionnaires.
- `packages/pi-background-task/`: session-scoped background tasks.
- `packages/pi-better-openai/`: Better OpenAI extension.
- `packages/pi-code-previews/`: builtin, native codemode, and native MCP presentation.
- `packages/pi-tool-presentation/`: shared tool and message shells, replay, scheduling, settings, and testing.
- `packages/pi-cosmic-core/`: shared Effect runtime and platform code.
- `packages/pi-cosmic-ui/`: shared UI components and responsive footer.
- `packages/pi-directory-models/`: per-directory model and thinking-level preferences.
- `packages/pi-intercom/`: cross-session registry and messaging between live Pi sessions.
- `packages/pi-rex-btw/`: `/btw` side conversations in new Rex panes.
- `packages/pi-subagents/`: session-scoped background subagents.

Pi/Jiti loads packages directly from TypeScript source. Do not add generated `dist/` runtime dependencies or package build prerequisites. Native `codemode` and MCP execution belong to Pi, and the retired extensions that provided them have no compatibility layer (see the [migration guide](docs/migrations/native-mcp-codemode.md)). All packages require Pi 1.10.0 or later and are tested with 1.10.0. Never edit user configuration automatically, including to remove a retired extension.

## Architecture and organization

Read the package's `ARCHITECTURE.md` and the relevant shared contracts in `docs/architecture/`, starting with [Effect v4 architecture](docs/architecture/effect-v4.md), before changing ownership, lifecycle, or application architecture. Architecture files describe the current design; they are not a mandate to preserve existing package boundaries or file trees.

- Organize code around cohesive behavior and explicit state/resource owners. A module, service, or package boundary should isolate a responsibility, lifetime, external dependency, or reusable contract. Do not add layers or wrappers solely to match a template.
- Keep Pi registration and Effect execution at identifiable host boundaries. `extension.ts`, `application.ts` or `application/`, and `layer.ts` are useful conventions where those roles exist; small extensions may combine them. Pure functions need no service or Layer.
- Common locations include `config/` for schemas and persistence, `settings/` for commands and pickers, `boundary/` for I/O adapters, and feature directories for behavior. Names and placement may change when that improves cohesion. Prefer a discoverable public entrypoint for each role and one owner for each persisted document.
- Services own application state, resources, and concurrency. Renderers consume synchronous projections without running services or acquiring application resources. Widgets may own local input, selection, focus, and layout state.
- File size and function complexity are review signals. Split when responsibilities diverge or a unit becomes hard to understand; keep cohesive logic together. Do not split or merge solely to meet a count.
- Use names and types to explain what code does. Add concise comments for nonobvious reasons, ownership handoffs, or external constraints; avoid narrating the implementation.
- Keep strict TypeScript: no explicit `any` or type assertions other than `as const` in package source. Tests and `src/testing` entrypoints may use `as` for intentionally malformed fixtures and SDK doubles, never on object literals; valid fixtures use `satisfies`. Decode unknown external input with Effect Schema. A type predicate must check everything it claims; the only sanctioned way to admit a callback received from another package is `ForeignCallable` from `pi-cosmic-core`, with the call wrapped in `Effect.try` and its result decoded.
- Accept input generously; reject only what would change the outcome or break a safety, security, or integrity guarantee.
  - Tool arguments: treat null or blank optional values as absent. Ignore empty, `false`, or zero values in fields the chosen action doesn't use, but reject meaningful ones. Clamp out-of-range numbers in the service and state the cap in the description rather than as a schema maximum, since Pi rejects arguments before `execute`. Truncate display-only text such as names and titles instead of rejecting it.
  - Configuration and producer protocols: decode per field. An invalid field falls back to its inherited value or default with a diagnostic, and the rest of the document still applies.
  - Invalid safety controls, such as isolation modes, setup hooks, and nesting limits, fail closed to their most restrictive setting.
  - Keep bounds that protect memory, persistence, or security, and keep rejecting input that is ambiguous or would be silently misapplied.
- Change tool contracts, saved tool results, configuration documents, and other persisted formats in place. Saved data that no longer decodes fails with a clear message or falls back to generic rendering, which is acceptable here, so compatibility code would only add paths to maintain and test: do not bump versions, keep decode-only fields, add migrations, or handle legacy data. Existing `version` fields stay at their current values.
- Package tests live under `tests/` and use `*.test.ts`, as required by the test runners. Organize them around behavior; mirroring source folders is optional.
- Keep package `ARCHITECTURE.md` files focused on purpose, ownership, boundaries, lifecycle, and critical invariants. Link to focused integration notes and tests for detailed rationale. Avoid duplicating shared rules, source inventories, rendering constants, or change history.
- Share platform/runtime capabilities through `pi-cosmic-core` when consumers need the same contract. Keep feature policy with its owner. Change package boundaries when that reduces coupling; preserve public exports consumed by the workspace or update their consumers together.

## Tool rendering

Before changing anything a user sees, read [tool presentation](docs/architecture/tool-presentation.md) for registration, replay, compact issues, full expansion, and fallback, and the [suite UI conventions](docs/architecture/ui-conventions.md), which every visible surface follows, including settings, panels, managers, and the footer. [Pi boundaries](docs/architecture/pi-boundaries.md) says what belongs to Pi. The rules that are easiest to break without noticing:

- Workspace-owned visible tools use `withCodePreviewShell` and declare `pi-tool-presentation` as a runtime dependency. Renderer-only integrations use `withCodePreviewRenderers`; headless tools and non-tool commands/settings need neither.
- Presentation never acquires execution authority. Pi owns native codemode/MCP execution, activation, permissions, connections, and stored results, and historical rendering must never execute tools or borrow another session's settings or scheduler.
- Every error or warning has a short human-facing `CompactIssue.message` visible collapsed and expanded; recovery procedures and diagnostics belong in expanded `detail`, and expansion preserves complete input, output, recovery evidence, and native images. Exercise actual registrations or public renderer callbacks with `pi-tool-presentation/testing`, including `issueMessageStyleProblems` for issue producers.

Whoever changes a visible state reviews it live through Rex before reporting the work done, as described in [Reviewing a surface](docs/architecture/ui-conventions.md#reviewing-a-surface); an agent that cannot open a Rex pane says so in its report, so the review is not silently skipped.

## Testing policy

Tests protect durable behavior, not implementation details or third-party assumptions. Keep coverage for domain logic, persistence, security, lifecycle, concurrency, cancellation, cleanup, and failure recovery.

Do not test:

- Bare symbol existence. Test registration only when discovery or conditional wiring can fail outside TypeScript.
- Contracts already enforced by TypeScript or schemas.
- Exact provider payloads, endpoints, headers, events, or model catalogs.
- Exact UI copy, layout, colors, icons, ANSI output, or key hints.
- Internal call order or counts without an observable behavioral consequence.

Mock owned domain boundaries, not external provider protocols. Test command handlers and UI state transitions rather than wiring or presentation. A behavior-preserving refactor should not break a test.

## Effect architecture

- The workspace uses exact Effect v4 stable versions pinned in `pnpm-workspace.yaml`.
- Use Effect v4 documentation and treat pinned declarations as authoritative when they differ. For an Effect upgrade, follow [Validation and upgrades](docs/architecture/effect-v4.md#validation-and-upgrades).
- New or migrated packages must extend `tsconfig.effect.json`; all packages must inherit the Effect language-service plugin.
- Keep Effect runners at named Pi host boundaries, scope every resource and background fiber, use Effect Schema at unknown boundaries, and model expected failures with typed tagged errors.
- Lint and the Effect language service enforce the code conventions, and their messages name the fix: namespace imports from Effect subpaths (`Arr`, `Fn`, `Num`, `Rec`, `Str`), `Class.make(...)` for Schema classes, `Effect.fn` for named `Effect.gen` wrappers, `Match`/`Predicate.isTagged` over `_tag` comparisons, Schema codecs over `JSON.parse`/`JSON.stringify`, and the runner-boundary allowlist. [Effect v4 architecture](docs/architecture/effect-v4.md#services-and-boundaries) has the call style, filtering idiom, and `pi-cosmic-core` text-scan helpers. These rules apply to tests too. Native array, string, and record methods are welcome where they read more clearly.
- An Effect diagnostic gates validation only at `error` severity, so enforced guards are errors in `tsconfig.effect.json`. Grant exceptions only at genuine boundaries, and prefer exact-file overrides to inline directives.
- Effect Schema is the workspace's one schema system for decoding unknown input, so do not import Zod, define schemas with it, or declare it as a direct workspace dependency. Third-party packages may use Zod internally through transitive dependencies. Pi tool validation uses `@earendil-works/pi-schema`. TypeBox builders/types or literal JSON Schema remain allowed for Pi 1.10’s extension parameter API.

## Verification

`pnpm architecture:check` checks workspace dependency direction. Oxlint also guards cross-package imports and testing entrypoints. See the [refactoring roadmap](docs/architecture/refactoring-roadmap.md) for the checks and architectural decisions.

Install dependencies from the repository root with `pnpm install`. Run the narrowest relevant package checks first, then the full validation gate:

```bash
pnpm --filter <package-name> check   # typecheck, Effect diagnostics, lint, format
pnpm --filter <package-name> test
pnpm validate
```

Run them before reporting a change done. The Effect diagnostics are a separate command from typecheck and lint, and `check` runs all of them. `pnpm validate` takes about two minutes, so it can run in the background; when several writers share the checkout, each runs its package checks and whoever integrates runs the gate once. TypeScript, type-aware Oxlint (`oxlint --type-aware` through `oxlint-tsgolint`), the Effect language service, and tests check safety and behavior; review checks ownership and cohesion.

Do not commit `node_modules/`, generated `dist/` output, local `.pi/` state, credentials, or generated images.

## Release safety

All workspace packages use a single synchronized version. Run `pnpm version:check` after version changes. Do not publish packages, create tags, or push release commits unless the maintainer explicitly requests it.
