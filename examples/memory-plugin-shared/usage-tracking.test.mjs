import test from "node:test";
import assert from "node:assert/strict";
import { contextUsageSources, deliveredUris, reportUsage, toolUsageSources } from "../agent-hook-plugin/lib/usage-tracking.mjs";

const a = "viking://a", b = "viking://b";
const content = text => ({ content: [{ type: "text", text }] });

test("only retained content is attributed, including native tool formats", () => {
  const entries = [{ uri: a, text: "alpha" }, { uri: b, text: "beta", detail: "uri" }];
  const rendered = `<memory uri="${a}" detail="full">alpha</memory><memory uri="${b}" detail="uri"></memory>`;
  for (const [result, expected] of [
    [{ rendered, entries }, [a]],
    [{ digest: `- alpha fact 来源：${a}\n- stray viking://unknown`, entries }, [a]],
    [{ digest: `- ${a}`, entries }, []],
    [{ rendered, entries, stats: { rewrite: "no_relevant" } }, []],
  ]) assert.deepEqual(contextUsageSources(result).map(source => source.uri), expected);
  assert.deepEqual(deliveredUris("alpha", [{ uri: a, text: "alpha" }, { uri: b, text: "dropped" }]), [a]);
  for (const [name, args, result, expected] of [
    ["read", { uri: a }, content('{"uri":"viking://b","text":"quoted data"}'), [a]],
    ["read", { uri: a }, content(a), []],
    ["read", { uri: a }, { ...content("error"), isError: true }, []],
    ["read", { uris: [a, b] }, content(`=== ${a} ===\nalpha\n=== ${b} ===\nERROR: missing`), [a]],
    ["read", { uris: [a] }, { content: [{ type: "image", data: "image" }] }, [a]],
    ["list", { uri: a }, content("[file] note.md\n  - summary\n[file] pointer.md"), [`${a}/note.md`]],
    ["tree", { uri: a }, content(`Tree of ${a} (depth <= 5, 2 entries):\nsub/\n  - summary`), [`${a}/sub`]],
  ]) assert.deepEqual(toolUsageSources(name, args, result).map(source => source.uri), expected);
});

test("reporting is opt in, batches at fifty and deduplicates each turn", async () => {
  const calls = [], state = {}, uris = Array.from({ length: 51 }, (_, i) => `viking://resources/${i}.md`);
  const fetchJSON = async (path, init) => { calls.push([path, JSON.parse(init.body)]); return { ok: true }; };
  await reportUsage(fetchJSON, {}, { uris, turnId: "t1", state });
  assert.equal(calls.length, 0);
  for (const turnId of ["t1", "t1", "t2"]) await reportUsage(fetchJSON, { recallTrackUsage: true }, { uris, turnId, state });
  assert.deepEqual(calls.map(([, body]) => body.uris.length), [50, 1, 50, 1]);
  assert.ok(calls.every(([path, body]) => path.endsWith("/batch_set_tags")
    && body.tags[0] === "use_count+=1" && body.mode === "append" && body.recursive === false));
  const history = Array.from({ length: 257 }, (_, i) => `history-${i}`);
  const cfg = { recallTrackUsage: true }, options = { uris: [a], state: {}, retainedTurns: history };
  const count = calls.length + history.length;
  for (const turnId of history) await reportUsage(fetchJSON, cfg, { ...options, turnId });
  assert.equal(calls.length, count);
  const restored = JSON.parse(JSON.stringify(options.state));
  for (const turnId of history) await reportUsage(fetchJSON, cfg, { ...options, state: restored, turnId });
  assert.equal(calls.length, count, "serialized live history retains deduplication beyond 256 turns");
  for (const turnId of ["new", "next"]) await reportUsage(fetchJSON, cfg, { ...options, state: restored, turnId,
    retainedTurns: [history.at(-1), turnId] });
  assert.equal(calls.length, count + 2);
  assert.equal(restored.usageRetainedTurns.length, 2);
  assert.ok(Object.keys(restored.usageTurns).length <= 258);
});

test("failed or partial reports never retry and expose loss in logs", async () => {
  const logs = [], options = { uris: [a], turnId: "turn", state: {}, log: (...args) => logs.push(args) };
  let calls = 0;
  for (let i = 0; i < 2; i++) await reportUsage(async () => { calls++; throw new Error("timeout"); }, { recallTrackUsage: true }, options);
  assert.equal(calls, 1);
  assert.equal(logs[0][0], "usage_report_failed");
  await reportUsage(async () => ({ ok: true, result: { items: [{ tags_updated: false }], failed: [{}] } }),
    { recallTrackUsage: true }, { ...options, uris: [a, b], turnId: "partial" });
  assert.deepEqual(logs.at(-1), ["usage_reported", { requested: 2, updated: 0, skipped: 1, failed: 1 }]);
});
