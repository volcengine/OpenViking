import { test } from "node:test";
import assert from "node:assert/strict";
import OpenViking from "../index.mjs";
import { onRequest, onResponse } from "../hooks.mjs";

test("memory-only mode keeps hooks available when the MCP catalog is unavailable", async (t) => {
  const previous = process.env.OPENVIKING_CLI_CONFIG_FILE;
  process.env.OPENVIKING_CLI_CONFIG_FILE = `/missing-magpie-config-${process.pid}`;
  t.after(() => { if (previous === undefined) delete process.env.OPENVIKING_CLI_CONFIG_FILE; else process.env.OPENVIKING_CLI_CONFIG_FILE = previous; });
  const hooks = await OpenViking({}, { modelsEnabled: false });
  assert.deepEqual(hooks, { tool: {} });
  assert.equal(globalThis[Symbol.for("openviking.magpie-models.adapter.v1")], undefined);
});
test("model-only mode starts independently and does not register memory tools", async () => {
  const key = Symbol.for("openviking.magpie-models.adapter.v1");
  try {
    const hooks = await OpenViking({}, { memoryEnabled: false });
    assert.deepEqual(hooks, {});
    assert.equal(typeof globalThis[key], "function");
  } finally { globalThis[key]?.(); delete globalThis[key]; }
});
test("both features can be disabled and invalid flags fail open without starting features", async () => {
  assert.deepEqual(await OpenViking({}, { memoryEnabled: false, modelsEnabled: false }), {});
  assert.deepEqual(await OpenViking({}, { memoryEnabled: "false" }), { tool: {} });
  assert.deepEqual(await OpenViking({}, { modelsEnabled: "false" }), { tool: {} });
});
test("disabled memory hooks skip before reading credentials or processing capture", async () => {
  const reports = [];
  const ctx = { options: { memoryEnabled: false }, state: { capture: { invalid: true } }, report: (...args) => reports.push(args) };
  assert.equal(await onRequest({ messages: [] }, ctx), undefined);
  assert.equal(await onResponse({}, ctx), undefined);
  assert.deepEqual(reports, [["skipped", 0]]);
  assert.deepEqual(ctx.state, { capture: { invalid: true } });
});
