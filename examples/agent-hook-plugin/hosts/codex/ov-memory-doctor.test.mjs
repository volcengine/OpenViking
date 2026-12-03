import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assessHooksFeature,
  assessHookTrust,
  hookTrustEntries,
  parseFeaturesList,
  pluginContentHash,
} from "./ov-memory-doctor.mjs";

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


const TRUST_FIXTURE = {
  hooks: {
    UserPromptSubmit: [
      { matcher: "*", hooks: [{ type: "command", command: "node recall.mjs" }] },
    ],
    Stop: [
      { matcher: "*", hooks: [{ type: "command", command: "node capture.mjs" }] },
      { matcher: "*", hooks: [{ type: "command", command: "node report.mjs" }] },
    ],
  },
};

function trustToml(entries, trustedContentHash = "sha256:current") {
  return Object.fromEntries(entries.map((entry) => [
    `hooks.state."${entry.key}"`,
    { trusted_hash: "sha256:declaration", trusted_content_hash: trustedContentHash },
  ]));
}

test("hookTrustEntries: covers every handler, including the second Stop hook", () => {
  const entries = hookTrustEntries(TRUST_FIXTURE);
  assert.deepEqual(entries.map((entry) => entry.label), [
    "user_prompt_submit:0:0",
    "stop:0:0",
    "stop:1:0",
  ]);
});

test("assessHookTrust: accepts current content hashes for every handler", () => {
  const entries = hookTrustEntries(TRUST_FIXTURE);
  const result = assessHookTrust(trustToml(entries), TRUST_FIXTURE, "sha256:current");
  assert.equal(result.status, "ok");
  assert.match(result.message, /all 3 hooks/);
});

test("assessHookTrust: reports a stale plugin content hash as a failure", () => {
  const entries = hookTrustEntries(TRUST_FIXTURE);
  const toml = trustToml(entries);
  toml[`hooks.state."${entries[1].key}"`].trusted_content_hash = "sha256:old";
  const result = assessHookTrust(toml, TRUST_FIXTURE, "sha256:current");
  assert.equal(result.status, "fail");
  assert.match(result.message, /trust is stale for 1\/3/);
  assert.match(result.fix, /Trust all/);
});

test("assessHookTrust: reports a missing handler trust record", () => {
  const entries = hookTrustEntries(TRUST_FIXTURE);
  const toml = trustToml(entries);
  delete toml[`hooks.state."${entries[2].key}"`];
  const result = assessHookTrust(toml, TRUST_FIXTURE, "sha256:current");
  assert.equal(result.status, "warn");
  assert.match(result.message, /stop:1:0/);
});

test("assessHookTrust: reports declaration-only legacy records as unverifiable", () => {
  const entries = hookTrustEntries(TRUST_FIXTURE);
  const toml = trustToml(entries);
  for (const entry of entries) delete toml[`hooks.state."${entry.key}"`].trusted_content_hash;
  const result = assessHookTrust(toml, TRUST_FIXTURE, "sha256:current");
  assert.equal(result.status, "warn");
  assert.match(result.message, /declaration-only/);
});

test("pluginContentHash: matches Codex's bundle fingerprint format", () => {
  const root = mkdtempSync(join(tmpdir(), "ov-doctor-fingerprint-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "assets"));
    writeFileSync(join(root, "hooks.json"), '{"hooks":{}}');
    writeFileSync(join(root, "scripts", "hook.mjs"), 'console.log("ok")\n');
    writeFileSync(join(root, "assets", "logo.txt"), "logo");
    assert.equal(
      pluginContentHash(root),
      "sha256:a7a98904fb2558618872c47905bfad55d329cbdb968eb12f07d8d66c37800f9e",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
