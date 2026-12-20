# DSH bridge fixtures

`dsh-0.3.0-rc.1-turn.json` is a captured stdio trace of one real DSH
0.3.0-rc.1 process running the OVSA overlay: the SDK preset, the bridge and the
sessions plugin. The model route pointed at a local OpenAI-compatible SSE
server, so no key or network was involved. It is not generated from the bridge
handlers; that is the point. `dsh-contract.test.mjs` cross-checks it against the
current handler table, the overlay rows, the settings envelope and the frame
bound, then replays its events through the real worker reader and the real DSH
driver. `sourceRef` records the OVSA revision the capture ran against.

What the capture pins:

- the `superagent/hello` surface DSH actually advertised;
- the daemon's request sequence: `initialize`, settings and credentials, bind,
  create, model select, `session/prompt` + `session/wait`, then
  `session/steer` + `session/wait`;
- the notification shape DSH emitted (`session.status`, `session.event`,
  `assistant/message`, `turn/end`, usage);
- the terminal reason, assistant text, usage and native session id both the
  worker and the driver must produce.

## Regenerate

Run against a checkout of the revision under test, with DSH 0.3.0-rc.1 and
Node >= 24.9:

```sh
cd superagent
node packages/daemon/test/fixtures/capture-dsh-turn.mjs /tmp/ovsa-dsh-turn
node packages/daemon/test/fixtures/normalize-dsh-turn.mjs /tmp/ovsa-dsh-turn/turn-trace.jsonl
node --test packages/daemon/test/dsh-contract.test.mjs
```

`capture-dsh-turn.mjs` writes `turn-trace.jsonl`, `meta.json` and `notes.md` to
the output directory. It starts only local processes and sockets; a failed run
leaves the data directory in place for inspection. Inspect `notes.md` and
`meta.json` before accepting the diff.

A fixture change is a contract change. Bump the file name and the test's
`dshVersion` assertion when the supported DSH version moves; never regenerate
the fixture just to make a failing assertion pass. The live compatibility check
is `npm run check:dsh`, which needs a real DSH and is not part of `npm test`.
