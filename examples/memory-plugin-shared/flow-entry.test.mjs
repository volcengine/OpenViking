import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { importSpecifiers } from "./sync.mjs";

const entry = new URL("../agent-hook-plugin/lib/flow/entry.mjs", import.meta.url);

test("hook processes read argv events and stdin payloads and preserve worker identity", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ov-flow-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "run.mjs");
  writeFileSync(script, `import { runHookProcess } from ${JSON.stringify(entry.href)};
await runHookProcess({
  id: "entry-test", sessionPrefix: "et-", events: { prompt: "prompt" },
  read: (_event, payload) => ({ cwd: null, sessionId: "s1", prompt: payload.prompt }),
  emit: (event, output, payload) => ({ event, output, payload, workerEvent: process.env.OPENVIKING_HOOK_EVENT, workerHost: process.env.OPENVIKING_HOOK_SOURCE }),
});`);
  for (const [args, input, payload] of [[["prompt"], '{"prompt":"hello"}', { prompt: "hello" }], [[], "malformed", {}]]) {
    const output = JSON.parse(execFileSync(process.execPath, [script, ...args], {
      input, encoding: "utf8", env: { ...process.env, OPENVIKING_MEMORY_ENABLED: "0", OPENVIKING_HOOK_EVENT: "prompt" },
    }));
    assert.deepEqual(output, { event: "prompt", output: {}, payload, workerEvent: "prompt", workerHost: "entry-test" });
  }
});

test("the in-process flow closure contains neither entry nor child_process", () => {
  const seen = new Set();
  function walk(path) {
    if (seen.has(path)) return;
    seen.add(path);
    const source = readFileSync(path, "utf8");
    for (const specifier of importSpecifiers(source)) {
      assert.ok(!specifier.includes("child_process"), `${path} imports ${specifier}`);
      if (specifier.startsWith(".") && !specifier.endsWith(".json")) walk(resolve(dirname(path), specifier));
    }
  }
  walk(fileURLToPath(new URL("../agent-hook-plugin/lib/flow/index.mjs", import.meta.url)));
  assert.ok(seen.size > 10, "verify the transitive closure, not only index");
  assert.ok(!seen.has(fileURLToPath(entry)));
});
