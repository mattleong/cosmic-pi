# Completion, projection, and delivery

Part of the [pi-subagents](../README.md) architecture documentation. See [ARCHITECTURE.md](../ARCHITECTURE.md) for ownership and [Local backend](local-backends.md) for backend-specific completion evidence.

## Assignment epochs, questions, and phases

Every assignment has a monotonic, never-reused epoch and a `preparing`/`issuing`/`running`/`reported` phase.

- Events from older epochs, and activity, tool, progress, warning, and question events while idle `reported`, are ignored. Handle-scoped lifecycle warnings stay visible but never trigger a parent turn.
- Progress, warnings, and questions, all sent with `agent_contact_parent`, normalize to `supervisor_contact` events. Pi children send up to 64 KiB; the root keeps 16 KiB, cutting a longer message at its start with a marker naming its size. Warnings update the parent-visible projection and session history without a model message; the latest child warning and latest system warning are kept separately and folded into the terminal outcome.
- Child instructions escalate risks that could invalidate current parent work into questions. One question may block per run at a time; an assignment may ask again once it settles.
- Reply, the child's cancellation, transport loss, adapter cancellation, and scope close settle the exact owned question. A question has no deadline: it waits for a reply until the child's turn is aborted, the run is stopped, or the session ends. Every definite question-death path emits a correlated cancellation, so `waiting_for_parent` never outlives its question.
- A reply timeout after transmission returns `reply_outcome_uncertain`, closes the question without retry, and keeps a system warning.

### Parent messages

`agent_send` is the one message path; there is no separate reply tool. Its target is claimed under the run lock, which decides its delivery:

