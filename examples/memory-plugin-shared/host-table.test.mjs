// The host events table and the host differences table in both
// capability-reference pages are what host-table.mjs prints. The in-process
// hosts import their generated `shared/` copy of the library, so on a fresh
// checkout run `node examples/memory-plugin-shared/sync.mjs` first, as the CI
// does. Fix a failure by pasting the generator's output between the markers:
// `node examples/memory-plugin-shared/host-table.mjs --lang <lang>` for
// host-table, the same with `--deltas` for host-deltas.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { hostDeltasTable, hostSummaries, hostTable } from "./host-table.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const BLOCKS = { "host-table": hostTable, "host-deltas": hostDeltasTable };

for (const lang of ["en", "zh"]) {
  const page = readFileSync(join(ROOT, "docs", lang, "agent-integrations", "16-capability-reference.md"), "utf8");
  for (const [marker, generate] of Object.entries(BLOCKS)) {
    test(`${lang} capability reference carries the generated ${marker} block`, async () => {
      const found = page.match(new RegExp(`<!-- ${marker}:start -->\\n([\\s\\S]*?)\\n<!-- ${marker}:end -->`));
      assert.ok(found, `${marker} markers missing`);
      assert.equal(found[1], await generate(lang));
    });
  }
}

test("--json describes every host with a stable shape", async () => {
  const summaries = await hostSummaries();
  const STAGES = ["start", "prompt", "turnEnd", "compactSoon", "compacted", "end", "toolCall", "toolResult"];
  const DELTAS = {
    sessionEnd: ["none", "neverRuns"],
    compaction: ["afterOnly", "none"],
    profileAt: ["firstPrompt"],
    historySession: ["explicit"],
    peer: ["counterpart"],
    guard: ["none", "readOnly", "noWrite", "noShellNotice"],
    writes: ["inHook", "inProcess"],
  };
  assert.equal(new Set(summaries.map((host) => host.id)).size, summaries.length);
  for (const host of summaries) {
    assert.deepEqual(Object.keys(host), ["id", "name", "sessionPrefix", "runs", "stages", "guard", "facts", "detach", "deltas"]);
    // Every id but pi's is spelled differently from the product name.
    if (host.id !== "pi") assert.notEqual(host.name, host.id, `${host.id} has no display name`);
    assert.ok(["hook", "inProcess"].includes(host.runs));
    assert.deepEqual(Object.keys(host.stages), STAGES.filter((stage) => stage in host.stages));
    assert.deepEqual(Object.keys(host.guard), ["level", "reads", "writes", "shell", "events"]);
    assert.deepEqual(Object.keys(host.facts), Object.keys(host.facts).sort());
    assert.equal(typeof host.detach, "boolean");
    assert.deepEqual(Object.keys(host.deltas), Object.keys(DELTAS).filter((key) => key in host.deltas));
    for (const [key, value] of Object.entries(host.deltas)) assert.ok(DELTAS[key].includes(value), `${host.id}: ${key}=${value}`);
    assert.equal(host.deltas.guard, host.guard.level === "full" ? undefined : host.guard.level);
  }
  // A guard wired through a hook entry of its own counts, and a host without one stays bare.
  const byId = Object.fromEntries(summaries.map((host) => [host.id, host]));
  assert.equal(byId.copilot.guard.level, "full");
  assert.deepEqual(byId.cursor.guard.events, ["beforeReadFile"]);
  assert.equal(byId.codex.guard.level, "none");
  // Cursor maps sessionEnd, but the event never runs a hook: the table must not read as baseline.
  assert.equal(byId.cursor.deltas.sessionEnd, "neverRuns");
  assert.equal(byId.hermes.runs, "hook");
  assert.equal(byId.hermes.deltas.writes, "inHook");
  assert.equal(byId.hermes.deltas.peer, "counterpart");
  assert.equal(byId.openclaw.deltas.peer, "counterpart");
  assert.equal(byId.magpie.deltas.peer, undefined);
  assert.deepEqual(JSON.parse(JSON.stringify(summaries)), summaries);
});
