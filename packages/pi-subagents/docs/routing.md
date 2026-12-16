# Routing, candidate planning, and the public launch contract

Part of the [pi-subagents](../README.md) architecture documentation. See [ARCHITECTURE.md](../ARCHITECTURE.md) for ownership and invariants.

## Version-6 routing and nesting domain

Only configuration version 6 is accepted. Any other version fails activation and store writes, and documents are never rewritten automatically. Every other invalid field degrades instead of failing activation, and each leaves a path-only diagnostic in the activation log and `/subagents doctor` (diagnostics redact profile-set and agent names). Ordinary fields are ignored: an unknown root key, and an invalid `delegation`, which inherits from the next scope or the default. Safety controls fail closed, to their most restrictive setting rather than a looser inherited one:

- a `nesting` limit takes its minimum ([Nesting](#nesting-and-capacity));
- an invalid `writerWorkspaceMode` becomes `worktree`;
- an invalid `WorktreeCreate` declaration fails every tree's setup ([Worktree hooks](local-backends.md#worktree-hooks)).

### Profile sets

- Global and trusted-project documents each own up to 32 scope-local named `profileSets`, and an optional `defaultProfileSet` selects the document's active set. Global and project set names never share identity.
- Set names are 1–64 characters, start and end with a letter or number, and may otherwise contain letters, numbers, spaces, `.`, `_`, or `-`. Each set has a required `profiles` object, which may be empty.
- Resolution starts from built-ins, overlays the selected global set route by route, then the selected trusted-project set. Omitting a global default selects built-ins; omitting a project default selects the global layer.
- A malformed or missing declared default fails that scope's routes closed while leaving configuration inspection available for repair. A present-invalid route fails closed.
- `pi --subagents-profile-set <name|project:name|global:name>` starts the session from that saved set instead of the defaults, resolved like the set's Use action: a Global set over built-ins, a trusted-project set over the Global default. A bare name must be saved in only one scope; Project sets count only in a trusted project. A blank value is no flag. An invalid, missing, ambiguous, untrusted, or invalid-route set falls back to the defaults with a warning, and `/subagents doctor` reports why. Session starts, `/new`, `/resume`, `/fork`, and a `/reload` that can't restore its baseline apply the flag; `/tree` and a restored baseline keep the session's own. Subagent children never receive it.
- A complete in-memory session route overlays the persistent result with source `session`; removing it reveals the activation-time base again ([current session](settings-workspace.md#current-session)).
- Every built-in is a `parent` candidate with `auto` context and the profile's write-intent and effort defaults.

### Routes and candidates

A route is exactly `"disabled"`, one candidate, or an ordered array of 1–32 candidates. Candidate fields:

- `model`: `parent` or a canonical `provider/model` selector, including registry `@` context variants such as `cursor/gpt-5.5@1m`. Claude models run through a Pi provider, such as `claude-bridge/claude-opus-5-5`.
- `effort`: `default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
- `context`: `auto`, `fresh`, or `fork`, the candidate's setting a launch can override ([per-launch context](#per-launch-context)).
- `writeIntent`: `read-only` or `writer`.
- `openaiFastMode`: optional, default `false` (off). `true` requests OpenAI's `priority` service tier; `"ultrafast"` requests the `ultrafast` tier, only for `openai-codex/gpt-6.2-sol`. The mode belongs to the candidate, not the parent session.

Every candidate runs as a local Pi child. A candidate with any other key, such as a `runtime` from an older configuration, fails its route closed.

Selectors share one fail-closed 256-character grammar across configuration, settings, and preflight: a leading alphanumeric followed by alphanumerics or `._:/@-`.

Cross-field decoding rejects:

- priority for explicit selectors outside the `openai` and `openai-codex` providers, and ultrafast for any explicit selector other than `openai-codex/gpt-6.2-sol`. A `parent` candidate is checked against the resolved model and skipped if it cannot use the requested tier; later candidates keep their own modes;
- unknown candidate keys and malformed selectors.

### Profiles

The five profiles are `explorer`, `planner`, `worker`, `reviewer`, and `oracle`. Each launch requires a profile unless it names a custom agent, which supplies its own. The main agent chooses the profile by deliverable; the profile determines the route.

### Nesting and capacity

- The built-in `nesting` is `{ maxDirectChildren: 12, maxDepth: 3, maxActiveRuns: 16 }`. Each field is optional and merges over the scope below it. Direct children are an integer from 1 to 32, depth from 0 to 8, and `maxActiveRuns` from 1 to 64. A configured fraction is floored and a number outside the bounds clamped; a value that isn't a number takes the field's minimum, and a `nesting` value that isn't an object takes every minimum. Unknown keys are ignored.
- Policy precedence is Session, trusted Project, Global, then built-in. A start batch captures one route and policy revision.
- Admission counts active direct children and reservations for one parent, then active processes across the tree against `maxActiveRuns` (`tree_capacity`).
- Each child learns at launch how many levels it may still nest, `maxDepth` minus its own depth under the launch's policy, through `PI_SUBAGENT_NESTING_LEVELS`. Below the limit its system prompt states that number and it registers the start and management tools, with `agent_profiles` deferred as in the root. At the limit it registers only `agent_read`, `agent_send`, and `agent_contact_parent`, and its prompt carries no delegation guidance. A missing or malformed value fails closed to the limit. Admission still refuses a start past `maxDepth` with `nesting_depth_limit`, so a policy changed after launch is enforced either way.
- A read-only run can start only read-only subagents: admission refuses its writer starts with `read_only_parent_writer_not_supported`, before any writer cwd or workspace is acquired, and the result tells the run to report the needed change to its parent instead. Script-origin subtrees are refused the same way with `scripted_subtree_writer_not_supported` ([native codemode](native-codemode.md)).

Optional root `agents` declares [custom agents](#custom-agents) in global and trusted-project documents.

Optional root `delegation` follows the same precedence ([Delegation settings](settings-workspace.md#delegation-settings)). Optional root `hooks` declares `WorktreeCreate` and `WorktreeRemove` commands in global and trusted-project documents; both scopes run, global first ([Worktree hooks](local-backends.md#worktree-hooks)).

### Session usage

- Each run's usage is appended with `pi.appendUsage()` as a Pi usage entry of kind `subagent` (never sent to the model) when its assignment settles and when the runtime ends, so Pi's footer, session stats, and per-model breakdown count subagent spend beside the session's own. Each entry names the run's agent or profile and the `provider/model` it was using when the child reported the usage, so a run that switches models is charged to each. The child reports only a total cost, so the entry's cost components are estimates from the model's base catalog rates, and its total is the reported figure.
- The subagent status shows the session's known subagent cost, which includes evicted runs and earlier runtimes. `/reload`, `/tree`, and resume restore it from the `subagent` usage entries across every branch, as Pi's own totals do, because navigating back refunds nothing. A fork keeps the entries on its path.
- Usage since a run last settled is lost if Pi crashes, so the total is a lower bound.

## Custom agents

A custom agent is a named role the user declares in a configuration document's root `agents` object. It routes through one profile's configured route but replaces that profile's guidance with its own instructions. Agents live only in `pi-subagents.json`; there are no agent files, no session scope, and no settings editor.

```json
"agents": {
  "auth-reviewer": {
    "description": "Reviews authentication changes against the threat model.",
    "instructions": "Review only authentication code. Cite file and line for every finding.",
    "profile": "reviewer",
    "effort": "xhigh",
    "tools": { "deny": ["bash"] }
  }
}
```

### Declaration

- Names match `^[a-z][a-z0-9-]{0,47}$` and can't be a profile ID. A document holds at most 32 agents. A name is the agent's identity across the Global and Project documents and in launches, so a name such as `code_reviewer` fails closed instead of being rewritten to one that could match, or be shadowed by, another entry.
- `description` and `instructions` are required and nonblank. A description longer than 200 characters is cut to 200, with diagnostic `agents[i].description`, and the agent still applies. Instructions hold up to 128 KiB of UTF-8, like a task; longer ones fail the entry closed, since cutting them would change what the agent does.
- `profile` is required and selects the route. Optional `effort` (a concrete level, not `default`), `context`, and `writeIntent` override every candidate of that route, though a launch's own `context` wins over the agent's; `isolation` is the agent's writer workspace mode, so an agent with `writeIntent: "read-only"` can't set it (the entry fails closed with diagnostic `agents[i].isolation`).
- `tools: { allow?, deny? }` lists root tool names. `allow` keeps only those tools and `deny` removes tools, applied to the Pi child's inherited active-tool snapshot. The child's own `agent_*` tools, `agent_contact_parent` included, are always kept. Read-only intent wins over `allow`: a read-only run never gets `edit` or `write`, and its start entry warns when `allow` names them.
- Unknown keys are rejected. Diagnostics identify entries by position, like profile sets.

### Layering and failure

- A trusted-project entry replaces the same-named global entry wholesale; fields never merge. An untrusted project's agents are ignored.
- An entry with a valid name that fails to decode fails that name closed (`agent_invalid`) instead of revealing a lower entry. A malformed name is ignored with a diagnostic.
- An `agents` value that is not an object of at most 32 entries fails its document's agents closed. A malformed project `agents` object also hides every global agent, since it could have replaced any of them.

### Launch planning

- `agent_start` items take `agent` instead of `profile`; setting both fails with `agent_profile_conflict`, and omitting both fails with `profile_required`. Unknown names fail with `agent_unknown`.
- The start item's `agent` choices and their descriptions are generated when the root registers its tools, and the field is absent when no agents are configured. Nested Pi children accept any agent name and the root resolves it.
- Planning applies the agent's overrides to each candidate before the usual checks. They never touch the model or fast mode, the fields candidate validation checks, so every candidate stays eligible for planning.
- Tool lists filter the Pi child's inherited tools ([tool snapshot](local-backends.md#tool-snapshot-and-read-only-semantics)).
- An item's `isolation` wins over the agent's; the agent's wins over the session default. When the selected candidate is read-only, a requested `worktree` from either one fails with `isolation_requires_writer` before admission: a read-only run keeps write-capable tools, so dropping the worktree would silently remove its protection. A requested `shared-checkout` asks for nothing stronger, so the launch ignores it and starts read-only, with a launch warning in its start entry and card.
- A [model override](#per-launch-model-override) launched with an agent takes the agent's effort, context, and write intent defaults; a [per-launch context](#per-launch-context) still wins.
- The child's system prompt names the agent and carries its instructions in place of the profile guidance. Run cards, start entries, status, and the orchestration contract report `agent` alongside the routed `profile`.

## Candidate planning and host resolution

- Pure planning preserves declared order and resolves Pi model catalog and auth compatibility. The host boundary records typed skips in launch provenance and continues to the next candidate.
- The host performs bounded executable, auth, and model-effort readiness before owning a run scope, lease, or process. Once `SubagentService.start` begins, only a [startup fallback](#startup-fallback) moves on; lease, spawn, transport, control, and admission errors never fall through. There is no derived local fallback.
- Parent-model selection, fork headroom, and fork session identity come from the immediate parent, not the root. The Pi child bridge captures live native facts at each proxy call outside the public arguments; the coordinator binds them to the authenticated run record and checks the registered session before planning.
- A parent without a stable native Pi branch cannot fork; it never borrows the root transcript. Registry, authentication, project trust, and the active-tool allowlist stay root-owned.

### Startup fallback

A profile-routed launch whose startup fails before its task is issued, on a listed startup failure, continues on the frozen plan's next candidate in the same run. `run/candidate-fallback.ts` owns the rules.

- **Issued.** The task is issued when the run's assignment leaves `preparing` for `issuing`, just before the backend's start control, Pi's `prompt` RPC. Until then a child has only its launch configuration and zero-inference initialization (`get_state`), so no task side effect can exist. Any failure after it, and a stop, never falls back.
- **Candidate failures** move to the next candidate: Pi can't run the candidate's model or effort (`pi_model_not_found`, `pi_model_mismatch`, `pi_effort_unsupported`).
- **Never eligible.** A correlated request that timed out or whose send was uncertain (`*_outcome_uncertain`), unconfirmed cleanup, and request, admission, capacity, cancellation, transport, and uncoded failures end the start. The backend's own recorded failure classifies an attempt before the start error it caused.
- **Between attempts.** The failed candidate's scope closes and its processes must be confirmed gone; its private run state, such as a forked transcript copy, is reclaimed before the next candidate takes the run. A stop, runtime shutdown, or closed session ends the chain, checked before the route lookup, before the service's preflight, and at install. The host continues the same plan with the same model resolution and readiness probes, skipping candidates that fail them. The service then repeats its own preflight, and a candidate failing it is skipped the same way. Admission is rechecked under the run lock.
- **Stops.** A candidate with another write intent ends the chain, since admission and workspace ownership were decided for the first; the run names it as its next candidate. A failed route lookup or run-state reclaim also ends it. Each stop records its reason in a system warning and in the final failure.
- **One run.** The run keeps its ID, assignment, workspace, writer-pool membership, usage, and history; its scope, backend, launch, route fields, and next candidate follow the new candidate. A writer's pool membership, and with it the cross-process lease, passes to the next candidate without being released; its cleanup stays pending meanwhile, and a stop, shutdown, or the start's failure releases it. Each failed candidate joins `selection.skippedCandidates` with its code and reason, and a system warning naming every one appears in the start result, run card, notices, and `agent_read`.
- **Final failure.** The run settles once, so the start-failure hold reports it once, on the route candidate the run last tried. After a fallback or stop its error leads with the last failure, names each candidate tried, and says why fallback stopped. When no later candidate passes planning and preflight, the run lists them as skipped and names no next candidate.

### Effort

- An explicit `effort` is strict: an unsupported level skips the candidate or fails its launch.
- `default` takes the profile's reasoning level, independent of the parent's thinking level.
- Planning moves a default to the nearest level the model supports, the way Pi clamps thinking: the next higher, else the next lower. A planner's `xhigh` becomes `high` on a model without `xhigh` or `max`.

### Provenance and start details

- Selection provenance records the route source (`override` for a [model override](#per-launch-model-override)); the actual model, effort, `openaiFastMode`, and resolved context stay in the request and run view.
- Run cards keep the direct model and effort, and record each skipped candidate's model and effort as structured fields.
- Start details contain one request-ordered entry per input: the requested profile with the actual route for success, the attempted route after post-selection failure, or an explicit resolving or no-eligible-route state. They contain no cards.
- When a start admitted a run and then failed, compensation crosses the full process, backend, and writer cleanup barrier before returning. Its `admittedRun` projection reports the run ID, cleanup disposition, and the frozen route's [next candidate](#explicit-route-continuation), taken from settled facts rather than error text.
- Each start batch captures one immutable profile snapshot, so concurrent edits can't split a batch across revisions.

## Per-launch model override

A root start item's optional `model: { model, effort? }` replaces the profile's route for that launch with one candidate. It is always available to the root; there is no configuration switch. Nested children's start schema omits it.

- The profile still supplies the role guidance, write intent, and the context the launch doesn't choose itself, or a [custom agent](#custom-agents) its instructions and overrides. Fast mode is off. An omitted `effort` is `default`, resolved like a route candidate's ([Effort](#effort)).
- Before any readiness check or service ownership, the override is checked with the shared selector grammar and candidate cross-field policy. A malformed selector fails with `model_override_invalid`.
- Planning and the full host preflight then run as for any candidate. Any skip fails the launch with `model_override_unavailable`, or with its [fork failure](#per-launch-context) when the fork is what can't run; the profile's route is never tried.
- Selection provenance records route source `override`. An override that names one of the profile's route candidates, by selector and effort (or selector alone when it omits effort), freezes that route at the candidate, so a failed run still names the [next candidate](#explicit-route-continuation) after it. Any other override freezes a route of itself alone and names no further candidate.
- Start entries, run cards, and status show the requested override as `modelOverride` alongside the actual route.

## Per-launch context

An `agent_start` item can set `context` to `auto`, `fresh`, or `fork` in the root session, in codemode, or from a nested child. Omit it to keep the configured setting. A null or blank value is absent.

- Precedence is the item's `context`, then a [custom agent](#custom-agents)'s, then the route candidate's. An explicit `auto` at a higher level also overrides the lower setting. A [model override](#per-launch-model-override) follows the same context policy. Write intent and fast mode stay with the route or agent; a launch can't change them (`launch_override_not_allowed`).
- `fresh` starts without the caller's conversation. `fork` requires a copy of the caller's saved branch, even when the model differs. Use it when the child needs decisions and history a brief can't carry.
- `auto` is the built-in default for every profile. Explorer and reviewer start fresh; oracle requires a fork. Planner and worker fork only when the resolved provider and model exactly match the immediate parent's, there is a saved branch to copy, and known [fork headroom](local-backends.md#forks) confirms it fits. Otherwise they start fresh.
- When the first ready candidate uses `auto`, [startup fallback](#startup-fallback) keeps that mode even if the model changes. A fallback must be able to use it: a conflicting explicit setting is skipped, as is an automatic planner or worker fork without confirmed headroom.
- A required fork that can't be honoured doesn't silently start fresh. `fork_context_unavailable` means the caller has no saved branch to copy: an unsaved root session, or a nested caller without an owned session snapshot ([host resolution](#candidate-planning-and-host-resolution)). `fork_context_too_large` means the conversation exceeds every candidate's fork headroom. Each failure tells the model to start again with `context: "fresh"` and a self-contained task. A route with only some candidates skipped for the fork moves to the next candidate as usual, and mixed skip reasons fail with `profile_no_eligible_model`.
- Unless the launch explicitly sets `context: "fork"`, write the task as a condensed, self-contained handoff: include relevant decisions, paths, constraints, evidence, and the deliverable. Write that handoff directly in the launch; no separate summarization call is needed.
- The start result and run status record the actual `fresh` or `fork` mode, never `auto`. [Resume](#resume-admission) reopens the run's own session in the same mode without copying the caller's conversation again. A successor of an adopted worktree, launched from its recorded profile or agent, uses that route's context.

## Explicit route continuation

A launch freezes its route, the declared candidates and the one it selected, so later edits never change what a failed run reports. Only a [startup fallback](#startup-fallback) moves a run to another candidate, and only before its task is issued; resume continues the failed run's own session on the same candidate ([resume admission](#resume-admission)).

- A failed root child's run block, completion notice, and `agent_read` card name the frozen route's next candidate, `Next candidate: provider/model:effort; start a new run with that model`, or say the route has no further candidates. A start that admitted a run and then failed names it in its recovery line.
- The parent decides. A new run on that candidate is an ordinary launch with a [model override](#per-launch-model-override), its own task, and a new run ID; its planning and preflight check the candidate, which the hint doesn't. That override never falls back, but if it fails it names the route's next candidate in turn.
- Only root children get the hint, because nested start items take no model.
- Writers may have left partial side effects, and a worktree writer's workspace stays a proposal its parent applies or discards.

## Resume admission

`agent_send({ to, message })` from one of a paused, completed, failed, or stopped run's ancestors, including `main`, continues the run's own session with the message as its next assignment; the Activity manager's resume action does the same for the user.

- Paused runs resume in place. Completed, failed, and stopped runs respawn from their session file once cleanup is confirmed (`resume_cleanup_unsettled` otherwise). A run without continuation state fails with `backend_resume_unavailable`, and the recovery points to a new run.
- An explicit resume overrides an earlier stop; descendants a stop closed stay stopped. An agent message can't resume a run while a stop of that run or one of its ancestors is still in progress (`agent_unavailable`); once that stop finishes, a message resumes it like any other stopped run. Resume refuses a run whose private state was reclaimed or is being evicted, and a run with a full report-delivery backlog.
- Resuming a deterministic failure repeats it; a new run on the [next candidate](#explicit-route-continuation) is the alternative.
- A worktree writer resumes in its own worktree and reopens its review; a worktree that was integrated, discarded (including automatically), or left mid-integration refuses with `workspace_finished`.
- Respawn checks direct-child policy, including held worktree launch slots, under the admission lock. In-place paused resume keeps its slot and is allowed at capacity.
- Writer respawn recanonicalizes the cwd before taking the lock. One locked claim then validates the run, assignment, process, cwd identity, report backlog, writer conflict, capacity, and workspace binding before rollover. Refusal leaves the workspace unchanged ([binding rules](local-backends.md#binding-states-and-resume)).

## Public launch contract

`agent_start` takes one array of agents, up to the caller's direct-child limit. Its result ends with the slots the caller's direct children and the whole tree hold under the session's configured limits (`Slots: 4/12 direct · 6/16 tree`), and reports each started run's actual context. Root calls create children of the virtual depth-0 root; authenticated nested calls create children of the caller's run. Neither schema accepts an ancestry override. Each item has:

- `task`, required;
- Exactly one of `profile` or `agent` (a [custom agent](#custom-agents));
- `context`, optional: `auto`, `fresh`, or `fork`, a [per-launch context](#per-launch-context) over the route's or agent's;
- `name`, optional display text; launch cuts one longer than 80 characters, and every copy, including a worktree's recorded launch, keeps the cut name;
- `isolation`, optional and root only: `shared-checkout` or `worktree`, for writers only (profile `worker`, or an agent or route with writer intent). When the selected candidate is read-only, `worktree` fails closed with `isolation_requires_writer` and `shared-checkout` is ignored with a start-entry warning, for the item's value and a [custom agent](#launch-planning)'s alike;
- `model`, optional and root only: a [per-launch model override](#per-launch-model-override). Nested children launch on profile routes, because only the root talks to the user who asks for a model.

The schema is strict, and the service independently rejects other launch overrides, such as a top-level `effort`, `writeIntent`, or `openaiFastMode`, with `launch_override_not_allowed`. Model-facing schemas declare no `pattern` keyword, which some providers reject. Task-tool-shaped top-level fields fail with `[invalid_start_shape]` instead of being renamed.

A root writer's workspace mode is, in order: the item's `isolation`, a custom agent's `isolation`, then the session's `writerWorkspaceMode` (default `shared-checkout`). Admission records the mode. Only the root starts worktree writers: nested start items take no `isolation`, a nested writer shares its caller's checkout or worker tree, and one whose custom agent sets `isolation: "worktree"` fails with `workspace_nested_writer_unsupported` ([Mode and admission](local-backends.md#mode-and-admission)). Launch and status projections include the mode, workspace identity, actual cwd, and source cwd.

Start is always background and nonblocking. `agent_await` supports `all_finished`, the default, and `any_finished`, for up to 12 runs. `agent_lifecycle` takes `interrupt` or `stop` and up to 32 run IDs, as many as one start launches, never task or route overrides.

### Model-facing guidance

- Tool descriptions state what a tool does and its rules; parameter descriptions state formats and choices, with `profile` choices generated from the definitions; guideline bullets state when to act; tool results carry recovery steps with exact run IDs.
- A start that fails on its model route, including one with no runnable candidate (`profile_no_eligible_model`), gets a `Next:` line that points the user to `/subagents doctor` and `/subagents profiles` and forbids running `claude` or `pi` from the shell instead, which would bypass supervision and writer leases. Recovery steps live in results, not in start guidelines.
- Each rule has one owner: the main agent's peer-message rule is an `agent_send` guideline, a child's is in its system prompt; `agent_send`'s delivery rules are in its description; scripting rules are in the `subagents` codemode namespace; writer delegation for a child depends on its write intent, so its system prompt carries it, and a read-only child is told to start only read-only subagents.
- The root's delegation rule comes from its [delegation mode](settings-workspace.md#delegation-settings). Nested Pi children get a restrained rule and never get `agent_worktree`.
- In every audience the parent keeps working after launch, awaits only at a dependency or synthesis barrier, coordinates rather than edits while shared-checkout writers run, and treats worktree reports as proposals.

### Model discovery

`agent_profiles` projects every configured candidate as a structured card with `model`, `effort`, `context`, `writeIntent`, `openaiFastMode`, `status`, and `reason`. Its `context` is the configured choice, so it can say `auto` before a run starts. It also lists each custom agent with its routed profile, overrides, tool lists, and that profile's candidates after the agent's overrides, plus the agents that fail closed. A `profile` filter keeps only agents routed to that profile. Discovery is static: executable, auth, and catalog readiness are checked at launch.
