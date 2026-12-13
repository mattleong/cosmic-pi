# cosmic-pi

A pnpm workspace for Pi extensions.

## Packages

- [`pi-ask-user`](packages/pi-ask-user) — structured, responsive questionnaires for decisions the agent should not guess.
- [`pi-better-openai`](packages/pi-better-openai) — fast mode, Sol 6.2 ultrafast, usage visibility, reusable OpenAI UI primitives, footer polish, and OpenAI image generation.
- [`pi-background-task`](packages/pi-background-task) — session-scoped background tasks with an agent tool; `/tasks` opens them in the shared Activity view.
- [`pi-code-previews`](packages/pi-code-previews) — syntax-highlighted builtin previews and native codemode/MCP presentation.
- [`pi-tool-presentation`](packages/pi-tool-presentation) — tool and message shells, replay, and renderer testing. A shared library, not a standalone extension.
- [`pi-cosmic-core`](packages/pi-cosmic-core) — shared Effect-first runtime foundations for the extension packages.
- [`pi-directory-models`](packages/pi-directory-models) — per-directory model and thinking-level preferences for fresh Pi sessions.
- [`pi-intercom`](packages/pi-intercom) — discovery of, and messaging between, your live Pi sessions on this machine.
- [`pi-rex-btw`](packages/pi-rex-btw) — `/btw` opens a clean-context Pi side conversation in a new Rex pane that can read the live parent transcript.
- [`pi-cosmic-ui`](packages/pi-cosmic-ui) — composable, responsive shared UI elements: the footer and information area, and the Activity view for subagents and tasks.
- [`pi-subagents`](packages/pi-subagents) — session-scoped background subagents running as local Pi processes, with supervisor communication and messaging among a session's agents, and workflow prompt templates such as `/parallel-review`; `/subagents` opens them in the shared Activity view.

## Requirements

- macOS or Linux
- Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`
- pnpm 10.33.0 (declared in `packageManager`)
- Pi 1.10.0 or later for every package; tested with Pi 1.10.0

## Install

These extensions aren't published to npm, so install them from a local clone. Clone the repository, install its dependencies, and register each extension you want by its local path:

```bash
git clone https://github.com/mattleong/cosmic-pi.git
cd cosmic-pi
pnpm install
pi install "$PWD/packages/pi-ask-user"
pi install "$PWD/packages/pi-background-task"
pi install "$PWD/packages/pi-better-openai"
pi install "$PWD/packages/pi-code-previews"
pi install "$PWD/packages/pi-cosmic-ui"
pi install "$PWD/packages/pi-directory-models"
pi install "$PWD/packages/pi-intercom"
pi install "$PWD/packages/pi-rex-btw"
pi install "$PWD/packages/pi-subagents"
```

Or run `scripts/install-all.sh` to install dependencies and register every extension at once. Add `-l` to `pi install` to register an extension for the current project only. `/subagents` and `/tasks` open the Activity view from `pi-cosmic-ui`, so install it alongside `pi-subagents` or `pi-background-task`.

Pi loads local packages in place, so updating is `git pull`, then `pnpm install` if dependencies changed, then `/reload`. Pi's `git:` sources don't work for this repository: each extension is a workspace package that depends on its siblings through pnpm workspace links.

Packages with the same names on npm, such as `pi-ask-user`, `pi-subagents`, and `pi-background-task`, are unrelated projects.

Upgrading from the retired `pi-mcp`, `pi-code-mode`, or standalone `pi-mcp-previews` extensions? Follow the [manual migration guide](docs/migrations/native-mcp-codemode.md). There is intentionally no compatibility layer or automatic credential migration.

## Development

```bash
pnpm install
pnpm validate
```

The workspace uses TypeScript-Go for typechecking, Oxlint, and `@effect/tsgo` for dedicated Effect diagnostics. Regular `pnpm lint` runs the vendored [`anti-slop` rules and local regression rules](tools/oxlint/anti-slop/UPSTREAM.md) across the workspace. Pi's Jiti loader consumes every Cosmic Pi package directly from TypeScript source, so local development and published packages require no build step or generated `dist/`. The checked-in VS Code settings select the workspace TypeScript 7 native server; run `pnpm effect:diagnostics` for Effect diagnostics. See [`docs/architecture/effect-v4.md`](docs/architecture/effect-v4.md) for the Effect v4 conventions.

Run a command for one package with a filter:

```bash
pnpm --filter pi-ask-user test
pnpm --filter pi-better-openai test
pnpm --filter pi-code-previews test
pnpm --filter pi-tool-presentation test
pnpm --filter pi-cosmic-ui test
pnpm --filter pi-directory-models test
pnpm --filter pi-intercom test
pnpm --filter pi-rex-btw test
pnpm --filter pi-subagents test
```

`pnpm pack:smoke` checks packed TypeScript source and dependency resolution in a clean consumer, including Ask User without Code Previews, and Code Previews beside independently builtin-owned native MCP/codemode, real local MCP tool/resource execution, unchanged images, and confirmed fixture cleanup with isolated agent state and no provider authentication.

## Try the local packages with pi

```bash
pi -e ./packages/pi-ask-user
pi -e ./packages/pi-background-task
pi -e ./packages/pi-better-openai
pi -e ./packages/pi-code-previews
pi -e ./packages/pi-cosmic-ui
pi -e ./packages/pi-directory-models
pi -e ./packages/pi-intercom
pi -e ./packages/pi-rex-btw
pi -e ./packages/pi-subagents
```

To add a package to project-local Pi settings, use `pi install -l` with its local path instead.

## Releases

All workspace packages use the synchronized version `0.2.0`. Nothing is published yet; once releases start, the public packages publish together and private `pi-rex-btw` stays local-only. Set the next version from the repository root:

```bash
pnpm version:set 0.2.1
pnpm validate
```

Commit the synchronized version changes, create a matching tag such as `v0.2.1`, and publish a GitHub Release from that tag. [The release workflow](.github/workflows/release.yml) validates the repository, skips private packages, and publishes each public package that does not already have that version on npm.

Before the first release, configure npm trusted publishing for every public package with repository `mattleong/cosmic-pi` and workflow `release.yml`. See [releasing.md](releasing.md) for the complete release procedure, verification steps, and failure recovery.
