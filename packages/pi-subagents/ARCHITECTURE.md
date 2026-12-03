# Architecture

`pi-subagents` owns session-scoped background agents running as local Pi processes on macOS and Linux, and messaging among the agents of one root session.

## Ownership and boundaries

- `extension.ts`, `application/`, and `layer.ts` register the extension and compose its Effect runtime through Cosmic Core's session-runtime slot. Root sessions own application services; nested Pi processes use authenticated proxies.
- `config/store.ts` is the configuration persistence entrypoint. `profiles/` owns route planning, custom agent resolution, and the revisioned current session working set. `domain/` holds pure routing policy.
- `run/` owns `SubagentService`: authoritative run records under one shared lock, admission and writer pools, process lifecycle, assignment transitions, completion claims, agent messaging, and immutable fleet projections. Factories receive only the capabilities they need from the service's composition root. The root session's main agent is reached through host capabilities in `boundary/host-agent-messages.ts`.
- `backend/` translates the Pi child's RPC and IPC protocol into normalized handles, controls, and events. `boundary/` owns host integration, processes, files, leases, and authenticated transport. Run orchestration never interprets native wire protocols.
- `workspace/` owns the isolated-writer artifact model and service; `boundary/git-*` owns their Git operations and worktree hooks. Run-level bindings keep parent authority and cleanup evidence; workspace operations serialize separately from ordinary run activity.
- `delegation/` owns each delegation mode's prompt guidance, applied to the root session through `boundary/host-delegation-prompt.ts`.
- `application/messages.ts` owns message renderers and who writes each custom message type the model reads; the root (`extension.ts`) and each child (`boundary/host-child.ts`) register its [origin markers](docs/completion-delivery.md#framing-and-authority) once.
- `tools/` owns public contracts, execution, and compact presentation. `settings/` owns commands and editors. `ui/` and settings rendering consume immutable projections, and Activity actions recheck activation, revision, and action availability before reaching services.
- A [Rex-hosted read-only run](docs/local-backends.md#rex-hosted-sessions) has one interactive SDK session, owned by `boundary/rex-pi-host.mjs`. Its bridge answers parent prompts from that session's own admission result, including busy steering. The root's Rex session host and relay manage the block; the backend above them is the same as for a headless child. A writer's Rex pane is a terminal for the root-owned Activity session view, not a second Pi. Writers always execute headless, so releasing a pane never releases the checkout or bypasses detached-process verification.
- `boundary/host-ask-user.ts` tells Ask User which run a root questionnaire is asked for and shows it in that run's open pane; a subagent has no questionnaire tool of its own, so [what the user is asked](docs/local-backends.md#questions-for-the-user) is the main agent's decision.
- `boundary/host-session-view.ts` opens a run's [session view](docs/completion-delivery.md#session-view) in the root's own Pi. `run/transcript.ts` shows it the conversation; `ui/session-transcript.ts` and `ui/session-view.ts` hold only rows, input, and scroll state.

## Lifecycle

Command registration, help, and completions stay eager; profile dashboard, settings, and doctor implementations load only when invoked. Each invocation captures the session-slot generation and exact host signal before loading, pins that signal for downstream handlers without freezing other host getters, and rechecks authority before calling the implementation or publishing failures. Bare `/subagents` opens Cosmic UI's Activity view, which it requires; without it the command shows a notice. Tools and historical rendering are never deferred.

One root runtime owns the descendant tree and its processes, transports, leases, and fibers. Only the current session-slot token may activate tools or publish state. On shutdown, publication is revoked, the operation scope retires so blocked work settles without publishing, and backends close leaf-first.

- Launch planning captures one profile, agent, and nesting-policy revision, and freezes the launch's route. Immediate-parent model, effort, and fork facts come from authenticated Pi snapshots owned by the parent's run record; registry, authentication, trust, and tool policy stay root-owned.
- Once service ownership begins, a profile-routed start moves on its frozen route only on a listed startup failure before its task is issued, in the same run after confirmed process cleanup, passing a writer's lease to the next candidate ([startup fallback](docs/routing.md#startup-fallback)). A failed root child names its route's next candidate, and only the parent starts another run. A per-launch model override never falls back, though a failed one names the route candidate after it. Each assignment has a monotonic epoch, so delayed events cannot change a later assignment. Reports and completion claims survive backend cleanup.
- Root settlement saves each completed report, uncut up to a hard cap, and each failure too long to preview, to the session's private report directory, then releases the full text; the run keeps a 16 KiB copy for display. That file is the report: notices, awaits, and reads hand parents its path and size. Notices and awaits also repeat a report retained whole when it fits beside their fixed blocks, and `agent_read` returns the retained copy beside the file, or whole when no file was saved ([report files](docs/completion-delivery.md#report-files)).
- Natural completion leaves descendants running. Explicit stop and runtime replacement close the tree leaf-first. Every process group the runtime spawns, from children to Git and hooks, is killed if the host exits without closing scopes, until its owner confirms the group gone ([shared process transport](docs/local-backends.md#shared-process-transport)). Cancelling a caller after ownership transfer stops only its wait; the session-scoped commit keeps cleanup responsibility.
- `/tree` and `/reload` keep the current session snapshot while replacing the runtime, and session subagent spend survives as Pi usage entries that Pi's own totals count. `/reload` and leaving the session first append pending reports and a notice naming the runs they stop, without starting a turn; `/tree` stops the runs without touching the new branch.
- Private run state lasts until eviction or runtime end, and each root session start sweeps state left by crashed sessions.

## Critical invariants

- `agent_start`, `agent_await`, `agent_lifecycle`, and `agent_worktree` take their authority from ancestry; `agent_list`, `agent_read`, and `agent_send` reach any agent in the same root tree; the caller's identity is always authenticated (never caller-supplied). An `agent_send` from any of a waiting run's ancestors, including `main`, answers its question, since a question reaches the nearest ancestor that can take it. By the same rule, only a paused or finished local Pi run's ancestors may resume it, and never while a stop of that run or an ancestor is in progress; the run still reports to its own parent ([agent messages](docs/completion-delivery.md#agent-messages)). Reading never claims or consumes a report.
- Writer admission, assignment changes, completion consumption, and cleanup evidence stay coordinated under their owning locks. Cleanup disposition is independent of task outcome, and closed scopes and uncertain lease commits are never replayed.
- Shared-checkout writers in one cwd share its writer pool and cross-process lease without file claims; they coordinate by task scope and are not isolated from each other. Another process holding the lease refuses the whole pool.
- Worktree reports are proposals, and only the root starts worktree writers; nested writers share their caller's directory. Only an explicit `apply` by the authenticated direct parent integrates one (once a root adopts an orphaned proposal, it is that proposal's parent for apply, discard, and revise), publishing exactly one revision's changed paths and refusing parent drift in them. Files the checkout's `.worktreeinclude` copies into isolated trees never enter a capture, so they never reach Git objects, revisions, or integration. Integration writes the parent's files through a scratch index, never its index. An interrupted integration stays mid-integration until discard, by its session or another root once that session ends, puts back each touched file still holding the parent's or the proposal's content; while any holds something else, discard refuses and changes nothing. Rules are in [Isolated workspace lifecycle](docs/local-backends.md#isolated-workspace-lifecycle).
- Workspace operations wait for a finished writer's process cleanup and refuse a running writer or quarantined cleanup. Destructive workspace operations run their engine work outside the run lock, in the session scope, excluding their trees and an integration's target checkout from new runs and resumes until it ends, and never remove a tree a run still holds. A session's engine operations queue on one gate before any checkout lock, so its worktree launches wait behind them. Another session's root may adopt, discard, or sweep an orphaned workspace only once its owner lease is free and it holds the original writer lease; adoption rewrites the owner atomically under the checkout's store lock.
- A child contacts its parent (progress, warnings, and blocking questions) and sends agent messages only through its run's authenticated bridge. Its report is the final message of its settled assignment, never earlier output.
- Watching a run's conversation never changes it. The session view is a screen of the root session, not a second owner: its transcript is the child's own entries and events in the child's order, and what the user types there goes through the same send, resume, and interrupt as the Activity actions. Whatever the user tells a run directly reaches its parent with the outcome it led to.
- Tools and UI read frozen projections. A terminal state or start receipt does not prove cleanup or completion. Native result contracts stay separate from bounded presentation details.
- Renderers draw the user's view only from bounded display details that each producer writes beside its model-facing content, never from that content, so agent procedures never reach the user's view ([user-visible rendering](docs/completion-delivery.md#user-visible-rendering)). Failure text with an agent procedure is split where it is written into the model's exact copy and a user copy ([compact issues](docs/completion-delivery.md#compact-issues)).
- Multi-run model output gives each run one fixed-size block, so a full batch fits by construction and every outcome an await claims is shown and delivered; `agent_read` is the detail surface. A question reaches the model whole only through its own notice ([run blocks](docs/completion-delivery.md#model-facing-run-blocks)).
- Delegation modes change only the root session's prompt guidance; they never restrict tools or reach nested children.
- Edits to the current session affect later launches. Saved-set edits never change the active working set, and Project writes recheck trust.

## Non-goals

Runs belong to one live root session, which owns their processes, authority, reports, and cleanup. Features that need a second owner are out of scope:

- **Detached runner or file-based run state.** Runs, conversations, and processes are never resumed from files; private run files are scratch state the root owns and the startup sweep reclaims. Worktree proposals are the deliberate exception: they are durable artifacts a later root may adopt, apply, discard, or revise.
- **Missions or schedules.** Work starts from a parent turn; nothing runs without a session to receive its report.
- **Watchdog reviewer.** Stall detection and the parent's own review supervise runs; a second reviewer would split the parent's authority.
- **Agent memory.** Profiles and [custom agents](docs/routing.md#custom-agents) route to a model; the parent writes each assignment, and runs carry no memory between sessions.
- **Lazy tool loader.** Tools register with the activation, and children receive the root's active tools at launch.
- **Independent pane runners.** Activity and writer panes display runs owned by the root. A writer pane cannot start a second writer or take ownership of its processes. A native read-only pane shows the original Pi session.
- **Cross-session messaging.** It belongs to [pi-intercom](../pi-intercom/ARCHITECTURE.md); pi-subagents never reaches another root.
- **Workflow scripts.** Orchestration is the parent agent's job, optionally through native codemode scripts calling the ordinary tools.

## Detailed contracts

- [Routing, admission, and launch](docs/routing.md)
- [Local backends, writer pools, workspaces, and transport](docs/local-backends.md)
- [Completion, cancellation, tool presentation, and Activity](docs/completion-delivery.md)
- [Settings workspace](docs/settings-workspace.md)
- [Native Pi codemode scripting](docs/native-codemode.md)
- [Reference and procedures](docs/reference.md)
