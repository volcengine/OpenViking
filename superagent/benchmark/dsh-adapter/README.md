# DSH adapter benchmark

Reproducible micro-benchmarks for the DSH adapter (`dsh-client.mjs`, the DSH
driver over its lease transport, the shared JSON-RPC peer, the worker pool and
the engine's turn bookkeeping). No `dsh` process is started and no model or
tool is called: every scenario runs the adapter against in-memory fakes, so the
number is the adapter's own CPU (user+system), not DSH's or a model's.

## Running it

```sh
# all scenarios, 15 samples each (the report's default)
node superagent/benchmark/dsh-adapter/run.mjs

# one or more scenarios
node superagent/benchmark/dsh-adapter/run.mjs --scenario driver/turn-replay,stack/turn-replay

# a baseline and an after run, with a speedup column
node superagent/benchmark/dsh-adapter/run.mjs --samples 15 --json /tmp/before.json
node superagent/benchmark/dsh-adapter/run.mjs --samples 15 --json /tmp/after.json --compare /tmp/before.json

# the O(bytes) evidence for the NDJSON line splitter (one frame, pipe chunks)
node superagent/benchmark/dsh-adapter/scaling.mjs --sizes 2,4,8,12 --chunk 16384

# the DSH-native JSON floor for the captured turn (what a per-turn number
# cannot beat: one parse; and what the old second hop paid: parse+stringify+parse)
node superagent/benchmark/dsh-adapter/floor.mjs
```

Run it on an otherwise idle host, and read medians: CPU time still moves 10-30%
between runs minutes apart when co-tenants share the machine (the same tree can
double on `engine/turn` without a code change). To compare two trees, run them
**alternately in the same time window** and compare round-medians or best-of;
the harness is self-contained, so the same directory can be copied into the
other checkout (`scenarios.mjs` imports only that tree's `src/`).

`BENCH_STRUCTURED_WRITE=0` makes the DSH driver's peer encode text instead of
handing the value to the transport, isolating the write-seam contribution in
`stack/turn-replay`.

## What it measures

`harness.mjs` measures CPU (user+system) and wall time per operation, per
sample, and reports median/p95/p99 over samples. A sample is a batch sized to
at least 40 ms so timers, promises and GC are amortized. Generated input is
seeded (`--seed`, default `20261220`). Metadata (node, V8, CPU model, git
revision) is recorded in the `--json` output, and a run refuses to invent a
number for a scenario that cannot run on the tree it is pointed at.

| scenario | unit | what runs |
| --- | --- | --- |
| `peer/request-roundtrip` | request | `JsonRpcPeer` request → encode → write → reply parse → settle |
| `peer/inbound-burst` | frame | 128 NDJSON frames in one 16 KiB chunk: split, parse, route |
| `peer/large-frame-chunked` | frame | one 12 MiB frame in 16 KiB chunks (DSH's frame limit is 16 MB): the O(bytes) line-splitter evidence |
| `client/handshake` | handshake | `DshSessionClient.start()` + `stop()` over a scripted child |
| `client/request-roundtrip` | request | the client's request path (NOT_READY retry wrapper, timer, fake child) |
| `client/inbound-dispatch` | frame | child stdout → client peer → lease notification dispatch |
| `client/lease-cycle` | lease | bind, open, working-directory read, release |
| `transport/write-roundtrip` | frame | `DshLeaseTransport.write` over a fake lease: structured frame in, value out |
| `driver/turn-replay` | turn | one driver turn over a lease: model/select, steer, 27 captured `session.event`s, wait, settle — fed as the value the transport already parsed |
| `stack/turn-replay` | turn | the production path: client peer parses a captured turn (35.6 KB, 27 frames), lease notifies, transport hands the driver the value, driver reduces it |
| `worker/turn-replay` | turn | `DshWorkerPool` turn over the fake client + reducer |
| `turn/reducer` | turn | `applyDshTurnEvent` over the captured turn (the shared reducer, no adapter) |
| `engine/turn` | turn | engine turn bookkeeping: compose, telemetry, ledger, callbacks |

The captured turn is the real fixture `packages/daemon/test/fixtures/dsh-0.3.0-rc.1-turn.json`
(two turns inside it are replayed as captured).

## Reading a change

`cpu/op` is what a change moves; `p95 cpu` says how sure one run is, and
`ops/s` is the same number as a rate. `--compare` prints a speedup only for a
scenario present in both files (same name and unit); the geometric mean is over
those.

The unavoidable floor is DSH's own JSON codec: the captured turn is ~185 µs of
`JSON.parse` per turn (and ~152 µs to `JSON.stringify` it), measured by the same
harness on the same host. A scenario that includes that parse cannot beat it,
and a claim about adapter overhead should be read as the distance above it.
