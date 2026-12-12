# pi-directory-models

Remembers the provider, model, and thinking level you use in each working directory, and restores them when you start a new Pi session there.

## Features

- **Per-directory preferences** restored for fresh sessions and `/new`.
- **Automatic updates** whenever you change model or thinking level with `/model`, `/thinking`, model cycling, or the thinking-level keybinding.
- **One-off overrides:** `--model` or `--thinking` on the command line skips restoring for that session and isn't saved.
- **Symlink-aware:** aliases of the same directory share one preference.

## Install

Not published to npm; install from a [local clone](../../README.md#install). After `pnpm install`, run from the repository root:

```bash
pi install "$PWD/packages/pi-directory-models"
```

## Usage

Pick a model in a directory once and later fresh sessions there start with it, with a short notice such as `Using openai-codex/gpt-5.6-sol · thinking high, saved for this directory` when the restore changed anything. Resumed, forked, and reloaded sessions keep their own model. A directory without a preference records Pi's current model on its first fresh session.

- `/directory-models status` shows the canonical directory and compares its saved model and thinking level with the current session. It doesn't save or apply anything.
- `/directory-models forget` asks before deleting just that directory's saved preference. It doesn't change the running session. The next model or thinking-level change, or a fresh session without an override, saves a preference again.
- `/directory-models help` lists the commands.

`forget` won't delete an invalid or linked file, a file for another directory, or a preference that changed while you were confirming. If it changed, check `/directory-models status` before trying again.

## Configuration

Preferences are private global data, one file per directory:

```text
~/.pi/agent/pi-directory-models/<directory>--<short-hash>.json
```

```json
{
  "version": 1,
  "cwd": "/Users/example/work/cern",
  "provider": "openai-codex",
  "model": "gpt-5.6-sol",
  "thinkingLevel": "high"
}
```

You can edit these by hand; valid changes apply to the next fresh session. An invalid `thinkingLevel` still restores the saved model, keeps Pi's current thinking level, and shows a warning. `cwd` is the exact canonical path, and the hash tells apart directories with the same name.

If Pi uses a different thinking level because the model doesn't support the saved one, a warning names both levels. The saved preference stays in place until you change the model or thinking level.

## How it works

The extension resolves the canonical current directory at session start and, for fresh sessions, applies its saved preference through Pi's `setModel()`. That changes only the current session, never Pi's global default. Failures fail open: an invalid record, an unavailable model, missing authentication, or a write error leaves Pi's current model in place with a short warning that names the saved model and the next step, such as `/login <provider>` or picking another model with `/model`, which replaces the saved one. A saved model that's temporarily unavailable is kept rather than overwritten.

See [ARCHITECTURE.md](ARCHITECTURE.md) for ownership and lifecycle.
