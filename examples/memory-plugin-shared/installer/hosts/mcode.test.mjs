import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import mcode from "./mcode.mjs";
import { EXAMPLES, selection } from "./support.test.mjs";

const posixOnly = { skip: process.platform === "win32" && "MiniMax Code is installed on macOS and Linux only" };
const FOREIGN_HOOK = { matcher: "bash", hooks: [{ type: "command", command: "echo theirs" }] };
const FOREIGN_SERVER = { command: "other-mcp", args: ["--stdio"] };

/** A Linux context over a fresh temp home; `env` adds to (or, with "", unsets) the environment. */
function setup(t, env = {}) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-mcode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ os: "linux", env: { ...process.env, HOME: home, OPENVIKING_HOME: "", MINIMAX_DATA_DIR: "", ...env } });
  const bundle = { mode: "dev", root: EXAMPLES, plannedRoot: EXAMPLES, ensure: async () => EXAMPLES, dir: (s) => path.join(EXAMPLES, s) };
  const out = [];
  const io = { stdout: { write: (s) => out.push(s) }, stderr: { write: (s) => out.push(s) }, color: false };
  const ctx = createContext({ platform, io, bundle, state: { sourceMode: "dev" } });
  ctx.confirm();
  const sel = selection(platform, "mcode");
  const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
  const write = (file, value) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
  };
  return { home, ctx, sel, out, read, write };
}

const ours = (list = []) => list.filter((group) => JSON.stringify(group).includes("openviking-memory"));
const record = (ctx) => JSON.parse(fs.readFileSync(path.join(ctx.paths.integration("mcode"), "integration.json"), "utf8")).hooksBefore;

test("install into an existing hooks.json keeps foreign hooks and top-level keys, and a re-install changes nothing", posixOnly, async (t) => {
  const { ctx, sel, read, write } = setup(t);
  write(sel.paths.hooks, { theme: "dark", hooks: { PreToolUse: [FOREIGN_HOOK] } });
  write(sel.paths.mcp, { mcpServers: { other: FOREIGN_SERVER } });

  assert.deepEqual(await mcode.install(ctx, sel), { status: "done" });
  const hooks = read(sel.paths.hooks);
  assert.equal(hooks.theme, "dark");
  assert.equal(hooks.enabled, true);
  assert.deepEqual(hooks.hooks.PreToolUse[0], FOREIGN_HOOK);
  assert.equal(ours(hooks.hooks.SessionStart).length, 1);
  const mcp = read(sel.paths.mcp);
  assert.deepEqual(mcp.mcpServers.other, FOREIGN_SERVER);
  assert.match(JSON.stringify(mcp.mcpServers.openviking), /mcp-proxy\.mjs/);

  const first = [fs.readFileSync(sel.paths.hooks, "utf8"), fs.readFileSync(sel.paths.mcp, "utf8")];
  assert.deepEqual(await mcode.install(ctx, sel), { status: "done" });
  assert.deepEqual([fs.readFileSync(sel.paths.hooks, "utf8"), fs.readFileSync(sel.paths.mcp, "utf8")], first);
  assert.deepEqual(record(ctx), { exists: true });

  assert.deepEqual(await mcode.uninstall(ctx, sel), { status: "done" });
  assert.deepEqual(read(sel.paths.hooks), { theme: "dark", hooks: { PreToolUse: [FOREIGN_HOOK] }, version: 1 });
  assert.deepEqual(read(sel.paths.mcp), { mcpServers: { other: FOREIGN_SERVER } });
});

test("a re-install removes the SubagentStop entry an earlier build installed and keeps a foreign one", posixOnly, async (t) => {
  const { ctx, sel, read, write } = setup(t);
  await mcode.install(ctx, sel);
  const hooks = read(sel.paths.hooks);
  const stale = JSON.parse(JSON.stringify(ours(hooks.hooks.SessionStart)[0]).replace("session-start", "subagent-stop"));
  hooks.hooks.SubagentStop = [FOREIGN_HOOK, stale];
  write(sel.paths.hooks, hooks);

  await mcode.install(ctx, sel);
  assert.deepEqual(read(sel.paths.hooks).hooks.SubagentStop, [FOREIGN_HOOK]);
});

for (const [label, before, warns] of [
  ["absent", {}, false],
  ["false", { enabled: false }, true],
  ["true", { enabled: true }, false],
]) {
  test(`enabled ${label} before the install is recorded, survives a re-install and comes back on uninstall`, posixOnly, async (t) => {
    const { ctx, sel, out, read, write } = setup(t);
    write(sel.paths.hooks, { ...before, hooks: { Stop: [FOREIGN_HOOK] } });

    await mcode.install(ctx, sel);
    assert.equal(read(sel.paths.hooks).enabled, true);
    assert.deepEqual(record(ctx), { exists: true, ...before });
    assert.equal(/"enabled": false/.test(out.join("")), warns);
    // A re-install must not take our own `true` for the user's value.
    await mcode.install(ctx, sel);
    assert.deepEqual(record(ctx), { exists: true, ...before });

    await mcode.uninstall(ctx, sel);
    const hooks = read(sel.paths.hooks);
    assert.deepEqual(hooks.hooks, { Stop: [FOREIGN_HOOK] });
    assert.equal("enabled" in hooks, "enabled" in before);
    assert.equal(hooks.enabled, before.enabled);
  });
}

