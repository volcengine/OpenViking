import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { assessHooksFeature, parseFeaturesList } from "./ov-memory-doctor.mjs";

test("parseFeaturesList: parses standard codex features list output", () => {
  const sample = `
hooks                                    stable             true
plugin_hooks                             removed            false
plugins                                  stable             true
apply_patch_preserve_line_endings        under development  false
`;
  const map = parseFeaturesList(sample);
  assert.equal(map.size, 4);
  assert.deepEqual(map.get("hooks"), { stage: "stable", enabled: true });
  assert.deepEqual(map.get("plugin_hooks"), { stage: "removed", enabled: false });
  assert.deepEqual(map.get("plugins"), { stage: "stable", enabled: true });
  assert.deepEqual(map.get("apply_patch_preserve_line_endings"), { stage: "under development", enabled: false });
});

test("assessHooksFeature: modern Codex with explicit hooks = true in toml", () => {
  const res = assessHooksFeature({ hooks: true });
  assert.equal(res.status, "ok");
  assert.equal(res.message, "[features] hooks = true");
});

test("assessHooksFeature: legacy Codex with explicit plugin_hooks = true in toml", () => {
  const res = assessHooksFeature({ plugin_hooks: true });
  assert.equal(res.status, "ok");
  assert.match(res.message, /\[features\] plugin_hooks = true \(legacy/);
});

test("assessHooksFeature: both hooks = true and plugin_hooks = true in toml", () => {
  const res = assessHooksFeature({ hooks: true, plugin_hooks: true });
  assert.equal(res.status, "ok");
  assert.equal(res.message, "[features] hooks = true");
});

test("assessHooksFeature: hooks explicitly false in toml", () => {
  const res = assessHooksFeature({ hooks: false });
  assert.equal(res.status, "fail");
  assert.match(res.message, /hooks disabled in \[features\]/);
  assert.match(res.fix, /set hooks = true/);
});

test("assessHooksFeature: explicit hooks overrides legacy config and live state", () => {
  for (const hooks of [true, false]) {
    const cliFeatures = new Map([["hooks", { stage: "stable", enabled: !hooks }]]);
    const res = assessHooksFeature({ hooks, plugin_hooks: !hooks }, cliFeatures);
    assert.equal(res.status, hooks ? "ok" : "fail");
    assert.match(res.message, hooks ? /\[features\] hooks = true/ : /hooks disabled in \[features\]/);
  }
});

test("assessHooksFeature: live hooks overrides conflicting legacy config", () => {
  for (const enabled of [true, false]) {
    const cliFeatures = new Map([["hooks", { stage: "stable", enabled }]]);
    const res = assessHooksFeature({ plugin_hooks: !enabled }, cliFeatures);
    assert.equal(res.status, enabled ? "ok" : "fail");
    assert.match(res.message, enabled ? /hooks enabled by default/ : /hooks feature is disabled in Codex/);
  }
});

test("assessHooksFeature: legacy config applies when CLI has no modern hooks entry", () => {
  for (const enabled of [true, false]) {
    const cliFeatures = new Map([["plugin_hooks", { stage: "experimental", enabled }]]);
    const res = assessHooksFeature({ plugin_hooks: enabled }, cliFeatures);
    assert.equal(res.status, enabled ? "ok" : "fail");
    assert.match(res.message, /plugin_hooks/);
  }
});

test("assessHooksFeature: plugin_hooks explicitly false in toml", () => {
  const res = assessHooksFeature({ plugin_hooks: false });
  assert.equal(res.status, "fail");
  assert.match(res.message, /hooks disabled in \[features\]/);
});

test("assessHooksFeature: unset in toml, but CLI probe reports hooks enabled (stable default)", () => {
  const cliFeatures = new Map([["hooks", { stage: "stable", enabled: true }]]);
  const res = assessHooksFeature({}, cliFeatures);
  assert.equal(res.status, "ok");
  assert.match(res.message, /hooks enabled by default \(Codex stage: stable\)/);
});

test("assessHooksFeature: unset in toml, but CLI probe reports hooks disabled", () => {
  const cliFeatures = new Map([["hooks", { stage: "under development", enabled: false }]]);
  const res = assessHooksFeature({}, cliFeatures);
  assert.equal(res.status, "fail");
  assert.match(res.message, /hooks feature is disabled in Codex/);
});

test("assessHooksFeature: unset in toml and CLI probe unavailable (fallback to info)", () => {
  const resEmpty = assessHooksFeature({}, null);
  assert.equal(resEmpty.status, "info");
  assert.match(resEmpty.message, /\[features\] hooks is not set/);
  assert.match(resEmpty.fix, /hooks = true/);

  const resUndef = assessHooksFeature(undefined, null);
  assert.equal(resUndef.status, "info");
  assert.match(resUndef.message, /\[features\] hooks is not set/);
});

const sqlite = process.getBuiltinModule?.("node:sqlite");
test("offline doctor warns about recent Codex plugin failures without printing logs", { skip: !sqlite }, t => {
  const home = mkdtempSync(join(tmpdir(), "ov-doctor-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const doctor = fileURLToPath(new URL("./ov-memory-doctor.mjs", import.meta.url));
  function activity() {
    const result = spawnSync(process.execPath, [doctor, "--offline", "--json"], {
      cwd: home, encoding: "utf8",
      env: { HOME: home, USERPROFILE: home, CODEX_HOME: home, PATH: home },
    });
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker/);
    return JSON.parse(result.stdout).sections.find(s => s.title === "Recent activity").findings
      .filter(f => f.level === "warn" && /Codex plugin hook/.test(f.title));
  }

  assert.deepEqual(activity(), []);
  const db = new sqlite.DatabaseSync(join(home, "logs_2.sqlite"));
  t.after(() => db.close());
  db.exec("CREATE TABLE logs (id INTEGER PRIMARY KEY, ts INTEGER, target TEXT, feedback_log_body TEXT)");
  const insert = db.prepare("INSERT INTO logs (ts, target, feedback_log_body) VALUES (?, 'codex_hook_timing', ?)");
  const now = Math.floor(Date.now() / 1000);
  const failed = "hook_timing event=Stop source=plugin status=Failed failed=true private-marker";
  insert.run(now - 90000, failed);
  insert.run(now, failed.replace("source=plugin", "source=user"));
  insert.run(now, failed.replace("source=plugin", "source=plugin plugin=other"));
  insert.run(now, "hook_timing event=Stop source=plugin status=Completed failed=false");
  assert.deepEqual(activity(), []);
  insert.run(now, failed);
  assert.equal(activity().length, 1);
  db.exec("DELETE FROM logs");
  insert.run(now, failed.replace("source=plugin", 'source="plugin" plugin="openviking-memory"'));
  assert.equal(activity().length, 1);
  db.exec("DROP TABLE logs");
  assert.deepEqual(activity(), []);
});
