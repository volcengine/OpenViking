import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import mcode from "./mcode.mjs";
import { EXAMPLES, selection } from "./support.test.mjs";

const posixOnly = { skip: process.platform === "win32" && "the POSIX branch over a Windows file system" };
const FOREIGN_HOOK = { matcher: "bash", hooks: [{ type: "command", command: "echo theirs" }] };
const FOREIGN_SERVER = { command: "other-mcp", args: ["--stdio"] };

/** A Linux context over a fresh temp home. */
function setup(t) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-mcode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ os: "linux", env: { ...process.env, HOME: home, OPENVIKING_HOME: "", MINIMAX_DATA_DIR: "" } });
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

for (const before of [{}, { enabled: false }]) {
  test(`install keeps foreign hooks and top-level keys; uninstall restores enabled ${JSON.stringify(before.enabled)}`, posixOnly, async (t) => {
    const { ctx, sel, out, read, write } = setup(t);
    write(sel.paths.hooks, { theme: "dark", ...before, hooks: { PreToolUse: [FOREIGN_HOOK] } });
    write(sel.paths.mcp, { mcpServers: { other: FOREIGN_SERVER } });

    // The second install must not take our own `true` for the user's value.
    for (let i = 0; i < 2; i++) assert.deepEqual(await mcode.install(ctx, sel), { status: "done" });
    const hooks = read(sel.paths.hooks);
    assert.equal(hooks.theme, "dark");
    assert.equal(hooks.enabled, true);
    assert.deepEqual(hooks.hooks.PreToolUse[0], FOREIGN_HOOK);
    assert.equal(ours(hooks.hooks.SessionStart).length, 1);
    assert.equal(/"enabled": false/.test(out.join("")), "enabled" in before);

    assert.equal(await mcode.installed(ctx, sel), true);
    mcode.planUninstall(ctx, sel);
    assert.deepEqual(ctx.records.plan.map((entry) => entry.paths.length), [2, 6], "two edited files; the runtime and five skills");
    assert.deepEqual(await mcode.uninstall(ctx, sel), { status: "done" });
    assert.equal(await mcode.installed(ctx, sel), false);
    assert.deepEqual(read(sel.paths.hooks), { theme: "dark", ...before, hooks: { PreToolUse: [FOREIGN_HOOK] }, version: 1 });
    assert.deepEqual(read(sel.paths.mcp), { mcpServers: { other: FOREIGN_SERVER } });
  });
}

test("uninstall without an install leaves hooks.json, mcp.json and their .bak files as they were", posixOnly, async (t) => {
  const { ctx, sel } = setup(t);
  const files = {
    [sel.paths.hooks]: `${JSON.stringify({ enabled: false, hooks: { Stop: [FOREIGN_HOOK] } }, null, 4)}\n`,
    [`${sel.paths.hooks}.bak`]: "the user's own backup\n",
    [sel.paths.mcp]: `${JSON.stringify({ mcpServers: { other: FOREIGN_SERVER } }, null, 4)}\n`,
    [`${sel.paths.mcp}.bak`]: "another backup of theirs\n",
  };
  fs.mkdirSync(path.dirname(sel.paths.hooks), { recursive: true });
  for (const [file, text] of Object.entries(files)) fs.writeFileSync(file, text);
  assert.equal(await mcode.installed(ctx, sel), false);
  assert.deepEqual(await mcode.uninstall(ctx, sel), { status: "skipped" });
  for (const [file, text] of Object.entries(files)) assert.equal(fs.readFileSync(file, "utf8"), text, file);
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
