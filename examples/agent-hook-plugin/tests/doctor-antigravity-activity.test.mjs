import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const repoPluginRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

function makeTestEnv(home) {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("OPENVIKING_")),
  );
  return { ...base, HOME: home, PATH: dirname(process.execPath) };
}

function installAntigravity(home) {
  const pluginRoot = join(home, ".openviking", "agent-integrations", "antigravity");
  cpSync(repoPluginRoot, pluginRoot, { recursive: true });
  writeFileSync(
    join(pluginRoot, "integration.json"),
    JSON.stringify({ schemaVersion: 1, client: "antigravity", id: "openviking-memory" }),
  );
  writeFileSync(
    join(home, ".openviking", "ovcli.conf"),
    JSON.stringify({ url: "http://127.0.0.1:1933", account: "default", user: "default" }),
  );

  const pluginDir = join(home, ".gemini", "config", "plugins", "openviking-memory");
  mkdirSync(pluginDir, { recursive: true });
  const hookScript = join(pluginRoot, "scripts", "hook.mjs");
  const quote = (value) => `'${String(value).replace(/'/g, `'"'"'`)}'`;
  const cmd = (event) => `OPENVIKING_INTEGRATION_ID='openviking-memory' OPENVIKING_HOOK_SOURCE='antigravity' ${quote(process.execPath)} ${quote(hookScript)} ${event} antigravity # openviking-memory`;
  writeFileSync(
    join(pluginDir, "hooks.json"),
    JSON.stringify({
      "openviking-memory": {
        SessionStart: [{ type: "command", command: cmd("session-start"), timeout: 30 }],
        PreInvocation: [{ type: "command", command: cmd("pre-invocation"), timeout: 20 }],
        Stop: [{ type: "command", command: cmd("stop"), timeout: 30 }],
      },
    }),
  );
  writeFileSync(
    join(pluginDir, "mcp_config.json"),
    JSON.stringify({
      mcpServers: {
        openviking: {
          command: process.execPath,
          args: [join(pluginRoot, "servers", "mcp-proxy.mjs")],
          env: { OPENVIKING_HOOK_SOURCE: "antigravity" },
        },
      },
    }),
  );

  return { pluginRoot, pluginDir };
}

function runDoctor(pluginRoot, home) {
  return spawnSync(process.execPath, [join(pluginRoot, "scripts", "ov-memory-doctor.mjs"), "antigravity", "--offline", "--json", "--no-color"], {
    env: makeTestEnv(home),
    encoding: "utf8",
  });
}

const activityFindings = (run) => JSON.parse(run.stdout).sections.find((s) => s.title === "Recent activity").findings;
const neverCaptured = (run) => activityFindings(run).some((f) => f.title.includes("no session has ever captured a turn"));

const settledCursor = { lastTurnId: "0", capturedTurnIds: ["turn-0"] };
const idleState = { lastStep: -1 };
const activityCases = [
  { name: "a legacy Antigravity session that captured step zero", state: { lastStep: 0 }, warn: false },
  { name: "legacy Antigravity sessions that never reached a step", state: idleState, warn: true },
  {
    name: "a current session with a sent or queued message",
    state: { cursor: settledCursor, capturedSinceCommit: 1 }, warn: false,
  },
  {
    name: "a current session that installed its remote policy after sending",
    state: { cursor: settledCursor, capturedSinceCommit: 0, commitPolicy: JSON.stringify({ keep_recent_count: 0 }) },
    warn: false,
  },
  {
    name: "a session that first captured at a commit boundary",
    state: { cursor: settledCursor, capturedSinceCommit: 0, hasCapturedTurn: true }, warn: false,
  },
  {
    name: "a current session whose keyword filter skipped every turn",
    state: { cursor: settledCursor }, warn: true,
  },
];

for (const { name, state, warn } of activityCases) {
  test(`Antigravity capture diagnostic for ${name}`, (t) => {
    const home = mkdtempSync(join(tmpdir(), "ov-doctor-ag-activity-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const { pluginRoot } = installAntigravity(home);
    const stateDir = join(home, ".openviking", "hook-state", "antigravity");
    mkdirSync(stateDir, { recursive: true });
    // Four sessions reach the warning threshold. Only the first can show activity.
    for (const [index, session] of [state, idleState, idleState, idleState].entries()) {
      writeFileSync(join(stateDir, `conv-${index}.json`), JSON.stringify({ version: 1, ...session }));
    }
    const run = runDoctor(pluginRoot, home);
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.equal(neverCaptured(run), warn);
  });
}
