# Pending-queue capture backlog: incident, invariants, and tunables

**Status:** shipped 2026-12-05 (`65df4c2c`, `57e83940`, `c52408cd`)
**Components:** `examples/memory-plugin-shared/lib/pending-queue.mjs`, `examples/memory-plugin-shared/lib/batch-send.mjs`, `examples/opencode-plugin/lib/memory-session.mjs`

## Incident (2026-12-05)

`paleo-code` (an OpenCode distribution) took **2–4.5 minutes** to answer its first
request per directory, so the paleo daemon's 10s `app.agents` probe timed out and
agent creation failed in a retry storm. The stall was inside the OpenViking
opencode plugin's per-directory factory: `sessionManager.init()` awaited
`replayPending()`, and the pending queue at `~/.openviking/pending` had grown to
**21,455 files / ~130 MB** (Sep 26 → Dec 5, ~5–8k/day during Dec 1–5).

Two compounding defects:

- **Consumer.** `listPending()` read + `JSON.parse`d EVERY queue file on every
  call just to find the oldest `DEFAULT_REPLAY_LIMIT` entries, then replayed
  them SEQUENTIALLY (each POST up to the 30s fetch timeout) - all of it on the
  awaited bootstrap path. A large backlog therefore converted directly into
  per-directory startup latency, and a warm serve re-replayed once per new
  directory.
- **Producer.** The queue grew unbounded and silently. `batch-send.mjs`'s
  `enqueueRemainder` queues a session's ENTIRE remaining batch on the first
  retryable send failure, and the health-down path in `flushPendingMessages`
  dumps every un-captured message. Queued items are not counted as failures,
  so a mass-enqueue logged nothing: three days of latency spikes on the local
  server (container recreations, 30s-timeout slowness) under heavy agent usage
  produced 16k+ files with almost no log traces.

Root-cause note: the entries were healthy captures, not rejects - the queue was
working as designed; the design was unbounded on one end and synchronously
quadratic-ish on the other.

## Invariants (guarded by `examples/opencode-plugin/tests/pending-queue-regression.test.mjs`)

1. **`replayPending()` is never awaited.** It runs in the background from
   `sessionManager.init()` and from `session.created` handling, kicked through
   a module-level `replayInFlight` handle (released on completion) so at most
   one drain pass runs per process at a time. Startup, HTTP handlers, and event
   handlers must not block on queue draining - queued POSTs can take tens of
   seconds against a loaded server, and OpenCode plugin factories run on the
   per-directory instance bootstrap path that clients probe with short
   timeouts.
2. **Queue reads are bounded.** `listPending({ limit })` orders by file mtime
   (a pending file is written once at enqueue; retry renames refresh mtime)
   and parses only the oldest `limit` readable entries. Never reintroduce
   read+parse of the whole directory: it is what turned a 21k backlog into
   multi-minute boots.
3. **Pruning needs no reads.** Retry-exhausted entries are recognized from the
   `_<retries>` filename suffix and dropped without parsing; `cleanStale()`
   purges by mtime TTL (this also reclaims zero-byte corrupt files that
   parse-based sweeping could not see).
4. **Queue growth is capped.** `enqueue()` refuses new captures past
   `OPENVIKING_PENDING_MAX_TOTAL` (default 5000) returning `ok:false`, so
   mass-queue callers stop and surface an ERROR log instead of growing the
   queue forever. Capture loss past the cap is the deliberate trade: a huge
   invisible backlog demonstrably harms every user of the machine; dropped
   tail captures are visible in the plugin log.
5. **Mass-enqueues are visible.** `flushPendingMessages` WARN-logs every queue
   dump (health-down and retryable-remainder paths), so a producer regression
   is attributable with one grep of `openviking-memory.log`.

## Tunables (env)

| Env var | Default | Meaning |
| --- | --- | --- |
| `OPENVIKING_PENDING_DIR` | `~/.openviking/pending` | queue location |
| `OPENVIKING_PENDING_REPLAY_LIMIT` | 50 | entries per background drain pass |
| `OPENVIKING_PENDING_MAX_TOTAL` | 5000 | hard cap on queue size (0 = unlimited) |
| `OPENVIKING_PENDING_MAX_RETRIES` | 3 | per-entry retries before drop |
| `OPENVIKING_PENDING_TTL_DAYS` | 7 | mtime-based purge TTL |

## Operational check

```bash
find ~/.openviking/pending -maxdepth 1 -name '*.json' | wc -l   # expect « cap
grep -c 'queued captures\|enqueueFailed' ~/.config/opencode/openviking/openviking-memory.log
```

A count creeping toward the cap means the server (not the plugin) is unhealthy -
the cap plus the WARN lines bound the damage and name the cause.