test("no warning when enabled is false but only OpenViking's hooks are in the file", posixOnly, async (t) => {
  const { ctx, sel, out, write } = setup(t);
  write(sel.paths.hooks, { enabled: false });
  await mcode.install(ctx, sel);
  assert.doesNotMatch(out.join(""), /"enabled": false/);
});

test("uninstall leaves an enabled value the user changed after the install", posixOnly, async (t) => {
  const { ctx, sel, read, write } = setup(t);
  write(sel.paths.hooks, { hooks: { Stop: [FOREIGN_HOOK] } });
  await mcode.install(ctx, sel);
  write(sel.paths.hooks, { ...read(sel.paths.hooks), enabled: false });
  await mcode.uninstall(ctx, sel);
  assert.equal(read(sel.paths.hooks).enabled, false);
});

test("install with no hooks.json creates it, and uninstall deletes only that file", posixOnly, async (t) => {
  const { ctx, sel, read } = setup(t);
  await mcode.install(ctx, sel);
  assert.deepEqual(record(ctx), { exists: false });
  assert.equal(read(sel.paths.hooks).enabled, true);
  await mcode.uninstall(ctx, sel);
  assert.equal(fs.existsSync(sel.paths.hooks), false);
  assert.equal(fs.existsSync(ctx.paths.integration("mcode")), false);
});

test("uninstall keeps a hooks.json the install created once the user has added hooks to it", posixOnly, async (t) => {
  const { ctx, sel, read, write } = setup(t);
  await mcode.install(ctx, sel);
  const hooks = read(sel.paths.hooks);
  hooks.hooks.Stop.push(FOREIGN_HOOK);
  write(sel.paths.hooks, hooks);
  await mcode.uninstall(ctx, sel);
  assert.deepEqual(read(sel.paths.hooks).hooks, { Stop: [FOREIGN_HOOK] });
  assert.equal(read(sel.paths.hooks).enabled, true);
});

// `--uninstall --yes` picks every detected harness, so it reaches a MiniMax Code OpenViking never touched.
test("uninstall without an install leaves the user's hooks.json, mcp.json and their .bak files as they were", posixOnly, async (t) => {
  const { ctx, sel } = setup(t);
  const files = {
    [sel.paths.hooks]: `${JSON.stringify({ enabled: false, theme: "dark", hooks: { Stop: [FOREIGN_HOOK] } }, null, 4)}\n`,
    [`${sel.paths.hooks}.bak`]: "the user's own backup\n",
    [sel.paths.mcp]: `${JSON.stringify({ mcpServers: { other: FOREIGN_SERVER } }, null, 4)}\n`,
    [`${sel.paths.mcp}.bak`]: "another backup of theirs\n",
  };
  fs.mkdirSync(path.dirname(sel.paths.hooks), { recursive: true });
  for (const [file, text] of Object.entries(files)) {
    fs.writeFileSync(file, text);
    fs.chmodSync(file, 0o644);
  }
  assert.deepEqual(await mcode.uninstall(ctx, sel), { status: "done" });
  for (const [file, text] of Object.entries(files)) {
    assert.equal(fs.readFileSync(file, "utf8"), text, file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o644, file);
  }
});

test("uninstall without an install does not fail on a hooks.json that is not strict JSON", posixOnly, async (t) => {
  const { ctx, sel, write } = setup(t);
  const text = "{\n  // the user's comment\n  \"enabled\": true,\n}\n";
  fs.mkdirSync(path.dirname(sel.paths.hooks), { recursive: true });
  fs.writeFileSync(sel.paths.hooks, text);
  write(sel.paths.mcp, { mcpServers: { other: FOREIGN_SERVER } });
  assert.deepEqual(await mcode.uninstall(ctx, sel), { status: "done" });
  assert.equal(fs.readFileSync(sel.paths.hooks, "utf8"), text);
});

test("uninstall without a record still removes OpenViking entries an older build installed", posixOnly, async (t) => {
  const { ctx, sel, read, write } = setup(t);
  write(sel.paths.hooks, { hooks: { Stop: [FOREIGN_HOOK] } });
  write(sel.paths.mcp, { mcpServers: { other: FOREIGN_SERVER } });
  await mcode.install(ctx, sel);
  const recordFile = path.join(ctx.paths.integration("mcode"), "integration.json");
  const { hooksBefore, ...rest } = read(recordFile);
  assert.ok(hooksBefore);
  write(recordFile, rest);
  assert.deepEqual(await mcode.uninstall(ctx, sel), { status: "done" });
  assert.deepEqual(read(sel.paths.hooks).hooks, { Stop: [FOREIGN_HOOK] });
  assert.deepEqual(read(sel.paths.mcp), { mcpServers: { other: FOREIGN_SERVER } });
});

test("MINIMAX_DATA_DIR moves the hooks, MCP and skills", posixOnly, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(tmpdir(), "ov-minimax-data-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const { home, ctx, sel, read } = setup(t, { MINIMAX_DATA_DIR: dataDir });
  assert.equal(sel.paths.hooks, path.join(dataDir, "hooks.json"));
  await mcode.install(ctx, sel);
  assert.equal(read(path.join(dataDir, "hooks.json")).enabled, true);
  assert.ok(read(path.join(dataDir, "mcp.json")).mcpServers.openviking);
  assert.ok(fs.existsSync(path.join(dataDir, "skills", "openviking-memory", "SKILL.md")));
  assert.equal(fs.existsSync(path.join(home, ".minimax")), false);
});
