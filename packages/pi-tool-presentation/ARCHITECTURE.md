# Tool Presentation architecture

The [public library](index.ts) registers nothing on import. The owning extension loads trusted settings at startup and wraps its own definitions. Only the owner registers execution. Renderer-only integrations compose public callbacks. The [rendering entrypoint](rendering.ts) exposes composition primitives to Code Previews without importing its native adapters, syntax highlighter, write hooks or diff engine.

[Replay](src/application/owned-replay.ts) captures renderer fields only and checks the public source against the owner's command before publishing. Cold rows can adopt the originating owner's renderers once. Retirement drops staged renderers and lookups; it does not transfer authority to a successor. A row animates only through the explicit scheduler supplied by its registering session. The [scheduler Layer](src/application/scheduler.ts) scopes that work to the owner's runtime.

The [settings store](src/config/store.ts) owns the existing Code Previews settings document, including the code-specific keys so edits and fallback share one schema. Theme validation reads a list of names from `@shikijs/themes`, not an engine. Code Previews supplies a session-bound settings runner while active and owns the editing UI. Other extensions can load settings with a short-lived Layer. Only appearance data crosses module instances through the process-wide presentation slot; no scheduler or runtime does.

The [testing entrypoint](testing.ts) exercises actual registrations, retained host rows and renderer callbacks. See the [presentation contract](../../docs/architecture/tool-presentation.md) for expansion, failure recovery and replay requirements.
