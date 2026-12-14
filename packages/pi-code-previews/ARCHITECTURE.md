# Code Previews architecture

Code Previews owns builtin and native previews, syntax highlighting, diffs, warnings and the settings panel.
[Tool Presentation](../pi-tool-presentation/ARCHITECTURE.md) owns the cooperative shell and its settings store. Pi owns native execution, tool discovery/activation, MCP connections,
permissions, and result storage. The module map is descriptive; renderer ownership and evidence
preservation are the constraints a refactor must retain.

## Ownership and boundaries

| Area                                                                                                                                                 | Responsibility                                                                  |
| ---------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [Application](src/application/lifecycle.ts) and [Layer](src/layer.ts)                                                                                | Session runtime, trusted startup, presentation readiness, replacement, shutdown |
| [Renderer resolver](src/application/tool-renderers.ts) and [admission](src/tools/preview-admission.ts)                                               | Exact public-source admission and renderer-only composition                     |
| [Replay bridge](../pi-tool-presentation/src/application/owned-replay.ts) and [retained row](../pi-tool-presentation/src/application/renderer-row.ts) | Historical rows and originating-owner readiness/appearance                      |
| [Configuration store](../pi-tool-presentation/src/config/store.ts)                                                                                   | Settings persistence and atomic publication across runtime instances            |
| [Syntax](src/syntax/) and [write](src/write/)                                                                                                        | Scoped highlighter acquisition and actual before-write evidence                 |
| [Preview shell](../pi-tool-presentation/src/preview/) and [tool projectors](src/tools/)                                                              | Synchronous rendering, semantic summaries, bounded evidence, fallback           |
| [Third-party registry](src/third-party/registry.ts)                                                                                                  | Explicit, independently admitted external renderer adapters                     |

The Pi manifest loads [the extension entry](src/extension.ts). The package root and its subpaths are
library entrypoints for cooperating extensions and must not import the extension implementation:
Pi gives each extension its own module instances, so every consumer evaluates whatever they import.
Public APIs and integration examples live in [extension authors](docs/extension-authors.md).
The [reference](docs/reference.md) documents user settings; the
[tool presentation standard](../../docs/architecture/tool-presentation.md) owns shell/issue policy.

## Host ownership and replay

The extension installs one public `pi.registerToolRenderer` resolver at factory time. It reads only
public renderer callbacks from `next()` and admits native tools through exact public source metadata.
A matching name is insufficient; ambiguous metadata declines. Historical MCP aliases require an
independently proven native manager. The `tool_search` source path is `builtin:tool-search`, which
intentionally differs from its tool name. Unsupported tools fall through unchanged.

