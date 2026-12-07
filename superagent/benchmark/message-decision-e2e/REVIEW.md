# PR 7812 Review Audit

Review baseline: PR head `8db93713db224ea9496dc480520f27034b9794ee`,
against `origin/feat/vika`, plus the local review fixes.

The acceptance boundary is reservation in outbox, not confirmed remote
delivery. Extra replies are preferable to dropping an unanswered request.
This audit records concrete coverage rather than treating a green suite as
proof that arbitrary model replies are correct.

| Requirement | Artifact and verification |
| --- | --- |
| Worker reports settle the actual covered inputs, not the freshness fence or attribution input | `actions.test.mjs`: all four settling tools cover A while fenced and attributed to B; B's report remains eligible for reoffer |
| Explicit task IDs select the covered round | `actions.test.mjs`: two rounds of one task, newest fence B and covers A; only round 1 settles |
| Entering outbox settles a report even if the connector throws | `actions.test.mjs`: timeout leaves an attributed report settlement and no reoffer |
| Every input in a blocked delivery gets its compensation opportunity | `actions.test.mjs`: A covered under stale B with C accepted and reminder limit zero; neither A nor B becomes missing |
| Queued reminders do not spend another turn-end reminder | `decisions.test.mjs`: timer fires into a busy inbox, then the original turn ends; only one entry and one charged reminder |
| A stale timer cannot duplicate an already waiting turn-end reminder | `decisions.test.mjs`: turn-end reminder enters inbox before the stale timer is armed; timer fires without inserting or charging another reminder |
| Failed reminder admission does not consume compensation | `decisions.test.mjs`: real Harness context preparation fails at limit zero; no NUDGED or MISSING, retry succeeds and charges exactly once |
| Reminder cancellation survives the ingress barrier | `decisions.test.mjs`: a decision arrives during context preparation; no admission and no charge; stopping cancels a scheduled retry |
| A stale block cannot orphan an existing retry timer | `decisions.test.mjs`: failed turn-end admission creates a retry, then stale tracking preserves that same owned timer; stop clears it |
| Shutdown during context preparation cannot submit a reminder | `decisions.test.mjs`: shutdown begins while context preparation waits; releasing it produces no runtime submission |
| Loop-stop recovery records only successful admission | `decisions.test.mjs`: failed recovery retries without consuming its recovery opportunity, on both Codex and Volc; Volc stays untagged |
| Already decided reminder entries cannot start another inbox turn | `inbox.test.mjs`: decision changes after enqueue, before wake; no submit and no durable pending row |
| Normal inputs and task reports are retained | Existing inbox delivery, persistence, task-report outage and recovery tests; obsolete predicate applies only to reminder metadata |
| Empty covers cannot bypass unfenced retraction validation | `actions.test.mjs`: empty and nonempty covers both reject without decision ID |
| OnIt remains when only an older input is covered | Existing `actions.test.mjs` older-only final-delivery regression |
| Existing decision data survives upgrade | `store.test.mjs`: recreate the pre-covers decisions schema with a silent outcome, reopen, check migration and late delivered upgrade |
| Delivered > silent > missing precedence remains intact | Existing `store.test.mjs` outcome priority regression |
| Cross-instance, cross-scope, future and empty covers reject before side effects | Existing action reference and covers validation tests |
| Discussion topics may share covers, but threads cannot | `actions.test.mjs`: unrelated questions succeed in one main conversation or thread; all six delivery/silence tools reject cross-thread covers without side effects |
| Real model keeps two threads independent | Enabled `topic-boundaries.test.mjs`: first thread answers Paris and H₂O together with explicit coverage; second thread answers seven days separately, with no cross-thread covered_by |
| Interim and temporary actions do not settle decisions | Existing staged reply and temporary reaction tests |
| Inbox instructions repeat the covers rule | `agent/inbox.md`, assembled policy regression suite |
| Five successive messages are actually answered | Enabled `freshness-chain.test.mjs`: four stale rejections, exactly one sent reply, five delivered decisions, answer-specific body assertions and capture after a nonfailed completed turn |
| Ordinary benchmark scenarios check completed turns and answers | `scorer.test.mjs` rejects unfinished or failed turns and missing answers; `run.test.mjs` checks idle capture and content; four real-model scenarios pass |
| Chinese answer patterns cannot collapse two different answers | `scorer.test.mjs`: twelve alone does not satisfy the separate scenario's ten and twelve checks |
| Arrival injection stays test-only | `test/freshness-fixture.mjs`; no production freshness hook |
| Benchmark defaults do not depend on a particular home directory | `run.mjs`: PATH binary and current-user home; freshness test uses PATH |
| Unused flow-completion assets and old coveringDecision calls stay removed | Repository search and prior head removal |

Verification on macOS:

- Final focused acceptance suites, including group-burst tests: 344 tests,
  342 passed and two optional real-model tests skipped.
- Enabled real-model topic-boundaries test: one passed, no skips. The
  observed first-thread reply answered Paris and H₂O together, while the
  second-thread reply answered seven days separately.
- All four report-settling tool variants and the named-round, timeout and
  zero-limit scenarios: 7 passed.
- Enabled real-model freshness-chain run after tightening body assertions:
  2 passed, no skips.
- Four ordinary real-model scenarios passed with idle capture and correct
  sent payloads: combined, older-only, separate and concurrent update.
- Daemon-wide run: 1803 tests, 1787 passed, 14 skipped, 2 failed.
  Both failures independently reproduce the existing `/var` versus
  `/private/var` assertion mismatch in `dsh-control.test.mjs` and
  `worker-executor.test.mjs`; those files are unchanged.
- `npm run check` and `git diff --check` passed.
- The separate real-model scenario was rerun after tightening Chinese
  numeral matching and passed with a completed turn.

Failed reminder admission retains its opportunity and retries after the
configured reminder delay. Retries end when admission succeeds, a decision
is recorded, or the policy stops; they do not consume decision reminder
quota. Persistent admission failures remain logged and are not claimed as
successful nudges.

## Explicitly Deferred

- Recovery of ordinary messages consumed by a model turn that is interrupted
  by a daemon restart. Decision compensation timers remain process-local;
  user-created durable timers are a separate mechanism.
- Programmatic owner notification after connector delivery retries fail.
  Outbox uncertainty, error activity and model-readable errors remain the
  current behavior.

These are known non-blocking limitations previously excluded from this PR,
not verified fixes. No new blocking issue remained in the reviewed paths.
