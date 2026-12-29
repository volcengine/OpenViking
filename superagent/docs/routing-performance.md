# Replaying local routing and Console work

Use an immutable, trusted export with `raw/manifest.json` and `index/superagent.sqlite3`. The manifest supplies the original receive window in milliseconds. The export must be a complete, checkpointed snapshot with accepted messages, tasks, activity, journal and OV sync tables. Run both builds with the same Node binary, dependencies, archive and sample count on an otherwise idle machine. Keep the original SQLite file read-only. Do not commit exports or raw responses.

The following commands run from `superagent/`. For a checkout predating the tools, copy both scripts into its `scripts/` directory. The local benchmark imports the code next to the script. The HTTP benchmark launches the archive server from the current directory.

```sh
node scripts/bench-archive.mjs "$ARCHIVE" 101
node scripts/bench-archive-http.mjs "$ARCHIVE" 31
node scripts/bench-archive-http.mjs "$ARCHIVE" per-chat
```

The first command restores the exported columns and checks row counts against each checkout's native schema. This gives both builds their actual SQLite constraints and indexes. Reserve space for a second database, a copy of the export and the WAL. The temporary directory contains private data until the script closes and removes it. A forced process kill may require manual cleanup. The HTTP benchmark uses a separate loopback-only server on an ephemeral port. No connector, remote recall, model or delivery service is called.

## Comparing runs

The scripts emit JSON lines with counts, timings in milliseconds and SHA-256 digests. Check the manifest bounds, input counts, sample sizes, linked round count and result digests before comparing speeds. Investigate any difference in content. The pure timer `toInbox` shares the submitted items checked in `toSubmit`. Compare the same metric and percentile across builds using baseline time divided by candidate time. Percentiles use nearest rank. Repeat the runs and report variance, startup time, disk growth and write costs.

The default playback warms up each operation once, then samples evenly spaced positions in receive order, capped by the pool size. Hot chats can dominate. The HTTP `per-chat` option gives each distinct connector and chat pair one refresh. The direct chat and write workloads below are separate from the default run. Run a single section with the optional last argument. A count at least as large as the respective pool exercises every entry.

```sh
node scripts/bench-archive.mjs "$ARCHIVE" 50000 router
node scripts/bench-archive.mjs "$ARCHIVE" 50000 tasks
node scripts/bench-archive.mjs "$ARCHIVE" 101 ov
node scripts/bench-archive.mjs "$ARCHIVE" 101 console
node scripts/bench-archive.mjs "$ARCHIVE" 101 inbox
node scripts/bench-archive.mjs "$ARCHIVE" 50000 p2p
node scripts/bench-archive.mjs "$ARCHIVE" 50000 ingest
```

### Daemon

- `quote` resolves quoted messages, excluding ordinary thread membership. `botQuote` narrows the pool to parent IDs with a matching delivery.
- `groupWait` finds still-pending listen rows through the event sequence. Historical listen states cannot be reconstructed. `groupContext` builds the bounded conversation context.
- `taskHint` and `taskHintOwner` run both permission paths over the same task catalog frozen at the archive cutoff. The archive lacks the original owner and mention settings. Linking a thread to its root can update rounds in the temporary database.
- `idleCheckpoint` repeats a checkpoint with the current epoch already checked. Use a settled snapshot. Unexpected remote work fails the run.
- `toInbox` measures preparation of an accepted input through durable inbox admission. `toSubmit` includes the real scheduler, its normal 400 ms idle group batching delay and removal from the inbox. A local submit stub accepts each batch. `busyInbox` measures durable admission during a running turn. It stops before a later message check. `p2p` uses the same tests on direct messages alone. The harness uses non-owner permissions, with no live roster or memory fetch.
- `ingest` starts with an empty ledger. It measures the first N accepted messages in receipt order, one transaction per original normalized event, with no warmup. It checks SQLite FULL synchronization, insert counts and database integrity, and reports file size after checkpoint. Normalization and final maintenance are outside the timer.

### Console

- `focus`, `reviewCase`, `reviewInbox`, `reviewFlow` and `conversation` measure complete reader calls, including opening and closing the read-only connection. The scope-specific flow uses a thread when present and the main chat otherwise. Conversation cursors come from retained message activities.
- `reviewScopes` walks distinct directory page cursors derived independently of the implementation. `reviewRefresh` reads the full selected chat and the directory together.
- `httpRefresh` and `httpPerChat` exercise the two parallel requests used by Router review's silent refresh with all threads visible. They include HTTP transfer and JSON parsing. Server startup, including any disposable archive indexes, is timed separately. Browser rendering, remote network latency and model response time are outside these measurements.

An improvement in lookup or refresh time cannot be extrapolated to end-to-end reply latency. Compare original delivery, decision and outbox timestamps separately when investigating historical waits.