The resolver must not compose native factories, replace `/mcp`, register execution definitions,
or alter tool selection. The sole execution exception is
[write's before-write hook](src/tools/renderers/registration.ts): it captures real evidence while
preserving Pi's mutation queue, direct-write behavior, and activation. An inactive hook delegates
natively without recording a snapshot. Attempted ownership and successful installation remain distinct
so a host refresh failure after registration can be retried without taking over a foreign tool.
The [write boundary note](docs/host-write.md) explains its queue and cancellation handoff.

Session startup loads trusted settings before publishing a presentation owner and its scheduler.
Readiness belongs to that originating owner. Cold historical rows can adopt its first-ready appearance
and reconstruct complete arguments/results, but cannot execute a tool, load settings, schedule
animation, or request deferred computation or syntax resources. Deactivation revokes capabilities immediately; runtime disposal
awaits scoped scheduler work. Syntax initialization can fall back to plain text without taking down
presentation.

Deferred and lazily created previews (diffs, full-file reads, and expanded grep output) capture their
originating capability and display limits. If that owner retires before computation or first draw,
they render retained evidence as plain text without scheduling work, requesting syntax resources, or
invalidating the previous host. Deferred previews run one at a time, each after yielding to the
event loop, so a burst of them cannot block input or frames.

Cooperating extensions retain their own executable registrations. They install
`registerCodePreviewReplay` at factory time, wrap through its `shell` after settings load, publish
only after successful registration, finish pending startup on settlement, and retire on shutdown.
`withCodePreviewShell` preserves an owned execution definition; `withCodePreviewRenderers` handles
renderer-only composition. Shell mode, collapsed style, timing, and icon policy are captured when wrapping. Their custom
messages render through the [message shell](../pi-tool-presentation/src/preview/message-shell.ts), which reuses the tool-row
frames under the owner's loaded settings and never executes anything or acquires resources. Pi
toggles a tool row on a left click in fullscreen mode but not a custom message, so the shell does:
the click holds for that message, across Pi's rebuilds of its component, until Pi's own expansion
changes.

The same owners answer [renderer lookups](../pi-tool-presentation/src/application/renderer-lookup.ts) on `pi.events`, for a
surface that draws another conversation's tool calls: the extension for the tools it previews, once
its owner is ready, and each replay bridge for the current activation’s published tools. A replacement on `/tree` revokes the old live lookup independently of one-shot history. An answer is the renderers
alone; a retired owner, a foreign tool under an owned name, and a third-party adapter stay silent.

Third-party support stays behind the isolated registry, with exact package/source/name admission.
Adapters never import providers, inspect executions, change activation, or read stored artifacts.
They preserve downstream components and append full raw evidence because an external renderer may
truncate its own expanded content. See [adapter maintenance](docs/third-party-renderers.md).

## Settings and state

The configuration store is the persistence entrypoint; pre-session access uses a short-lived boundary
runtime. A process-local coordinator serializes operations across independently built Layers and module copies. Only
successful work advances publication authority. Atomic document modification, private replacement,
and settings projection publication commit together; flush is a global barrier. Permits are not
granted in admission order, so edits are ordered per key: an overtaken save still applies keys no
later admission published and otherwise fails as superseded rather than reporting success. An
overtaken save publishes against the newest publication's project context, never its own older one.
The panel stays silent when its own later change superseded an edit; scripted apply reports it.
Whenever one of its saves settles, the panel rebases its draft on the published settings plus its
still-pending edits, and an explicit selection always saves its setting, even if the draft agrees.

Settings resolution ignores untrusted projects, preserves valid sibling fields after malformed input,
and reports ignored files/invalid fields. Raw reads overlap inside the coordinator's operation permit;
decoding, inherited fallback, and diagnostics still resolve global, trusted project, then flat overrides.
No settings snapshot is cached across extensions. Saves modify only known edited overrides in the latest
locked document, preserving unrelated fields and publishing its resolved values. Reset removes known
overrides. Failed UI edits cannot undo later successful edits. Save follow-up retains its invoking
session's authority; retirement prevents panel updates, notifications, or replacement-session syntax
initialization. Syntax initialization failure cannot roll back a committed theme. Command descriptors
remain eager; settings panel code loads only when opening the panel or applying an assignment.
Invocations retain their originating authority and exact abort signal across that import and recheck
both before mounting or saving. The same guard suppresses late surface actions, syntax follow-up,
and command notifications even if Pi clears or replaces the live context's signal.

Syntax and write services own resources and authoritative state; renderers consume synchronous
projections. Theme/language admission uses Shiki's metadata-only public entrypoints. The asynchronous
highlighter acquisition boundary imports the full implementation on demand, retaining its Oniguruma
engine. Cancellation during import prevents creation; cancellation during creation disposes late results.
The syntax ingress serializes grammar requests and discards pending invalidations on shutdown. A theme switch interrupts the previous generation’s wait and skips its queued requests so a slow grammar cannot block the new theme.
Theme replacement needn't wait on an old grammar load: the adapter defers disposal of that
highlighter until the load settles, and its result can't update the new generation.
Speculative initialization runs only in TUI sessions. Historical/export rendering in every mode retains
the same owned demand-driven ingress and synchronous plain-text fallback while acquisition is pending.
Bounded, scoped syntax requests remember failed grammars/themes for the session rather
than retrying on every draw. Arguments that are still streaming render as plain text and stay out of
the shared highlight cache. A row streams only after its arguments change between draws, before
they are complete, execution starts, or a result settles. Pi never marks replayed arguments
complete, so a replayed row's first draw, even one without a saved result, still highlights.
Ownership tokens prevent late cleanup from clearing newer caches or write evidence. Renderer-local
caches, frame state, and component state may be mutable; they are presentation state, not a second
owner of execution or session resources.

A running row's redraw timer uses its originating owner's scheduler and stops on settlement,
retirement, or runtime disposal. Only rows that draw time-based frames redraw every spinner frame:
compact rows, whose status glyph animates, and shells that declare `animateProgress`. Other preview
rows redraw only when their whole-second elapsed label changes, starting when it first appears.
A renderer that draws time-based frames must therefore set `animateProgress` unless it runs its
own invalidation ticker.

## Evidence and failure behavior

Unknown host values are decoded at their boundary before projection. Native dispatch/result evidence
is bounded and conservative: missing coverage is uncertainty, non-error delivery is not proof of
domain success, and unknown write history is not proof of a new file. Codemode's parsed discovery
hints describe source intent, separately from observed native dispatch. Rendering never reads saved
output or spill files.

The shell preserves exact arguments, full output/recovery text, and native images through expansion.
A collapsed compact row, tool or message, draws only its heading and problem lines; the shell
enforces this rather than trusting producers, keeps codemode's call tree visible after execution, and lifts
failures from other hidden trees into problem lines.
Original and content-only slots keep independent caches. A failed callback falls back to raw evidence
without replaying that callback. Long-lived components retain the state they need, not a render
context whose previous-component pointer would retain earlier rows. Pi continues to own images and
transcript separators. Issues use the shared human message plus expanded diagnostic detail in both
appearance modes.

## Verification

[Lifecycle](tests/application/lifecycle.test.ts),
[renderer replay](tests/application/renderer-replay.test.ts),
[owned replay replacement](tests/application/owned-replay-replacement-sdk.test.ts), and
[settings concurrency](../pi-tool-presentation/tests/config/service.test.ts) tests protect ownership and cleanup.
[Write execution](tests/write/preview-execution.test.ts) and
[native codemode SDK](tests/application/native-codemode-sdk.test.ts),
[tool-search SDK](tests/application/native-tool-search-sdk.test.ts), and
[MCP SDK](tests/application/native-mcp-sdk.test.ts) tests check the real host boundary.
Use `pi-tool-presentation/testing` for presentation behavior and
[live review through Rex](../../docs/architecture/ui-conventions.md#reviewing-a-surface) for visual
review; neither presentation rendering nor replay should execute a tool.
