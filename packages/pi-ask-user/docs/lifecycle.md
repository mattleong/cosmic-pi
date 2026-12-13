# Questionnaire lifecycle

This note records the ownership decisions behind the [architecture](../ARCHITECTURE.md).
The [tool reference](reference.md) describes the public operations and result shapes.

## Admission and result ownership

[The queue](../src/questionnaire/queue.ts) bounds pending presenters separately from retained
async results. A cancelled queued caller settles promptly, but its ticket remains ordered behind
its predecessor until a session-owned drain releases it. Releasing that slot immediately would
let successors skip an active dialog and make cancellation churn bypass the queue bound.
Overlay and external-editor cleanup finish before a ticket advances; automatic delivery does
not hold a dialog ticket.

A blocking call chooses its screen only at the head of the caller's queue. A pane's answer,
or a fallback in the caller's session, completes that same turn. On interruption the caller
signals withdrawal and joins the pane's original presentation Promise: sending the signal
alone does not establish that the old screen can no longer accept an answer. The child
queues its own local surface normally; the caller's fallback opens directly under the
existing ticket, never behind itself. [Routed queue tests](../tests/routed-queue.test.ts)
cover pane loss, local and async successors, and interruption during withdrawal.

[The async controller](../src/questionnaire/async-service.ts) commits ticket acquisition, registry
insertion, and presenter ownership together. It does not hold admission while the user answers.
An immediate opener waits for mounting; a queued opener reports admission before mounting.
Once admitted, the presenter belongs to the session rather than to the opening tool's signal.
An interrupted opening can therefore require recovery through status rather than another start.

Completion records an outcome before waking a waiter or claiming automatic delivery. An await
or unopposed cancel owns a delivery claim; status never consumes results. Cancel still signals
the presenter if another caller owns delivery, then waits without taking that claim.

Waiter acknowledgement and claim release are one owner-checked, interruptible state transition.
An earlier tentative acknowledgement would lose recoverability if interruption occurred before
the caller finished. Interruption before the transition releases only that caller's claim and
offers automatic delivery; cancellation afterward cannot revoke the acknowledgement or touch a
successor's claim. Failed openings become evictable only after acknowledgement. Undelivered
answers and unacknowledged failures are retained, so a full registry rejects new admission.

Automatic delivery uses session-scoped bounded retries. A retry due while an await owns the claim
stays pending until the await acknowledges the result or releases it on interruption.
Closure revokes delivery before interrupting its children. A successful public `sendMessage`
returns no acceptance receipt, so `sent` means only that the call returned. Results survive
delivery attempts, and repeated delivery IDs identify the same result.

Service shutdown closes queue admission before interrupting presenters. Otherwise an
interrupted presenter's cleanup would advance the queue and mount a waiting blocking request.
Queued requests, openers, and waiters then fail with a runtime-closed error. The shutdown
finalizer settles entries whose presenters were interrupted; a queued presenter that closure
releases first settles its own entry with the same error.

[Async service tests](../tests/async-service.test.ts) force these races, including interruption
immediately before acknowledgement, queue cancellation, retention exhaustion, retry shutdown, and
service shutdown.

## TUI and external-editor handoff

[Prompt admission](../src/boundary/host-prompt.ts) tracks Pi's coalesced prompt lifecycle rather
than treating events as per-dialog counters. [The TUI adapter](../src/boundary/host-tui.ts) checks
admission again after lazy loading, synchronously with opening the owned surface. A queued
presenter retries when an unrelated prompt wins that race.

Pi creates the component before acknowledging its mount. Only the mount callback acknowledges
an opening; a late mount after revocation must immediately close without activating the dialog.
Cosmic UI's [owned surface](../../pi-cosmic-ui/src/boundary/host-surface.ts) closes only the
questionnaire's own overlay, so an unrelated overlay above it is preserved. A failed close is
reported, but it still completes Pi's `custom()` call; otherwise Pi's prompt would never end and
the prompt gate would keep later questionnaires closed.

Closing revokes callback and editor-admission authority before finishing the surface. Admitted
[external editors](../src/boundary/host-external-editor.ts) run as session-runtime fibers owned by
the surface's scope, so closing that scope interrupts and joins each one, including process
termination, temporary-file cleanup, and TUI restoration. This join is necessary: activating the
replacement first could stop its TUI before the previous editor restarts it. Late editor results
cannot modify a revoked dialog.

On macOS and Linux, editor commands run through `/bin/sh`, with `nano` as the default. The
temporary answer path is passed as a positional argument, preserving its literal filename.
Cancellation sends `SIGTERM` and escalates to `SIGKILL` if needed before the TUI is restored.

Cleanup waits for owned settlement, not a possibly nonsettling Pi custom-UI Promise. A failed
host close can still leave an overlay or public prompt span behind. The gate waits for a real
prompt-end event or session replacement instead of inventing a reset that could steal foreign
input. [Host UI tests](../tests/host-ui.test.ts), [TUI ownership tests](../tests/tui-ownership.test.ts),
and [application tests](../tests/application.test.ts) exercise stacked overlays, late mounts,
close faults, and replacement during editor cleanup.

## Branch and child authority

[The delivery boundary](../src/boundary/host-delivery.ts) appends generation/delivery receipts to
the originating branch before sending. The application snapshots active-branch receipts before
yielding into replacement. Historical messages need that independent evidence; trusting message
metadata itself would let a stale queued answer become valid after navigation or reload. If
branch evidence cannot be read, old-generation messages are excluded from model context. Receipts
neither restore pending work nor prove model consumption.

[Owned-call capabilities](../src/boundary/host-owned-calls.ts) bind the requests a root shows in
its subagent's session to exact owner tuples and the session's generation.
Revocation aborts calls before disposal; cancellation acknowledges only after the captured call's
runtime Promise and finalizers settle. If the user has already submitted or dismissed the dialog when a handback
interrupts the pane's cleanup, the owning call returns that decision after cleanup rather
than asking twice. Drafts never count, and explicit owner cancellation or generation loss
revokes the receipt. Old cancellation handles can join only their own generation.
[Delivery tests](../tests/async-delivery.test.ts) and [capability tests](../tests/session-capabilities.test.ts) protect
these authority boundaries.
