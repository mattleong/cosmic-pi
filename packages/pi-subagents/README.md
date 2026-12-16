# pi-subagents

Background subagents for Pi on macOS and Linux. The main agent delegates work to profile-routed agents running as local Pi processes, keeps working, and gets their reports back automatically.

## Features

- **Five profiles**, from read-only `explorer`s for code and external research to `worker`s that edit code, each routed to a model you choose.
- **Custom agents** you define in `pi-subagents.json`: named roles with their own instructions, effort, and tool lists, routed through a profile.
- **Any model Pi can run**, Claude models included through a Pi provider, with ordered fallback candidates per profile.
- **Background by default.** Reports and failures arrive automatically; the agent waits only when it needs a result.
- **Two-way supervision:** children can ask the parent questions and report progress; the parent can answer or guide them, interrupt, resume, or stop them. The main agent decides whether a subagent's question is yours to answer; one that is comes to you as an Ask User questionnaire that names the subagent, when that extension is installed, and opens in the subagent's own pane when you have it open. Subagents never question you directly.
- **Agent messaging:** any agent in the session can list, message, and read any other, including the main agent.
- **Nesting:** children can launch their own subagents, up to depth 3 with 12 direct children each by default. Each child is told how many more levels it can nest, and one at the limit doesn't get the tools to start subagents. Read-only runs can start only read-only subagents.
- **Safe parallel writes:** per writer, either share the checkout with other writers on disjoint task scopes, or work in an isolated worktree whose proposal the parent applies in one step, or reviews and tests before applying. Proposals can also be revised onto the parent's current files.
- **Workflow templates:** `/parallel-review`, `/review-loop`, and `/gather-context` prompt templates for common delegation patterns.
- **Live view:** a run tree above the editor and the shared Activity manager, where you can also rename runs.
- **Subagents in Rex panes:** inside Rex, enable `/subagents settings sessionHost rex`, then press `p` on a writer in Activity to open its live conversation beside yours. Send guidance there; closing the pane leaves the writer running. Read-only Pi runs (except CLI-only `llama.cpp` models) have native interactive sessions: press `p` to show or hide them. Closing a native session rather than hiding it ends the subagent; see [Rex panes](#rex-panes).
- **Open a subagent's session:** in Activity, `o` opens the selected run's conversation in place of yours, drawn as Pi draws its own, with its working status and footer. Type to message it, answer its question, or resume it once it has finished; `Esc` interrupts it while it works and otherwise returns to Activity, as `C-d` always does with an empty editor. Its parent is told what you said along with the run's next report.

## Install

Not published to npm; install from a [local clone](../../README.md#install). After `pnpm install`, run from the repository root:

```bash
pi install "$PWD/packages/pi-subagents"
pi install "$PWD/packages/pi-cosmic-ui"   # required for /subagents: shared Activity view
```

Requires Pi 1.10.0 or later. Subagents run on the installed Pi and its providers and need nothing extra.

## Usage

Ask for work that splits into independent pieces, and the agent launches subagents with `agent_start`. Each launch must specify a `profile` or a named `agent`, never both:

```json
{
  "agents": [
    { "task": "Map the auth entry points, tests, and regression risks.", "profile": "explorer" },
    { "task": "Review the auth changes for correctness and missing tests.", "profile": "reviewer" }
  ]
}
```

| Profile    | Context with `auto` | Writes    | Effort |
| ---------- | ------------------- | --------- | ------ |
| `explorer` | Fresh               | read-only | low    |
| `planner`  | Fork when possible  | read-only | xhigh  |
| `worker`   | Fork when possible  | writer    | high   |
| `reviewer` | Fresh               | read-only | high   |
| `oracle`   | Fork required       | read-only | high   |

All built-in routes use `auto`. A planner or worker forks only if its provider and model match the caller's and Pi can confirm the saved conversation fits; otherwise it starts fresh. Set `"context": "fork"` to require a copy of the conversation, or `"fresh"` to start clean. Unless you explicitly request a fork, write a condensed, self-contained task so the child can work without the earlier conversation. See [Per-launch context](docs/routing.md#per-launch-context).

Read-only subagents don't get Pi's `edit` and `write` tools and are told not to change files, but `bash` and other inherited tools can still write. Read-only is cooperative, not a sandbox.

| Command               | Action                                                      |
| --------------------- | ----------------------------------------------------------- |
| `/subagents`          | Open subagents in the Activity manager                      |
| `/subagents profiles` | Choose models and fallbacks for each profile                |
| `/subagents settings` | Delegation, nesting limits, writer workspace, session host  |
| `/subagents doctor`   | Check Pi, configuration, and each profile's route readiness |

### Rex panes

Closing a writer's pane ends only the view. For native read-only sessions, Rex's close ends the subagent itself. Each such pane is labelled `subagent: <name>`, so a Rex action can hide it where it would close any other pane. In `~/.config/rex/init.lua`:

```lua
local SUBAGENT_LABEL = "subagent: "
rex.action({
  name = "close_pane_or_hide_subagent",
  title = "Close Pane (Hide a Subagent's)",
  run = function(ctx)
    local view = rex.session.view({ session_id = ctx.session_id })
    for _, window in ipairs((view and view.windows) or {}) do
      for _, layer in ipairs(window.layers or {}) do
        for _, block in ipairs(layer.blocks or {}) do
          if block.block_id == ctx.block_id and (block.label or ""):sub(1, #SUBAGENT_LABEL) == SUBAGENT_LABEL then
            rex.call("session.detach_block", { session_id = ctx.session_id, block_id = ctx.block_id })
            return
          end
        end
      end
    end
    rex.client.queue("client.close")
  end,
})
rex.bind("ctrl+b>x", "close_pane_or_hide_subagent")
```

A hidden subagent keeps running, and Activity's `p` shows it again. Inside the pane, `/hide` and Pi's exit key on an empty editor (`ctrl+d`) hide it too, where they would otherwise end the subagent.

### Prompt templates

The package ships three Pi prompt templates that guide the main agent through common subagent workflows:

| Template                    | Workflow                                                                                                              |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/parallel-review [target]` | 2-3 `reviewer`s on distinct angles, then triage into fix now, optional, and rejected. Defaults to uncommitted changes |
| `/review-loop [change]`     | Implement or take a change, review it with a fresh `reviewer`, apply approved fixes, up to 3 rounds                   |
| `/gather-context [task]`    | Explorers gather code and external evidence, then ask only the questions that remain before implementing              |

### Delegation

`/subagents settings delegation <mode>` sets how much the main agent delegates:

| Mode            | Effect                                                                                                                                      |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `normal`        | Default. The main agent delegates when it pays off: independent work that can run in parallel, or material it only needs the conclusion of. |
| `encouraged`    | The main agent delegates anything beyond lookups and small edits and launches independent slices in parallel.                               |
| `orchestration` | The main agent acts as an orchestrator and delegates nearly all substantive work to subagents.                                              |

The mode only changes prompt guidance; no tools are restricted, and subagents keep their own, more restrained guidance. Session is the default scope. `global` and `project` persist for new sessions and apply after `/reload`. The footer shows the current profile set, marked `*` when this session has its own route edits, followed by the mode when it isn't `normal`.

### Tools

The main agent and Pi subagents share one `agent_*` family. `agent_start`, `agent_await`, `agent_lifecycle`, and `agent_worktree` act on agents you started and their descendants; `agent_read` and `agent_send` reach any agent in the session, the main agent and subagents at any depth:

| Tool              | Does                                                                                                                                                 |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent_start`     | Starts background subagents by profile or custom agent                                                                                               |
| `agent_await`     | Waits for runs you started and returns their reports, early when one asks you a question or another agent messages you                               |
| `agent_lifecycle` | Interrupts or stops runs you started                                                                                                                 |
| `agent_worktree`  | Reviews, tests, applies, revises, or discards a worktree writer's proposal                                                                           |
| `agent_profiles`  | Shows each profile's route and the configured custom agents                                                                                          |
| `agent_read`      | Lists every agent and its state, parent, role, model, and worktree proposal; with IDs, shows status cards and latest messages without taking reports |
| `agent_send`      | Messages one agent now: answers a question from a run you supervise, guides a running agent, wakes an idle main agent, or resumes a finished Pi run  |

Subagents also get `agent_contact_parent` to report progress, record a warning, or ask a blocking question. Warnings, such as a missing file, a credential that doesn't work, or a tool that fails silently, are also kept on this machine in `~/.pi/agent/subagents/child-warnings.json` as evidence of harness and environment problems; `/subagents doctor` summarizes the last week's ([warning record](docs/completion-delivery.md#warning-record)). Native Pi codemode supports [read-only scripting](docs/native-codemode.md) with ordinary subagents; writer launches and recovery remain main-agent decisions.

### Agent messaging

Nothing is stored for later: each send reports what happened or why it was refused. A resumed run still reports to its own parent, naming who resumed it. Messages are peer requests, never user authority. Nothing caps how often agents message each other; press Esc to stop a loop. Details are in [Agent messages](docs/completion-delivery.md#agent-messages). To message other Pi sessions, use [pi-intercom](../pi-intercom/README.md).

## Configuration

Most people configure routes in `/subagents profiles`. Saved settings live in `~/.pi/agent/pi-subagents.json` and, for trusted projects, `.pi/pi-subagents.json`. Routes are grouped into named profile sets; a missing route inherits from the lower scope and then the built-ins.

```json
{
  "version": 6,
  "defaultProfileSet": "review",
  "profileSets": {
    "review": {
      "profiles": {
        "reviewer": [
          {
            "model": "claude-bridge/claude-opus-5-5",
            "effort": "high",
            "context": "fresh",
            "writeIntent": "read-only"
          },
          {
            "model": "openai-codex/gpt-5.6-sol",
            "effort": "high",
            "context": "fresh",
            "writeIntent": "read-only"
          }
        ]
      }
    }
  },
  "nesting": { "maxDirectChildren": 12, "maxDepth": 3 },
  "writerWorkspaceMode": "shared-checkout",
  "delegation": "normal",
  "sessionHost": "headless",
  "hooks": {
    "WorktreeCreate": [{ "command": ["pnpm", "install", "--offline", "--frozen-lockfile"] }]
  }
}
```

To start a session from another saved set without changing a default, pass `--subagents-profile-set` with a set name, or `project:name` or `global:name` when both scopes have one. The session starts from that set the way the set's Use action would, and later edits stay in the session. A set that can't be used, such as a missing one, keeps the saved default with a warning, which `/subagents doctor` repeats. See [Profile sets](docs/routing.md#profile-sets).

```bash
pi --subagents-profile-set global:review
```

If a candidate is unavailable at launch, such as a model whose provider isn't signed in, the next one is tried. A run whose startup fails before its task is issued, because Pi can't run that model or effort, moves to the next candidate in the same run and says so in a warning ([startup fallback](docs/routing.md#startup-fallback)). Once its task is issued, nothing falls back: a failed run names its route's next candidate, and the parent may start a new run with that model.

`hooks` mirror Claude Code's `WorktreeCreate` and `WorktreeRemove`, but run after the engine creates an isolated tree and before it removes one rather than replacing either. A `.worktreeinclude` file at the checkout's top level names ignored local files, such as `.env`, to copy into isolated trees. See [Worktree hooks](docs/local-backends.md#worktree-hooks) and [Included files](docs/local-backends.md#included-files).

Custom agents add named roles to the same files. Each must declare a `profile`. Its instructions replace the profile guidance, and it can pin effort, context, write intent, and the Pi tools its child inherits. Launch one with `"agent": "auth-reviewer"` instead of a profile. See [Custom agents](docs/routing.md#custom-agents).

```json
{
  "version": 6,
  "agents": {
    "auth-reviewer": {
      "description": "Reviews authentication changes against the threat model.",
      "instructions": "Review only authentication code. Cite file and line for every finding.",
      "profile": "reviewer",
      "effort": "xhigh",
      "tools": { "deny": ["bash"] }
    }
  }
}
```

When you ask for a specific model, the agent can set it on one launch with `"model": { "model": "claude-bridge/claude-opus-5-5" }`. The profile still sets the role and write intent, but that launch tries only the named model: if it's unavailable the launch fails, and a failed run can't be retried onto another candidate. See [Per-launch model override](docs/routing.md#per-launch-model-override).

## How it works

The root Pi session owns the coordinator: configuration, the run tree, backends, writer pools, and completion delivery; nested Pi sessions use authenticated proxy tools. Pi children talk over an RPC bridge. Writer leases are shared across Pi processes on the same machine. Shared-checkout writers in one directory coordinate by task scope and aren't isolated from each other; worktree writers edit a private Git worktree whose changes the parent applies. No subagent runs in an OS sandbox: read-only children lack Pi's `edit` and `write` tools and are told not to change files, they never hold a writer lease, and admission refuses the writers they try to start. Stopping a run stops its subtree, and shutting down the root stops everything.

See [ARCHITECTURE.md](ARCHITECTURE.md) for ownership and lifecycle, and the docs for detail:

- [Reference](docs/reference.md): delegation, worktree review and apply, and safety notes
- [Routing](docs/routing.md), [local backends](docs/local-backends.md), and [completion delivery](docs/completion-delivery.md)
- [Settings workspace](docs/settings-workspace.md)
- [Native Pi codemode scripting](docs/native-codemode.md)