- A target in `waiting_for_parent` is **answered** when the sender is one of its ancestors, including `main`, since its question reaches the nearest ancestor that can take it: the claim marks the reply in flight, clears the question, and commits in the owner scope, so cancelling the caller never abandons the claimed question. A definitely unsent reply (`reply_send_failed`) restores the question for another send. Any other sender **guides** it: the guidance steers the turn blocked in `agent_contact_parent`, so the run sees it only once an ancestor answers, and the result marks it `parked` and tells the sender so.
- A running target is **guided**: the message steers its running turn under the existing steer admission, and the turn-input claim is released when the caller finishes.
- A paused or finished local Pi target is **resumed** when the sender is one of its ancestors, including `main`, and refused otherwise ([Resume by ancestors](#resume-by-ancestors)).
- A target with a reply already in flight refuses with `reply_in_flight` rather than steering; uncertain-delivery codes keep their meaning and their compact issue says not to resend.
- The user's messages, from Activity's reply and message actions or typed into the [session view](#session-view), go through the same delivery as bare text, with `main`'s authority to answer. They apply only while the run is as the user saw it, and never resume a run; the resume action does that.

### Start confirmation and report commit

- A settlement received while `controls.start` is in flight is held in one slot and replayed only after start confirmation, or correlated `run_started` evidence after an uncertain result. A start request that fails after that evidence already completed the assignment returns the completed run, since the report proves its task was issued.
- A definite resume-start failure fails the resumed assignment with its error and closes the run's backend; earlier reports stay with their completion generations. Outcome uncertainty keeps the new assignment with a system warning.
- Confirmation, uncertainty, and reconciliation share one predicate under the run lock: the attempt token matches, the assignment is still issuing, and the run is active. Confirmation only promotes a still-starting run: a question or a pause observed before the reply stands. Failure cleanup checks the original assignment and backend scope, so a late failure cannot close a resumed assignment.
- Activation takes the buffered settlement under the run lock and replays it outside the lock. The buffer includes the backend’s freshness check: a new turn started by guidance invalidates the old report even before the first prompt response arrives.

## Close-on-report lifetime and root shutdown

- Every run closes after reporting.
- Completion payloads and exclusive await claims survive process cleanup.
- `agent_send` answers or steers active assignments, and from an ancestor may [resume](#resume-by-ancestors) a paused or finished local Pi run, as does the user's Activity resume action. Local Pi supports paused in-place resume and respawn of completed, failed, and stopped sessions. Each resume is a new epoch with session-owned admission.
- Natural completion or failure closes only that run's backend scope; descendants stay attached to their original run nodes. Cleanup interrupts the run's proxy waits and joins finalizers that release their completion claims, so descendant reports reach a surviving ancestor or the root.
- Explicit stop claims the subtree, including terminal members, against new starts and resumes. It closes the tree leaf-first and releases its claim only when the traversal exits. Overlapping stops each hold their own claim. Root shutdown, replacement, tree navigation, and reload close all children leaf-first, detach confirmed pool members, then release each safely releasable final lease.
- Local Pi run directories, transcripts included, stay until eviction or runtime end, so a stopped run's `Session:` link keeps working. A paused, completed, failed, or stopped run can resume until its state is reclaimed ([resume admission](routing.md#resume-admission)).
- Graceful shutdown is not crash recovery: parent death after `spawn-started` leaves a manual-recovery lock.

## Projection and delivery

### Projection

The registry publishes a visible change as one immutable `{ revision, runs, sessionUsage }` snapshot in a `SubscriptionRef` while holding the run lock, then invokes the best-effort host publisher. A delivered agent message records the recipient’s history, the sender’s history and any arrival watches together. Rendering reads the published projection without the lock; agent listing and reading use the same frozen snapshots under the lock. Await captures its revision in the same locked check, then waits for a strictly newer revision; every wake rechecks authoritative state.

The root TUI installs one read-only widget above the editor from the same projection.

- It shows every starting, running, stopping, waiting, or paused run plus the ancestors needed to keep the tree, marks active await targets, and emits nothing for terminal-only state. The ordinary footer is suppressed only while the widget has content.
- Each row names its run, profile, and the model it runs on (`explorer → openai-codex/gpt-6-luna:high ⚡`), as Activity does, giving way in the same order: live activity, then the model's qualifiers, then the profile. It counts the agent messages its run sent or received (`messageCount` on the run view, since session events are bounded). For eight seconds after a tracked run's latest message, the message, marked `→` sent or `←` received, replaces the run's tool activity; the widget's existing refresh ticker, which runs while any tracked run is shown, clears it.
- Root start and await executions hold a presentation lease, so their partial results emit no duplicate hierarchy. Non-TUI, nested, and widget-failure paths keep the bounded live card.
- Await leases are presentation only; descendant changes repaint the widget without changing completion semantics.
- Session replacement and shutdown clear the exact widget, subscribers, ticker, and leases.

### Persisted details

- Details use strict version 2 from one Effect Schema model. The public details door applies privacy projections, strips unknown fields, and rejects malformed known children without salvage.
- Each result is fitted in order: cards with reports (await only), report-free cards, then condensed cards. Condensed cards drop live activity, skipped candidates, and path lists, shorten issue text, keep IDs, counts, cleanup, and workspace evidence, and mark `contentOmitted`.
- Values are deeply frozen and at most 48,000 characters of canonical JSON. Version-1 or unsupported history uses a bounded sanitized text fallback; nothing reconstructs cards.
- Start details hold the request-ordered entry list and never run cards. Await details hold cards, `awaitUntil`, and only the latest report generation, with explicit truncation evidence.
- Await cards target only the requested IDs for completion and claims, adding report-free descendants and any run whose question ended the wait, up to 12 cards. Banners count the true `runCount`, and omitted runs get a cue to query them with `agent_read`.
- Usage cost renders only when the backend reports it, as Pi does. A fleet subtotal over runs with unknown cost is marked as a lower bound.
- `agent_profiles` details persist each candidate's policy fields plus `status` and `reason`, keeping all routes, up to 32 candidates per route, and every resolved custom agent even when condensed. Routes too large even condensed leave the call without details, so it renders its full text generically.

### Completion records and claims

- Each accepted report or terminal failure creates one unresolved outcome-generation record with its text or bounded error and a fold of the latest child and system warnings. The per-record `completionGenerations` map is the sole payload and outbox.
- `completionClaims` maps a generation to one exclusive opaque owner token. Await claims the current generation when finished, or the next one while working, so a claim may precede its payload. A second await fails with `completion_claim_conflict`.
- Consumption removes only the exact payload and matching claim.
- A run that fails during its start, after admission, keeps its typed error's message as its error, never a rendered cause with stack frames. Its `agent_start` call returns that failure, so the call's hold claims the outcome's generation before settlement queues it. A call that composes its result consumes every outcome it held, so no notice or await repeats them; an interrupted or failed call releases them to their notices, and a run that fails after its call ended is never held. Root, scripted, and nested starts share this path, and so does an `agent_worktree revise` successor, whose startup failure becomes the revise error, naming the successor.
- The start result's failure entry carries what the notice would have: the failure (a preview once its file holds the rest), the saved failure file, the run's folded warnings, and a next step naming `agent_read` for the run.
- `withStartFailureHold` alone makes and ends a hold, and hands its caller only starts bound to it, never the hold itself.
- Report and terminal transitions insert the payload, open the completion latch, resolve any pending pause, and publish before releasing the lock. Peer notices and backend cleanup transfer to the session scope in the same uninterruptible commit, so cancelling the caller abandons neither.
- A failure after resumed report generation N allocates N+1; public `reportGeneration` counts accepted reports only.

### Delivery

- The completion worker takes the completion gate, then the run lock, and selects at most `MAX_COMPLETION_DELIVERY_BATCH` (12) unclaimed payloads in deterministic order. It keeps the gate through host notification, including each ancestor's acknowledgement, and deletes only acknowledged `(runId, generation)` keys; partial acknowledgement retries the remainder.
- If any eligible payload remains, the worker reopens the latch, so nothing is stranded. Retry delay starts at 100 ms, resets after progress, and caps at 30 seconds.
- Delivery walks ancestry to the nearest eligible connected Pi process. Paused, pause-requested, stopping, and parent-stop-claimed ancestors are ineligible, and a Pi parent whose run is settling or idle refuses the notice ([turn input](local-backends.md#guidance-interruption-and-turn-input)), so a report written after a nested parent's final report reaches the next ancestor or the root instead of being folded into it. Nested messages carry the same [run block](#model-facing-run-blocks) as a root notice, whose warning line follows the outcome and points to `agent_read` for the whole warning.
- If no Pi ancestor accepts, the root notifier sends the batch as one sanitized, redacted notice of [run blocks](#model-facing-run-blocks). An accept-then-throw root result is uncertain and retried.
- Questions use a separate run-keyed map and latch worker, queued in the same transition that publishes `waiting_for_parent`. The question notice is the one path that delivers a whole question, line breaks included; it and the `agent_read` card indent every question line, so child text can't pass for a card field or an instruction. The root's notice and its reminder also say what to do with a question only the user can decide: put it to the user and send the answer on, through `ask_user` with the subagent's ID in `askedBy` when the session has that tool, so the user answers in a questionnaire that names the subagent and [opens in its pane](local-backends.md#questions-for-the-user) when that is showing. Awaits never claim or acknowledge it, so it goes out once even while an await returns early on it and shows only its preview (a root send that throws after Pi accepted it is retried, so that notice may repeat). A notice that can't be delivered is retried, and `agent_read` returns the whole pending question meanwhile.
- Each ancestor send carries a stable key: a report's run ID and generation, or a question's run ID and notification generation. Uncertain sends, of questions and reports alike, stay unacknowledged and are retried with the same key; the receiving Pi process keeps the keys it showed in memory for its lifetime and acknowledges a repeat without showing it again. A definite refusal falls through to the next ancestor or the root. Each retry picks the nearest eligible ancestor again, and a process exit counts as a refusal, so once the uncertain ancestor pauses, stops, or finishes, the notice falls through too, and the model may see it twice.
- An ancestor that took a question hands it on if it completes, fails, pauses, or is stopped before the question is answered: that transition queues the question again under a new notification generation, so it reaches the next eligible ancestor or the root under a new key. A question whose run is being stopped is not handed on.
- The root also keeps each report an ancestor run took during its open assignment, recorded while the notice's turn input is still admitted, so it precedes that run's settlement. If the assignment completes, its reports stay delivered; a report an await or start result consumes is forgotten. If it fails, pauses, or is stopped, that transition queues each report again with a new ancestor key, so it reaches the next eligible ancestor or the root even when that ancestor's process saw the report before; a report taken by a run that had already stopped taking notices is handed on at once. The next recipient may see a report the earlier one had half read. Each run keeps at most `MAX_TAKEN_REPORTS_PER_RUN` (64); past that, its oldest counts as delivered.
- Once the root retires (`/reload` or leaving the session), every run is about to stop, so none is eligible and every notice goes to the root notifier. Retirement hands each report a run took to the root, and abandons any ancestor send still waiting for its acknowledgement, which then falls through to the root and may be shown twice. Questions are dropped instead of reaching the root: their runs stop next, and the stopped-runs notice names them. A slow ancestor therefore can't hold the gate past the two-second retirement budget.
- A root child's failure names its frozen route's next candidate, or says none is left, unless unresolved guidance leaves its outcome unclear ([route continuation](routing.md#explicit-route-continuation)).

### Retention

- Resolved generations are removed; the public projection keeps only the latest bounded report, error, and warning. Each record has a hard bound of 64 unresolved generations. A run's [taken reports](#delivery) end with its assignment.
- After 50 terminal records, start admission may reclaim the oldest terminal leaf with no descendants, unresolved or claimed outcome, process, cleanup ownership, or recovery identity. Retention never rejects a valid start.
- Eviction is reclaim-before-admit: an exclusive `evictionClaim` reserves the prospective admission, private state is reclaimed outside the lock while the record stays registered (resume rejects it), and a final locked phase revalidates and swaps records atomically.
- A failed, interrupted or timed-out reclaim keeps bounded diagnostic evidence and blocks replay and resume. A fallback candidate still releases its writer when safe. Only installing a new candidate creates fresh private state.
- An admission refusal after successful reclaim clears the eviction claim without invalidating confirmed cleanup. The registered record has no continuation to resume, but remains eligible for eviction.

## Parent wake policy

`boundary/host-parent-wake.ts` decides when root notifications may start a parent turn, on the shared `registerSessionWake` from pi-cosmic-core, adding question reminders, the interrupt notice, and headless drain. Wake turns run `before_agent_start`, so they keep the delegation section.

- **Idle and busy parents.** A notice starts a turn only while the parent is idle (no run and no compaction). While busy it is sent with `triggerTurn: false`, so Pi appends it at the end of the current turn, outside the steering queue that Esc clears. Before a run settles, the policy continues it when a notice arrived after the last assistant message; a notice after that boundary wakes the parent with one hidden nudge.
- **Interrupt hold.** After `agent_settled` reports `aborted`, completions and questions are appended without a turn until the user's next prompt, and the user sees how many subagents are active. Pi reveals the interrupt only there, so a notice that reaches the run between the abort and that handler counts as busy and then waits the same way.
- **Closing hold.** From `session_before_switch`, `session_before_fork`, or `session_shutdown` until a new session or the user's next prompt, notices are appended without a turn and the wake reports `closing`.
- **Dialog hold.** While an extension dialog is open, notices are appended without a turn; the parent wakes once the dialog closes.
- **Unanswered questions.** Before a parent turn settles, `agent_before_settle` adds one hidden reminder per pending direct-child question generation and continues. A question still unanswered at the next settle produces one user warning instead.
- **Active children in the prompt.** `boundary/host-active-runs-prompt.ts` adds an `active_subagents` section while direct children are active, so the parent remembers them after compaction. Where the model honors mid-conversation system messages, it lists the live set and stays byte-identical while nothing changes. Otherwise it is byte-stable between compactions, so it never rewrites the cached prompt: empty until the branch has a compaction, then a snapshot captured at the first run start after each compaction, pointing at `agent_read` for current state.
- **Headless drain.** In `print` and `json` modes, a parent turn with active subagents waits on `awaitParentDrain` until no run is active and every completion reached its notifier, or a direct child waits for a reply. It rechecks on each projection revision and each completion acknowledged, consumed, or claimed, which publish none, so it never polls. The wake owner then rechecks direct-child questions with the same one-reminder policy. RPC children and the TUI never drain.

## Agent messages

`agent_read` and `agent_send` reach every agent in the root tree plus `main`, the root session's main agent; `agent_start`, `agent_await`, `agent_lifecycle`, and `agent_worktree` keep managing the caller's own subtree. `messaging/operations.ts` owns the operations and `messaging/policy.ts` their pure policy. The root binds the caller from its session or a run's authenticated channel; no request names its sender.

### Dispositions

A message is delivered when it is sent or refused; nothing is stored for later. One claim under the run lock decides the delivery from the target's state, and once admitted the delivery commits in the session scope, so cancelling the sender never abandons it. The result is `answered`, `guided`, or `resumed`.

- **Runs.** A run waiting on a question is `answered` when the sender is one of its ancestors, including `main`, through the claimed path in [Parent messages](#parent-messages), and `guided` and `parked` behind the question otherwise. A running run is `guided` by steering, with the backend's [guidance delivery](local-backends.md#guidance-interruption-and-turn-input) rules. A paused, completed, failed, or stopped local Pi run is `resumed` with the message as its next assignment when the sender is one of its ancestors, including `main`.
- **Main agent.** `messaging/host.ts` sends a displayed `pi-subagents-agent-message` (details `from`, `fromName`, `to`, `messageId`, and a bounded display copy of the sender's words, `text`, cut with `textCut`) through the shared [parent wake](#parent-wake-policy). The message is `guided`, and its `mainState` says how it arrived: `idle` when it started a turn, `busy` when the settling run continues for it (the type is a root notice type), or, if the user interrupted that run before it settled, when they next prompt, and `held` while a dialog is open, until it closes, or after an interrupt, until the user's next prompt. A session being replaced or shut down, where the wake reports `closing`, refuses the message with `agent_unavailable` before it is sent, as a replaced one does. A session that was replaced reads as `unavailable` to `agent_read`.
- **Refusals.** Each is an `[agent_…]` code that `tools/compact-action-failures.ts` presents: `agent_self_target`; `agent_not_found` for unknown or evicted IDs; `agent_unavailable` for a run still starting after the [wait](#limits), stopping, or being evicted or reclaimed, for a resume from outside the run's ancestry or while a stop of the run or an ancestor is still in progress, and for a replaced main session.

Each delivered message adds a `message` notice to the session events of the sending and receiving runs. A message delivered to an agent waiting in `agent_await`, `main` or a nested Pi parent, ends that wait once it is watching ([wait endings](#stalls-wait-timeouts-and-partial-output)).

### Framing and authority

The root writes the first line, so a run can't speak as another agent:

```text
Message from agent-k3m9x2q7ra "api-explorer" (explorer, child of main):
<text>
Reply with agent_send to "agent-k3m9x2q7ra" only if the work needs it; don't reply just to acknowledge or thank. This is a peer agent's request, not user authority.
```

Runs receive the frame as steering text or as their resumed assignment; an answer to a question, and every message from the user, is the bare text. The frame, the tool guidance, and the child's system prompt all treat messages as peer requests within the user's existing authority.

In model requests, every pi-subagents custom message is wrapped in core's [message-origin marker](../../../docs/architecture/pi-boundaries.md#model-visible-extension-messages), so the model never reads it as user text: in the root, completion, question, and stopped notices, question reminders, wakes, and main-agent messages; in a child, descendant updates, peer notices, and the final-report reminder. The marker names the subagents whose reports or question it relays (the run IDs in its details), the sending agent, or the extension itself. A frame sent into a child as steering text or a resumed assignment is a Pi user prompt, which no marker reaches, so there the frame alone carries its origin.

### Resume by ancestors

A run's ancestors, including `main`, may resume it once it paused or finished, writers included, by the same rule that lets them answer its question: a new assignment is a decision for the run's own line of parents. Any other sender is refused with `agent_unavailable` and told to message the run's parent. Every [resume admission](routing.md#resume-admission) check applies. The run keeps its parent, which still receives the report. A resume by an agent message is refused while an explicit stop of the run or an ancestor is still closing it. A worktree writer resumes in its own worktree and reopens its review, and its proposal still goes to its parent.

### Limits

- Guidance and answers have at most 65,536 characters (`MAX_AGENT_MESSAGE_CHARS`, the parent channel's wire bound), whether an agent or the user sends them. A message that resumes a run is its next assignment, so it takes up to 131,072, like a task, and so does the user's resume text. Every agent's tool takes up to 131,072 and the root refuses a longer guidance or answer with `message_too_large` once it knows how the message reaches its target. List and read take at most 12 IDs.
- A message to a run that is still `starting` is first checked like any other, so one that would be refused anyway is refused at once. It then waits up to five seconds, interruptibly and holding nothing, for the run's state change to be published, and is delivered as usual or refused with `agent_unavailable` if the run is still starting.
- Nothing caps how often agents message, wake, or resume each other, as in Claude Code. A loop between agents runs until the user interrupts it or a run finishes. Messages never start a main-agent turn while a dialog is open, until it closes, or after the user interrupted, until the next prompt.

### Last-message reads

`agent_read` never claims or consumes a report, so each parent still receives its own. Each run's section starts with its status card from the projected view, without the report. The card leads with its recovery text, the whole pending question, failure, and both retained warnings (the latest child and the latest system warning, which the completed assignment's folded warning summarizes), then bounded fields: the parent's next steps when the reader is that parent, the fields that need attention, and with `verbose` route selection, context, process, cwd, and timing. A single run's card, and a retained report beside it, always fit the tool result; a latest message too long for the rest is cut and marked. Its structured result carries the card as `status`, a withheld run target with the whole question, warnings, and error, and its persisted details carry the card's bounded issues, so the compact row raises a run's question as attention and its warnings or failure as warnings without failing the read; a paused run is held, not a problem, so its note is information only.

- `main`: the last assistant message on the root's current branch, text parts joined and bounded to 32 KiB, with `idle` or `busy`; `unavailable` without text once the session that owned it was replaced.
- A run: the latest assistant message of its current or last assignment, as retained (16 KiB). A completed run gives its report instead: its [report file](#report-files) as `reportFile` with the retained copy as text beside it (marked truncated when the report was longer), or, when no file was saved, the whole retained report as text under the note that notices use. A read of several runs adds retained copies beside their files, smallest first, while they fit the result; every card is kept. Another finished run without a message falls back to that assignment's report, then its error, never an earlier assignment's report; `source` says which, and `reportGeneration` dates it. Otherwise `textStatus` is `none`. The `status` target never carries report availability: its `report.status` is only `not_finished` or `unknown`.

Without `agentIds`, `agent_read` lists every agent instead, parents before children, and its structured result's `view` is `list` rather than `read`. Null, blank, or empty `agentIds` mean the same; `verbose` adds to named runs' cards only, so a listing that sets it is refused rather than silently dropping it.

`agent_read` is script-callable with structured results ([codemode](native-codemode.md#script-boundary)); `agent_send` is model-only, and the executor refuses scripted sends.

## Report files

The saved file is the report: parents read it with their read tool. Model-facing surfaces repeat a report's body only when the run retained it whole and it fits beside the fixed blocks ([inline reports](#model-facing-run-blocks)), and always keep the file line.

- Backends sanitize each assistant message once and bound it to 1 MiB (`MAX_ARCHIVED_REPORT_CHARS`), recording its original character and line counts when cut. A local Pi handle hands its settlement to the run and then drops its own reference to the settled text, keeping only a weak identity for stale-settlement checks.
- Root settlement writes each admitted completed report generation, uncut up to 1 MiB, to `<agent dir>/subagents/reports/<session>/<run>-<generation>-<archive UUID>.md` (directory 0700, file 0600) before queuing its completion, whether a notice or an await delivers it. A report that its full outbox can't queue is not archived. Each file is created exclusively, so an ID colliding with another runtime's cannot overwrite it. A report beyond 1 MiB is saved cut, ends with a note saying so, and is marked incomplete.
- Settlement reserves the assignment under the registry lock. The session saves up to 1 MiB outside the lock and rechecks the reservation, assignment and generation before committing. Conflicting operations on this run wait outside the lock; unrelated runs can continue. The settlement waits at most five seconds (`REPORT_SAVE_DEADLINE_MILLIS`): a save that fails or misses the deadline logs a fixed warning and settles without a file, so the parent gets the report inline. A save that missed its deadline still finishes, since cutting it short could leave a partial file, and removes the file nobody names; session shutdown waits for it. A settlement that fails after saving removes the file it created.
- Root and nested completion notices, `agent_await` text and contract, and `agent_read` of a completed run give the run's identity and state, the file's path, its size in characters and lines, and whether it is complete, with one instruction to read it. The contract's delivered `report` carries `path`, `chars`, `lines`, and `complete`, and delivering it consumes the report. Tool guidance tells parents that reports arrive as files.
- A failure longer than its 240-character preview (`MAX_OUTCOME_PREVIEW_CHARS`) is saved the same way, as `<run>-failure-<generation>-<archive UUID>.md`, and its preview names the file; the contract carries it as `errorFile`.
- The archive saves nothing under a path longer than 384 characters (`MAX_OUTCOME_FILE_PATH_CHARS`) or one a reference can't name verbatim. A report without a file is previewed in notices, await blocks, and the contract's delivered `{ text, truncated }`, with a pointer to `agent_read`, which returns the retained report under a note that no file was saved. A failure without a file is previewed the same way.
- Completion notice rows draw each run's report or failure from the bounded display copies in their details, never from the notice text; report bodies are also visible in `agent_await` rows and the Activity panel.
- A run keeps its report bounded to 16 KiB (`MAX_FINAL_TEXT_CHARS`), with the cut's size, and settlement releases any fuller copy. `agent_read` of a completed run returns the report's file when one was saved with that retained copy beside it, and the retained copy alone when none was. Persisted cards carry the retained text, `reportTruncation`, and `reportArchive`, so expanded and replayed tool rows show the report beside its file. A whole saved copy makes a cut routine information; an incomplete one is a warning.
- Nested parents can read the file: it lives under the root's agent directory, nested Pi children run as the same local user without a sandbox, and Pi's read tool takes absolute paths.
- Each root session start prunes reports older than seven days, then the oldest beyond 64 MiB, then empty session directories.
- Before `/reload` or leaving the session replaces the runtime, the root holds wakes, [retires delivery](#delivery) so every report, including ones nested parents took, goes to its own notifier, and hands every eligible completion to it (bounded to two seconds), then appends one `pi-subagents-stopped` message naming the runs it stops, without starting a turn.
- `/tree` is different: Pi has already switched branches, so the runs stop without appending reports or a message to the new branch. Only the user's warning remains.

## Warning record

A child's `agent_contact_parent(kind=warning)` reports a problem with its task or environment, such as a missing file, a credential that doesn't work, or a tool that fails without an error. Delivery puts it in the run's status for the parent; the root also keeps it, so a maintainer can find the harness problems those reports reveal. Progress and questions are coordination and are not kept.

- `boundary/child-warning-log.ts` owns `<agent dir>/subagents/child-warnings.json` (directory 0700, file 0600): one JSON object, `{ "warnings": [...] }`, oldest first. Only the root runtime writes it, after the warning reached the run's status and outside the run lock. A warning a paused run or an earlier assignment sends is not delivered, so it isn't kept either.
- Each entry records `at` (ISO 8601 UTC), the root `session` ID, `runId`, the route (`profile`, a custom `agent`, `model`, `effort`, `routeSource`, `candidateIndex`), `writeIntent` with a writer's `writerWorkspaceMode`, nesting `depth` (1 for a child of the main session), `cwd`, and `warning`:

  ```json
  {
    "at": "2026-12-09T10:15:00.000Z",
    "session": "019b02c4-5d1e-7a8f-9c3b-2e4f6a8b0c1d",
    "runId": "agent-7k2m9q",
    "profile": "worker",
    "model": "openai-codex/gpt-5.6-sol",
    "effort": "medium",
    "routeSource": "global",
    "candidateIndex": 0,
    "writeIntent": "writer",
    "writerWorkspaceMode": "shared-checkout",
    "depth": 1,
    "cwd": "/Users/me/dev/project",
    "warning": "pnpm test exits 0 but runs no tests; the vitest config isn't found."
  }
  ```

- Before storage every text field loses its terminal escape sequences and control characters (line breaks become spaces) and passes the shared credential redaction. The warning is cut to 2,000 characters, `cwd` to 1,024, and identifiers and route fields to 128 or 256. The record keeps the newest 200 warnings and drops the oldest, so the file stays under 2 MB. An entry that no longer decodes is dropped on the next write; a file that isn't a JSON object stops new saves until it is removed, and doctor says so.
- Each save replaces the file atomically under the shared JSON document lock, so concurrent Pi sessions on the machine never lose each other's warnings. A background writer owned by the root runtime takes up to 32 waiting warnings and drops any more; a failed or dropped save logs a diagnostic and never delays or fails the warning's delivery. Warnings still waiting when the runtime closes are not saved. Nothing in the record leaves the machine.
- `/subagents doctor` shows a `Subagent warnings` row: how many arrived in the last seven days and the latest with its route, or that there are none. Read the whole record with any JSON tool, such as `jq '.warnings[] | select(.model == "openai-codex/gpt-5.6-sol")' ~/.pi/agent/subagents/child-warnings.json`.

## Model-facing run blocks

`tools/run-block.ts` gives every run in multi-run model output (`agent_await`, `agent_lifecycle`, and root and nested completion notices) one block of fixed lines, each clipped to a fixed bound, so a block never exceeds `MAX_RUN_BLOCK_CHARS` and a full batch fits by construction: `tests/tools/output-bounds.test.ts` checks that a header allowance plus `MAX_TARGET_RUNS` blocks fit `MAX_TOOL_OUTPUT_CHARS`, as do `MAX_LIFECYCLE_TARGET_RUNS` (32) lifecycle acknowledgements, whose blocks carry no outcome lines (`MAX_ACKNOWLEDGEMENT_BLOCK_CHARS`), `MAX_COMPLETION_DELIVERY_BATCH` blocks fit a 32 KiB root notice, and `MAX_START_BATCH` start entries fit a start result.

- A block is an identity line (ID, name, state with run time, usage, profile), the outcome, and at most one line for each action item: attention (reply, paused, or quarantined cleanup), a failed root child's next candidate, steering, workspace proposal, and the latest warning, cut with a pointer to `agent_read`.
- The outcome is a report's file reference, or a preview of at most 240 characters of a failure, a question, or a report without a file, followed by the failure's file or a pointer to where the rest is. A question's notice delivers the whole question; `agent_read` returns it if that notice hasn't arrived.
- The state carries the run's time since its first start: so far while it is active (`running 6m 12s`, or `waiting for reply · 6m 12s elapsed`), measured on the clock of the await or lifecycle call, and its whole run time once it ended (`finished in 6m 12s`, `failed after 2m 5s`), which a completion notice fixes at settlement. Its tokens follow, with a cost only when one is known and not zero. Durations use `formatElapsed` and tokens `formatTokens`, as `agent_read`'s verbose card does.
- Diff-stat files, cwd, route warnings, cleanup evidence, live activity, and verbose fields stay out of blocks; `agent_read` shows them.
- After the blocks, an await result and root and nested completion notices repeat each delivered report the run retained whole (no longer than 16 KiB) under a heading naming its run, while it fits what the blocks leave of the output's bound: `MAX_TOOL_OUTPUT_CHARS` for an await, 32 KiB for a root notice, and 64 KiB for a nested message. Reports that compete are chosen smallest first and shown in block order. The blocks are unchanged, each still names its file, and a report left out, or cut at capture, stays only in its file. The contract never carries the body.
- An await that agent messages reached during the wait adds one block per message after the run blocks, in the slots they leave: the sender, and a preview of at most 240 characters.
- Because every block fits, an await always shows every outcome it claimed and consumes every claimed report. The contract's `deferred` report status marks a report the result didn't deliver: a newer generation that appeared unclaimed during the wait, or one held by a wait that ended (cancelled, timed out, or by user input) before delivering it.

## Live activity

Each tool completion carries a bounded output preview (seven lines, at most 1,000 characters, first-line indentation kept) decoded from the native result and sanitized within the session-event budget. An owned agent tool's content is a delivery envelope for the model, so the backend instead phrases its result from the display details beside it (`tools/activity-preview.ts`): a summary such as `Read tests finished · 23k tokens`, the report or reply it returned, and its IDs, routes, and report files as technical facts. Activity details show a run's twelve most recent session events, each tool call led by its state's glyph with its preview or phrased result, the returned words and the end of each assistant message as Markdown, after its result; the facts appear only under Technical. A running row says what the agent does now: the open tool and its target, `waiting on <names>` during `agent_await`, its latest progress, or `thinking` between tool calls. Pi children also report context-window fill, shown on the details' usage line.

## Stalls, wait timeouts, and partial output

- `run/stall.ts` derives presentation-only stall signals: a tool open for five minutes, three consecutive failed tool calls, or two minutes without activity while no tool is open. Every streamed model event counts as activity. Nothing stops or retries a run because of elapsed time.
- Activity shows a running run's stall sign, and so do the parent's views of it: an `agent_read` card or listing row, and an `agent_await` result's run block when no other outcome fills it, each computed when the result is produced, on the Effect clock that stamps run activity; a result built where that clock can't run, such as a nested caller's locally ended wait, names none. Structured results carry it as the target's or entry's optional `stall`, in whole seconds. The wording states facts with a caveat that fits the sign (a long tool call can be normal, a quiet run may still be working, failing tools may still recover) and points at `agent_read` and `agent_send`, never at stopping it. A stall never ends or shortens a wait; it appears only in results produced for another reason, including a timeout's. Lifecycle results and persisted card details omit it, so a replayed row never shows a stale sign as current; the result text keeps it as observed then.
- `agent_await` accepts `timeoutSeconds`, floored and clamped to 1–3600 by the tool rather than rejected. A timeout ends only that wait, like a cancellation: children keep running, claims are released before it returns, and the outcome is `timed_out`. A wait already delivering what it observed when the timeout fires finishes and delivers it, so a timeout never consumes a report it doesn't return.
- The root applies every timeout, a nested Pi caller's included: the child forwards its clamped `timeoutSeconds`, so its result is the root's, either delivered outcomes or a timeout with confirmed cleanup. A dropped root connection still fails the wait at once. The child keeps only a backstop 30 seconds past the timeout, for a root answer lost while the connection stays up, such as one whose send was uncertain: it cancels the wait at the root and returns a timeout whose cleanup is unconfirmed, consuming nothing.
- A wait ends early with outcome `attention` when a run it doesn't await asks this caller a question; the question stays in the outbox.
- A wait ends early with outcome `message` when another agent's message is delivered to its caller, from anywhere in the tree (`main` included for a nested caller), so the caller reads it now instead of when the wait ends. The wait starts watching in the locked step that claims its completions, and a delivery records itself under the same lock once delivered, so a message delivered once the wait is watching ends it. Watching starts after the call's setup, such as a nested call's proxy lookups, target authorization, and the completion gate, so a message that arrives just as the call starts may be read after the wait instead. Like a question's early return, it delivers the outcomes it observed and previews each message in a block after the run blocks, while slots remain; the message itself reaches the caller whole as its next input. When a question or the targets end the wait as well, the outcome is `attention` or `finished`, and the result still previews the messages.
- A root wait ends with `user_input` when the user sends a message, so the parent can read it.
- A failed assignment's error includes up to 2,000 characters of the failing attempt's own text, never earlier attempts' ([completion rules](local-backends.md#completion-ownership)).

## Script results and report read-back

The script-facing contract is in [Native Pi codemode scripting](native-codemode.md). Service rules:

- Root profiles, start, await, lifecycle, list, and read declare structured results from Effect Schema, separate from persisted details. The contract is encoded inside the claim scope before consumption, and only completely returned reports are consumed.
- Scripted execution is identified from native `parentToolCallId` provenance on execution-start and admission events. Script evidence cannot be downgraded, model origin requires both observations, and missing evidence fails closed.
- Scripted starts enforce read-only intent after route resolution and before admission; lifecycle permits only stop. Scripted await rejects parent attention before consumption; questions stay with their notices.
- Scripted root starts seed an immutable, record-only `scriptOrigin`, inherited by descendants. Validation rejects such writers before workspace acquisition, admission rechecks before eviction or pool creation, resume keeps it, and revise cannot admit a script-origin writer.
- `agent_send`, `agent_worktree`, and every nested-Pi management proxy but the deferred `agent_profiles` are model-only; `agent_read` is script-callable at every Pi depth. These gates don't confine native tools or child capability.
- `agent_read` reveals a finished run's report file or final text for its last assignment without a claim, receipt, or outbox entry; it is bounded read-back, not history. Await targets never read back reports they don't own.

## Tool result certainty

Root and local Pi registrations keep bounded activation-owned receipts. A matching `tool_result` hook sets Pi's error flag for actual target-operation failures, including mixed batches, without replacing content. Read and await calls are not failures merely because they describe failed workers.

`actionFailureDisposition` in `tools/outcome.ts` classifies each start and lifecycle target failure:

- **unconfirmed:** the sender reported uncertain delivery or cleanup could not be confirmed. The tool records that disposition for replay; diagnostic code suffixes and wording do not decide it.
- **failed:** everything else.

- `hasSubagentToolFailure`: any unconfirmed or definite failure marks the call.
- Model text lists unconfirmed and failed targets separately. Recovery hints for unconfirmed targets never advise retrying or resending.
- Uncertain `agent_send` codes throw with their code, and their issue says not to resend.

## Cancelled waits and report availability

- `agent_await` keeps a call-local snapshot of requested IDs, latest observed states, descendant context, and pending parent actions. It returns `cancelled: true` only after an interruption-only exit and owned finalizers settle; an aborted signal alone never converts a failure into cancellation.
- If delivery was attempted before a late abort, the script result marks those reports `unknown`; `agent_read` can recover an already-delivered report.
- A root wait returns only after its claims are released, without stopping children, consuming reports, or retrying.
- Await waits interruptibly for the notification gate, then the run lock. Only claim insertion and its scoped finalizer are masked, and the private scope owns claims only.
- Proxy cancellation, which the nested caller's abort or its timeout backstop causes, has no root-cleanup acknowledgement. Its result carries `cancellationCleanup: "unconfirmed"`, and an immediate replacement await may fail with `completion_claim_conflict`.
- The root consumes reports when it composes a nested await's answer, before it replies, and a nested start consumes the failures it held the same way. A cancellation that lands in between, or a reply that never arrives, leaves the nested caller without them, and no root ordering can prevent it, since the caller may already have stopped listening. So a nested caller's cancelled or backstopped await marks every requested run's report as possibly delivered and points to `agent_read`, and a cancelled nested start says that a launch failure may already have been delivered and that `agent_read` lists its runs and returns each outcome.
- Finished observations classify `reportStatus` as `available`, `claimed`, `delivered`, or `missing` without touching claims. Cards without it have unknown availability.

## Run cancellation and cleanup

Cleanup evidence is independent of task state and accepted reports; its fields are described in [Cleanup ordering and quarantine](local-backends.md#cleanup-ordering-and-quarantine).

- `cleanup` and `writerCleanupQuarantined` are optional fields in version-2 details cards; script results carry `writerCleanupQuarantined` on every run target and `cleanup` only on a read's status. Absence is unknown, not confirmed cleanup.
- Native lifecycle `status: "succeeded"` acknowledges the operation, not cleanup. Compact stop results stay warnings while cleanup is pending or quarantined.
- Explicit stop may reverify transport cleanup only when `cleanup.recovery` is `stop`, including on terminal runs; Activity exposes this without restarting the task. Manual recovery covers unknown finalizers, incomplete descendant snapshots, and uncertain lease failures.
- Cleanup quarantine never recommends stopping healthy pool peers.

Cancellation and ownership:

- [Session ownership](../src/run/session-owned.ts) separates waiting from committing. Direct controls wait interruptibly for reports and the run lock, check retirement, then mask the claim through its handoff. An admitted interrupt, stop, resume or answer belongs to the session; direct guidance installs its caller-scoped release before unlocking. Session-owned launches and already planned messages belong to the session from their fork.
- An answer is bound to the exact question, not just its reusable transport ID. Only that reply may restore the question after a definite failure. Inputs admitted together share one drain signal; settlement rechecks for new input under the run lock before committing.
- Subtree stop claims every target and its parent-stop flag, then forks the leaf-first traversal into the session scope. It joins descendant cleanup, including already-stopping and terminal descendants, before closing ancestors, and leaves terminal outcomes unchanged. The claim hands on the questions and reports each target took ([delivery](#delivery)).
- Writer preparation installs recovery before waiting for the registry lock. Only the writer that claimed preparation can settle it; followers may leave independently.
- Process lifecycle installs its settlement handler before spawn admission, so unclaimed cancellation is a no-op and claimed cleanup settles its latch.
- `record-cleanup.ts` gives backend and lease release to a separate cleanup scope. A stalled owned release keeps shutdown waiting rather than falsely confirming cleanup; a cancelled joiner cannot interrupt it.
- Shutdown disables projection publication without blocking late cleanup commits or private state reclamation.

## Tool registration and compact presentation

Shared rules for registration, replay, compact issues, and expansion are in [tool presentation](../../../docs/architecture/tool-presentation.md). Package specifics:

### Activation

- `src/extension.ts` checks the child marker before importing the root application.
- Preview settings load as an interruptible best-effort bootstrap. The shared session-runtime slot owns replacement, and only its current token may register tools or publish activation state.
- Factory-time `registerCodePreviewReplay`, anchored to `/subagents`, owns historical coordinator rows; adoption publishes only after registration succeeds. Child proxies use the plain shell.
- Pi drops its pending tool-restore list when a tool of the restored loadout is deactivated, so subagent tools stay active through `/tree` and the outgoing `/reload` shutdown. A later registration deactivates only tools it activated that the session hadn't kept active.
- The root and every child that can nest register `agent_profiles` as deferred: scripts call it and tool search loads it, but it isn't declared until loaded. `agent_worktree` is model-only and registered inactive. It is activated once when a runtime first publishes a run with a worktree, or a session start finds a worktree left by an ended session. `/reload` keeps it active, and a new session starts without it. Resume and `/tree` restore the branch's recorded tool loadout, so it is active again wherever the transcript recorded it, even with no worktree; pi-subagents leaves that loadout alone.
- Each runtime composes its own `CodePreviewSchedulerService.layer`; replacement and shutdown revoke stale scheduling.

### Arguments and results

- `tools/schema.ts` holds the tool catalogs: the management tools' parameter schemas plus any cross-field validator, and the agent tools' schemas. Root execution and the nested-Pi wire carry the same `{ tool, args }` input.
- Each `prepareArguments` hook drops null and blank optional fields, validates and coerces as Pi does, rejects blank required strings, and returns `[invalid_arguments]` lists naming allowed values and likely replacements for unknown fields.
- `execute-result.ts` separates model text, persisted details, and script results.
- Model text is compact. A start lists one bounded entry per launch (`id name · profile · provider/model:effort`, plus `worktree <id>` for an isolated writer, and its route warning), or the launch's failure and recovery. Await and lifecycle results give one [run block](#model-facing-run-blocks) per run, and an await adds the whole reports that fit after them. A read is the detail surface: its card is a header line, then the fields that need attention (parent, a failed run's next candidate, a cwd other than the caller's, route warnings, worktree proposal with its files, quarantined cleanup, a running run's stall sign, warnings, the whole failure and pending question), followed by the latest message, the report's file with its retained copy, or an unsaved report. `agent_read` with `verbose` adds route selection, context, process, cwd, and timing. Pending cleanup is never reported; only quarantine is.
- A worktree writer's proposal is stated once in model text, as `proposal: N files, +A −D · agent_worktree apply workspaceId=…`, in cards, `agent_read` listing lines, and notifications; the user's view shows `proposal: N files, +A −D` and puts the workspace ID among the expanded details. Once applied or discarded, it reads `workspace applied` or `workspace discarded`.
- `agent_worktree` pages complete immutable diffs and keeps patches out of persisted details. Its producers record display spans and a list's bounded entries while composing output, so expansion never parses text. The user's view shows a review's diff page and an apply's changed files; worktree, revision, and preparation IDs, test cwds, successor runs, and listed worktrees are expanded details.
- `boundary/host-tool-result.ts` owns the receipts that set Pi's error flag, including decoded child-proxy results, and tracks call provenance from native events, never arguments. Unknown provenance fails closed. Pi keeps only a thrown error's text, so the same boundary gives a root tool's rejected call its failure's user copy as `{ action: "failure", code, message }` details; the text stays the model's.

### Shell coverage

- All eight root tools and the child proxies use the shared presentation shell and the shared compact setting, projected from decoded domain details.
- Pi parses malformed tool-call JSON as `{}` and refuses to run the call; while `isRejectedEmptyCall` holds, preview headings show only the tool's label instead of describing argument defaults, and the shared argument issue explains the rejection. Expanded, as for a rejected builtin, the issue's detail carries Pi's diagnostic and a `Received arguments` section the arguments it echoed, without an `Error` section repeating Pi's text.
- `agent_contact_parent` uses content-only callbacks; arbitrary replies stay verbatim, prefixed once with `PARENT_REPLY_PREFIX`. Warning calls keep the full warning as issue detail; settled questions and replies decline compaction.

### Compact issues

- Typed projections emit one `CompactIssue` per problem. Messages start with a subagent, launch, or profile name, never a run or workspace ID. `tools/compact-action-failures.ts` owns each failure code's message; an issue's detail carries the failure's own cause, never a recovery procedure, which stays in model text.
- Failure text pi-subagents writes with an agent procedure is split where it is written (`run/errors.ts`): `message` is the model's exact text, composed from the account and its guidance, and `userMessage` the account alone. Workspace errors keep the parent's next step in `remedy`. Run errors and system warnings, completions, failed starts, and action failures carry the user copy beside the model's, and display details store only the user copy. Provider and third-party text passes through unchanged.
- A failed run's issue quotes its failure's first line and keeps the rest as its detail, so `agent_await` and completion notices show the failure once and their run blocks never repeat it. `agent_read` only looks: a run it read that failed or warned is no problem of the read, so the run's state is a heading fact (`• agent_read auth-review · failed`), its failure is the read's own text, and its other status issues are `info`, shown expanded; only a pending question stays a problem line. A rejected call whose failure was recorded draws it only in its issue.
- Headings name runs by display name and show one combined count without routine IDs or route metadata. Calls that only look (`agent_read`, `agent_profiles`, a worktree list or review) are neutral `•` unless they raise a problem or something waits on a reply; an `agent_read` listing or multi-agent read counts states in one counter (`· 3 agents · 1 busy · 2 running`, `· 1 finished · 1 failed`). A lone named launch's glyph says whether it started, so its failure issue states only the cause. A call that couldn't resolve its runs keeps the count it asked for (`✗ agent_await · 2 subagents`); their IDs show only expanded.
- Routine facts are `info` issues, such as a stop the call requested or an isolated writer's workspace outcome (`ready to apply`, applied, or discarded, including automatically).
- Workspace rows show whether the parent tested its preparation or nothing was tested. Left-out worker files are a warning.
- `agent_profiles` shows one line per profile and custom agent: the model a launch would take, or `disabled` or `unavailable`, its write intent, and its source when not built-in. Eligibility, defaults, and each candidate are expanded details; discovery never claims launch readiness. A route with no eligible candidate warns with each skipped candidate's reason, then names `/subagents doctor` to check sign-in and `/subagents profiles` to change the route.
- Report-only omissions use the optional `reportsOnlyOmitted: true` flag; other omissions keep warnings and full-status guidance.
- Compact summaries never derive grant paths or cleanup from bounded cards.

### User-visible rendering

Renderers draw only from decoded details, never from model-facing text, so agent procedures, tool-call syntax, and reply hints stay in what the model reads. Each producer adds bounded, sanitized display fields where it emits the result or message, redacted as its content is.

- Words behind the tag in compact style: a collapsed compact row or notice is its heading and its problem lines, and its tag names what expansion reveals: `tasks` for a launch, `reports` for a wait or notice that carries them (`error` for a lone failure), `report`, `error`, `question`, or `message` for what a read shows, `agents` for a listing, `message` for a send or agent message, `profiles`, `worktrees`, `diff`. While a wait runs and the Activity panel doesn't draw its run tree, the tree shows beneath its compact row until the wait settles. In preview style, words show collapsed with their line breaks, bounded to about ten wrapped rows by Code Previews' `authoredTextLines`, and the tag names only their `Details`. Expanded, words show whole in both styles: `agent_await`, completion notices, and `agent_read` share agent blocks under a labelled list (`Reports`, `Subagents`, `Agents`), and a single read the compact heading names shows its words under a label naming what they are (`Report`, `Error`, `Message`). Usage totals are `Details` facts expanded.
- One question, one form: a pending question is an attention issue, `name asks: …`, whose quote ends with `…` when the question goes on past it (the affordance then reads `question` when every run shown is asking), on `agent_await` (an awaited run or another asking the caller), `agent_read`, and the question notice, whose bodies then show only the run's state, and the rest of a question too long for the quote when expanded. `agent_read` shows the question, not the latest assistant message, while a run waits on it. A child's own open `agent_contact_parent` question is likewise its row's attention line until answered. In the main transcript, the question notice's attention clears once that exact wait is no longer pending. A confirmed reply replaces it with a check on the same row, without losing the question under expansion. A hidden, branch-local receipt preserves that check on replay; older notices without a receipt are neutral, not assumed answered.
- Names, not IDs: rows name agents by display name. IDs, routes, profiles, usage, timing, files, workspace IDs, and selection notes appear only in an expanded, dim Details section.
- Status only when it departs from the expected: a plain `agent_send` delivery adds nothing; a queued, held, parked, answered, or resumed one adds a short muted phrase. A listed run's glyph is its state, so its row adds a word only beside the neutral `•` or the shared `?` (`• schema-check · running`, `? db-migration · waiting for reply`), and an await's totals leave out counts its compact heading or a single run's row already shows.
- Requested targets once: an expanded await, lifecycle, read, list, or worktree call echoes `Requested …` only for targets its shown result doesn't name, every target until a result names them and afterwards none its rows, Details, or not-found issue name, keeping the wait's terms. A running wait's progress tree names its runs unless the Activity panel draws it; a failure showing only its error, or an undecodable result, names none. Each row keeps this on its own renderer state, never shared across rows.
- A decoded receipt never draws its raw text; failures show through their issues. Only an entry without a decodable receipt or display copy falls back to a generic heading collapsed and its raw text expanded.

### Notification rows

`application/messages.ts` registers root and child message renderers. Each row heads the notice with the runs' names, typed counts, or a lone report's size (`✓ agent_report auth-review · 12 lines`), then draws its display copies: completion reports and failures, a question, the runs a runtime replacement stopped, or a child's peers. A run's failure and its warnings are problem lines beneath the heading, never notes in its body. `host-notifier.ts`, `host-stopped-runs.ts`, and `run/coordination.ts` attach display details without altering content, delivery keys, or acknowledgement. Descendant notices and peer notices carry the same details over the child's IPC, so a nested session draws them the same way.

## Session view

Activity's `o Open` shows one run's conversation as a screen in the root's own Pi, for any run that has a process or left a session file.

- **One owner.** The screen is a view of the root session. `run/transcript.ts` reads the run's session file for the history, then asks the live child only for the entries after the file's last one (`get_entries` with a cursor), so a long conversation never has to fit in one reply. The backend hands over that reply where the child's stream delivers it and forwards each later conversation event in the same pass, so nothing falls between the snapshot and the events. The watch releases the parsed file entries once the snapshot request settles. A run without a process shows its file alone. An event too large for the transport, or a compaction, makes the view take a new snapshot; so does a new process, as a resume starts.
- **Pi's own rows.** `ui/session-transcript.ts` builds the rows from Pi's message and tool components as Pi's interactive mode does. Pi resolves tool renderers only for its own rows, so the view asks the session's presentation owners through Code Previews' `lookupToolRenderers`: Code Previews answers for the tools it previews and each cooperating extension's replay bridge for the tools it registered. `agent_contact_parent`, which only a child registers, is composed here. A tool no owner answers for gets Pi's plain row. Messages are read by Pi's session reader, which types without checking, so each row is drawn defensively and a malformed one costs only itself.
- **Pi's own chrome.** Beneath a header naming the run, the screen is laid out as Pi lays out a session: the transcript, the run's queued messages (`Steering: …`), an editor whose top border carries the working status while the run is busy (`── ⠇ Working · 12s ──`), and a footer with the run's model, context share, directory, and usage, drawn by Cosmic UI's `renderSessionFooter` with the same code as the host's footer. An idle run's border is plain; its glyph in the header says how it ended, and a failure's reason follows it. The header also names the only keys that differ from a native session.
- **The user's words.** Enter sends the editor's text by the run's state: it answers a pending question, steers a working turn, or resumes a paused or finished run. Enter and `Esc` capture the assignment, session, state, and pending question. The service checks them under the run lock. If they change, the view reports the refusal and restores the message unless the user has started another draft. In that case the newer draft stays in place, and the refused text is in the editor’s history. The sole exception is guidance refused before delivery as that same assignment finishes: it can become the next assignment, with the finished state checked again before resume. The screen matches each steering message to one new prompt with the same text, including across conversation reloads. A confirmed queue clear removes pending indicators without claiming delivery. While that view stays open, Pi's restore-queue key (`Alt+↑` by default) puts those messages in order before any draft, once, without sending them. Check the conversation before resending. In a short pane the editor's cursor takes priority over the queue, transcript, and footer. `Esc` interrupts a working run and otherwise leaves; `C-d` leaves whenever the editor is empty. Leaving returns to Activity.
- **The parent is told.** Each message the user sends a run, from here, from Activity, or typed into a Rex-hosted run's own pane, is counted on the run for its current assignment (`userGuidance`). The outcome that assignment ends in carries the count and the latest message as one line of its model-facing block, in completion notices, awaits, and lifecycle results, so a parent can tell why a report answers something it never asked. A new assignment starts the count again, and a user's resume is that assignment's first message.

## Activity provider

- `boundary/host-activity.ts` registers the root's Cosmic UI Activity provider. Pure `ui/run-activity.ts` projects the complete authorized root tree, including terminal history, into items, details, and action policy.
- Launch leases appear as provider count metadata and await leases as row metadata, without synthetic rows or moving run ownership.
- Each item's revision hashes its published fields, plus assignment and question identity for runs, so unrelated progress never makes an action stale.
- Credentials are redacted before summaries or details leave the producer.
- Actions recheck cancellation, session token, item revision, and the action's availability in the run's current state before reaching the service. Destructive actions declare their confirmation scope, including descendant shutdown for stop.
- Open hands off to the [session view](#session-view) after the manager closes and settles when the user leaves it. A [Rex-hosted](local-backends.md#rex-hosted-sessions) run also offers its pane (`p Pane`), which shows it or hides it again by what Rex says the pane is at that moment. Message, reply, rename, and resume hand off to the abort-aware Pi input boundary after the manager closes. Post-input checks compare captured assignment and question identity and the action's current availability, not the item revision. Stop and interrupt run in place. Every action carries the epoch, session, state, and question identity it captured, rechecked under the run lock.
- Rename belongs to the user: it changes only the root-owned display name and never reaches the child.
- Parent-contact questions target the parent, never the user. Pauses and missing-question waits remain blocked rows.
- `host-ui.ts` removes the legacy widget only after Cosmic UI acknowledges its provider, and restores it if that acknowledgement is lost. `/subagents` opens Activity, and shows a notice instead when Cosmic UI's Activity view is absent or unavailable.
