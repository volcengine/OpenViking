import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { antigravityLauncher } from "../../lib/install/registrations.mjs";
import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import {
  antigravityFindsNode, antigravityNext, createAntigravityHost, quotedNodeNotice, renderAntigravityPlugin,
} from "./antigravity.mjs";
import { EXAMPLES, WIN_HOME } from "./support.test.mjs";

const TEMPLATE = JSON.parse(readFileSync(path.join(EXAMPLES, "agent-hook-plugin", "hosts", "antigravity", "hooks.json"), "utf8"));
const NODE_EXE = "C:\\Program Files\\nodejs\\node.exe";
const quietIo = { stdout: { write() {} }, stderr: { write() {} } };

function winPlatform({ pathDirs = ["C:\\Program Files\\nodejs"], env = {} } = {}) {
  return createPlatform({
    os: "win32",
    env: { USERPROFILE: WIN_HOME, LOCALAPPDATA: `${WIN_HOME}\\AppData\\Local`, PATH: pathDirs.join(";"), PATHEXT: ".COM;.EXE;.BAT;.CMD", ...env },
    execPath: NODE_EXE,
    probe: memoryProbe({ files: [NODE_EXE], caseInsensitive: true, pathFlavour: path.win32 }),
  });
}

// On win32 the cmd literal carries no env prefix; the launcher sets the identity instead.
test("the launcher sets the identity, keeps argv and runs the target", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "ov-ag-launcher- '"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "real hook.mjs");
  writeFileSync(target, "process.stdout.write(JSON.stringify([process.argv.slice(2), process.env.OPENVIKING_INTEGRATION_ID, process.env.OPENVIKING_INTEGRATION_VERSION, process.env.OPENVIKING_HOOK_SOURCE]));\n");
  const launcher = path.join(dir, "hook.mjs");
  writeFileSync(launcher, antigravityLauncher({ version: "1.2.3", target }));
  const run = spawnSync(process.execPath, [launcher, "session-start", "antigravity"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), [["session-start", "antigravity"], "openviking-memory", "1.2.3", "antigravity"]);
});

test("win32 without node on PATH: a quoted node.exe literal, agy's version read for the floor notice", async () => {
  const root = `${WIN_HOME}\\.openviking\\agent-integrations\\antigravity`;
  const noNode = winPlatform({ pathDirs: ["C:\\Windows"] });
  const rendered = renderAntigravityPlugin({ platform: noNode, template: TEMPLATE, root, nodeBin: noNode.nodeBin, version: "1", nodeOnPath: false });
  assert.equal(rendered.hooks["openviking-memory"].SessionStart[0].command, '"C:/Program Files/nodejs/node.exe" ./scripts/hook.mjs session-start antigravity');

  const ctx = createContext({ platform: noNode, lang: "en", io: quietIo });
  assert.equal(quotedNodeNotice(ctx, { nodeOnPath: true, agyVersion: "1.0.0" }), null);
  assert.equal(quotedNodeNotice(ctx, { nodeOnPath: false, agyVersion: "1.10.0" }), null);
  assert.equal(quotedNodeNotice(ctx, { nodeOnPath: false, agyVersion: "1.5.7" }).kind, "notDone");
  assert.equal(quotedNodeNotice(ctx, { nodeOnPath: false, agyVersion: null }).kind, "info");

  // agy is asked only when node is not on PATH, and a failing or odd agy does not stop the run.
  for (const [platform, answer, asked] of [
    [winPlatform(), { status: 0, stdout: "1.5.3\n" }, 0],
    [noNode, { status: 0, stdout: "1.5.3\n" }, 1],
    [noNode, { status: 1, stdout: "", stderr: "boom" }, 1],
    [noNode, { status: 0, stdout: "agy (dev build)\n" }, 1],
  ]) {
    const calls = [];
    await createAntigravityHost().prepare({ platform, hasCli: (name) => name === "agy", runCli: async (...args) => { calls.push(args); return answer; } });
    assert.equal(calls.length, asked);
  }
});

test("win32: an fnm per-shell node does not count as node on PATH; the hooks get the resolved node.exe", () => {
  const link = `${WIN_HOME}\\AppData\\Local\\fnm_multishells\\123_456\\node.exe`;
  const real = `${WIN_HOME}\\AppData\\Roaming\\fnm\\node-versions\\v22.12.0\\installation\\node.exe`;
  const platform = createPlatform({
    os: "win32",
    env: { USERPROFILE: WIN_HOME, PATH: `${WIN_HOME}\\AppData\\Local\\fnm_multishells\\123_456;C:\\Windows`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    execPath: link,
    probe: memoryProbe({ files: [link, real], links: { [link]: real }, caseInsensitive: true, pathFlavour: path.win32 }),
  });
  assert.equal(platform.which("node"), link);
  assert.equal(antigravityFindsNode(platform), false);
  assert.equal(antigravityFindsNode(winPlatform()), true);
  assert.equal(platform.nodeBin, real);
});

test("win32: a Node.js install.ps1 just installed needs Antigravity restarted", () => {
  const ctxFor = (env) => createContext({ platform: winPlatform({ env }), lang: "en", io: quietIo });
  assert.equal(antigravityNext(ctxFor({})), "start a new conversation in the Antigravity app or agy");
  assert.equal(antigravityNext(ctxFor({ OPENVIKING_NODE_SOURCE: "zip" })), "restart Antigravity, then start a new conversation");
});
