import test from "node:test";
import assert from "node:assert/strict";
import { contextUsageSources, deliveredUris, reportUsage, toolUsageSources } from "../agent-hook-plugin/lib/usage-tracking.mjs";

test("only content surviving final delivery contributes a source URI", () => {
  const entries = [{ uri: "viking://a", text: "alpha" }, { uri: "viking://b", text: "beta" }];
  const rendered = '<memory uri="viking://a" detail="full">alpha</memory>\n<memory uri="viking://b" detail="uri"></memory>';
  assert.deepEqual(deliveredUris(rendered, contextUsageSources({ rendered, entries })), ["viking://a"]);
  const digest = "- alpha fact 来源：viking://a\n- stray viking://unknown";
  assert.deepEqual(deliveredUris(digest, contextUsageSources({ rendered, digest, entries })), ["viking://a"]);
  assert.deepEqual(contextUsageSources({ rendered, entries, stats: { rewrite: "no_relevant" } }), []);
  assert.deepEqual(contextUsageSources({ digest: "- viking://a", entries }), []);
  assert.deepEqual(deliveredUris("", [{ uri: "viking://a", text: "alpha" }]), []);
  assert.deepEqual(deliveredUris("alpha", [{ uri: "viking://a", text: "alpha" }, { uri: "viking://a", text: "alpha" }]), ["viking://a"]);
  assert.deepEqual(toolUsageSources("read", { uri: "viking://a" }, { content: [{ type: "text", text: "alpha" }] }), [{ uri: "viking://a", text: "alpha" }]);
  assert.deepEqual(toolUsageSources("read", { uri: "viking://a" }, { content: [{ type: "text", text: '{"uri":"viking://b","text":"embedded data"}' }] }).map(source => source.uri), ["viking://a"]);
  assert.deepEqual(toolUsageSources("read", { uri: "viking://a" }, { content: [{ type: "text", text: '=== viking://b ===\nA quoted example.' }] }).map(source => source.uri), ["viking://a"]);
  assert.deepEqual(toolUsageSources("glob", {}, { uris: ["viking://a"] }), []);
  assert.deepEqual(toolUsageSources("read", { uri: "viking://a" }, { isError: true, content: [{ type: "text", text: "failed" }] }), []);
  assert.deepEqual(toolUsageSources("read", { uri: "viking://a" }, { content: [{ type: "text", text: "viking://a" }] }), []);
  const search = '- [memory 90%] viking://a tags=["team=x"]\n    alpha mentions viking://b\n- [memory 80%] viking://c tags=[]\n    (no abstract)';
  assert.deepEqual(toolUsageSources("search", {}, { content: [{ type: "text", text: search }] }).map(source => source.uri), ["viking://a"]);
  assert.deepEqual(toolUsageSources("read", { uris: ["viking://a", "viking://b"] }, { content: [{ type: "text", text: "=== viking://a ===\nalpha\n\n=== viking://b ===\nERROR: missing" }] }).map(source => source.uri), ["viking://a"]);
  const image = { type: "image", data: "base64-image", mimeType: "image/png" };
  assert.deepEqual(toolUsageSources("read", { uris: ["viking://image.png"] }, { content: [image] }).map(source => source.uri), ["viking://image.png"]);
  assert.deepEqual(toolUsageSources("read", { uris: "viking://a" }, { content: [{ type: "text", text: "alpha" }] }).map(source => source.uri), ["viking://a"]);
  assert.deepEqual(toolUsageSources("list", { uri: "viking://resources" }, { content: [{ type: "text", text: "[file] a.md\n  - alpha\n[file] b.md" }] }).map(source => source.uri), ["viking://resources/a.md"]);
  assert.deepEqual(toolUsageSources("tree", { uri: "viking://resources" }, { content: [{ type: "text", text: "Tree of viking://resources (depth <= 5, 2 entries):\nsub/\n  - directory summary\n  a.md (8 B)\n    - alpha" }] }).map(source => source.uri), ["viking://resources/sub", "viking://resources/sub/a.md"]);
});

test("usage is opt in, batches at fifty and attempts each URI only once per turn", async () => {
  const calls = [];
  const fetchJSON = async (path, init, options) => {
    calls.push({ path, body: JSON.parse(init.body), options });
    return { ok: true, result: { items: JSON.parse(init.body).uris.map(uri => ({ uri, tags_updated: true })), failed: [] } };
  };
  const state = {};
  const uris = Array.from({ length: 51 }, (_, i) => `viking://resources/${i}.md`);
  await reportUsage(fetchJSON, {}, { uris, turnId: "t1", state });
  assert.equal(calls.length, 0);
  await reportUsage(fetchJSON, { recallTrackUsage: true }, { uris, turnId: "t1", state });
  assert.deepEqual(calls.map(c => c.body.uris.length), [50, 1]);
  assert.ok(calls.every(c => c.path === "/api/v1/content/batch_set_tags"));
  assert.ok(calls.every(c => c.body.mode === "append" && c.body.recursive === false));
  assert.ok(calls.every(c => JSON.stringify(c.body.tags) === '["use_count+=1"]'));
  await reportUsage(fetchJSON, { recallTrackUsage: true }, { uris, turnId: "t1", state });
  assert.equal(calls.length, 2);
  await reportUsage(fetchJSON, { recallTrackUsage: true }, { uris: uris.slice(0, 1), turnId: "t2", state });
  assert.equal(calls.length, 3);
});

test("uncertain or partial reporting never throws or retries and reports loss", async () => {
  const state = {}, logs = [];
  let calls = 0;
  const fetchJSON = async () => { calls++; throw new Error("timeout"); };
  const options = { uris: ["viking://a"], turnId: "turn", state, log: (...args) => logs.push(args) };
  await reportUsage(fetchJSON, { recallTrackUsage: true }, options);
  await reportUsage(fetchJSON, { recallTrackUsage: true }, options);
  assert.equal(calls, 1);
  assert.ok(logs.some(([name]) => name === "usage_report_failed"));
  await reportUsage(async () => ({ ok: true, result: {
    items: [{ uri: "viking://a", tags_updated: false }],
    failed: [{ uri: "viking://b", error: { code: "PERMISSION_DENIED" } }],
  } }), { recallTrackUsage: true }, {
    uris: ["viking://a", "viking://b"], turnId: "partial", state: {},
    log: (...args) => logs.push(args),
  });
  assert.ok(logs.some(([name, details]) => name === "usage_reported"
    && details.updated === 0 && details.skipped === 1 && details.failed === 1));
});
