import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { ARCHIVE_MARKER, HARNESSES, harness } from "./catalog.mjs";
import { main } from "./install.mjs";
import { createPlatform } from "./platform.mjs";
import { uninstallCommand } from "./self-copy.mjs";

/** `installed`: `<id>` or `<id>:<bin>` → its uninstall() result (or a function); every other harness is not installed. `unreadable`: ids whose config throws. */
function setup(t, { installed = {}, unreadable = [], elsewhere = false, files = [], ui } = {}) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-uninstall-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const ovHome = path.join(home, ".openviking");
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(ovHome, file)), { recursive: true });
    fs.writeFileSync(path.join(ovHome, file), "");
  }
  const calls = [];
  const key = (sel) => [`${sel.id}:${sel.bin}`, sel.id].find((name) => name in installed);
  const read = (sel) => { if (unreadable.includes(sel.id)) throw new Error(`EACCES: ${sel.id}.json`); };
  const host = {
    installed: async (ctx, sel) => { read(sel); return Boolean(key(sel)); },
    installedElsewhere: () => elsewhere,
    planUninstall: (ctx, sel) => { read(sel); ctx.plan({ harness: sel.id, label: `remove ${sel.publicId}` }); },
    uninstall: async (ctx, sel) => {
      calls.push(sel.publicId);
      read(sel);
      const result = installed[key(sel)];
      return typeof result === "function" ? result() : result;
    },
  };
  // A command a custom-commands.json record can name.
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin);
  for (const name of ["mycli", "mycli.cmd"]) fs.writeFileSync(path.join(bin, name), "", { mode: 0o755 });
  let text = "";
  const stream = { write: (s) => { text += s; return true; } };
  const run = (argv) => main({
    argv: ["--uninstall", "--lang", "en", ...argv],
    platform: createPlatform({ os: process.platform, env: { HOME: home, USERPROFILE: home, PATH: bin, OPENVIKING_INSTALLER_REEXEC: "0" } }),
    io: { stdout: stream, stderr: stream, color: false, interactive: Boolean(ui) },
    engine: { root: "/nowhere", kind: "zip", checkoutDir: null },
    detect: () => ({ detected: true }),
    hosts: Object.fromEntries(HARNESSES.map((spec) => [spec.module, host])),
    ui,
  });
  return { run, calls, ovHome, text: () => text, left: () => fs.readdirSync(ovHome, { recursive: true }).map((file) => file.replaceAll("\\", "/")) };
}

const done = { status: "done" };
const uiWith = (extra) => ({ interactive: true, raw: false, restore() {}, menu: async () => 0, ask: async () => "", ...extra });

test("--uninstall --yes without --harness is a usage error in both languages", async (t) => {
  const { run, calls, text } = setup(t, { installed: { cursor: done } });
  assert.equal(await run(["--yes"]), 2);
  assert.match(text(), /xx {2}--uninstall needs --harness[^\n]*\nUsage: install/u);
  assert.equal(await run(["--yes", "--lang", "zh"]), 2);
  assert.match(text(), /必须同时指定 --harness/u);
  assert.deepEqual(calls, []);
});

test("a host that cannot finish does not stop the others; the run ends with what to do and exits 1", async (t) => {
  const { run, calls, text, left } = setup(t, {
    installed: { claude: { status: "failed", manual: "claude plugin uninstall x" }, cursor: () => { throw new Error("hooks.json is not JSON"); }, qoder: done },
    files: ["agent-integrations/memory-plugin-shared/a", "ovcli.conf"],
  });
  assert.equal(await run(["--yes", "--harness", "claude,cursor,qoder,pi"]), 1);
  assert.deepEqual(calls, ["claude", "cursor", "qoder"]);
  assert.match(text(), /OpenViking is not installed in pi\n/u);
  assert.match(text(), /The uninstall will remove:\n {6}remove claude\n {6}remove cursor\n {6}remove qoder\n/u);
  assert.match(text(), /xx {2}Cursor: hooks\.json is not JSON\n/u);
  assert.match(text(), /Not removed; finish these yourself:\n {6}Claude Code: claude plugin uninstall x\n {6}Cursor: [^\n]*--uninstall --yes --harness cursor\n$/u);
  assert.ok(left().includes("agent-integrations/memory-plugin-shared/a"), "shared files stay for the next run");
});

const LEFTOVERS = [
  "agent-integrations/memory-plugin-shared/a", `memory-plugin-marketplace/${ARCHIVE_MARKER}`, "marketplaces/openviking-claude/a",
  "cursor-skill-ownership/a.json", "hook-state/cursor/a.json", "state/a.json", "last_inject.md",
];
const KEPT = ["ovcli.conf", "ovcli.conf.bak.1", "ov.conf", "data/a", "logs/a.log", "pending/a.json", "trae-skill-ownership/replaced/a"];

test("the last uninstall also removes the shared leftovers, and nothing else under OpenViking home", async (t) => {
  const { run, text, left } = setup(t, { installed: { cursor: done, cli: done }, files: [...LEFTOVERS, ...KEPT] });
  assert.equal(await run(["--yes", "--harness", "cursor"]), 0, text());
  assert.match(text(), /No longer used by any AI tool: [^\n]*memory-plugin-marketplace/u);
  const files = left();
  for (const file of LEFTOVERS) assert.ok(!files.includes(file), file);
  for (const file of KEPT) assert.ok(files.includes(file), file);
});

test("a harness that stays installed keeps the shared files; a bundle directory that is not ours is never removed", async (t) => {
  // `claude` itself stays while only another Claude-format command is uninstalled.
  const other = setup(t, { installed: { claude: done, cursor: done }, files: LEFTOVERS });
  assert.equal(await other.run(["--yes", "--harness", "claude,cursor", "--claude-bin", "mycli"]), 0);
  assert.deepEqual(LEFTOVERS.filter((file) => !other.left().includes(file)), ["agent-integrations/memory-plugin-shared/a"], "only the hook runtime is unused");

  const foreign = setup(t, { installed: { cursor: done }, files: ["memory-plugin-marketplace/mine"] });
  assert.equal(await foreign.run(["--yes", "--harness", "cursor"]), 0);
  assert.ok(foreign.left().includes("memory-plugin-marketplace/mine"));
});

test("interactive: only installed harnesses are offered as the default, the CLI never; Cancel changes nothing", async (t) => {
  const asked = [];
  const installed = { "codex:trae-cli": done, cursor: done, cli: done };
  const line = setup(t, { installed, files: LEFTOVERS, ui: uiWith({ ask: async (question) => { asked.push(question); return ""; } }) });
  assert.equal(await line.run([]), 0, line.text());
  assert.equal(asked[0], "AI tools to uninstall from [trae-cli,cursor]: ");
  assert.deepEqual(line.calls, ["trae-cli", "cursor"]);

  let rows;
  const picker = setup(t, { installed, files: LEFTOVERS, ui: uiWith({ raw: true, menu: async () => 1, checklist: async (options) => { rows = options.rows(); } }) });
  assert.equal(await picker.run([]), 0, picker.text());
  assert.deepEqual(rows.filter((row) => row.checked).map((row) => row.label), ["TraeCode CLI 2.0", "Cursor"]);
  assert.deepEqual(rows.filter((row) => row.note).map((row) => row.label), ["TraeCode CLI 2.0", "Cursor", "CLI (ov)"]);
  assert.match(picker.text(), /Cancelled; nothing was changed\./u);
  assert.deepEqual(picker.calls, []);
  assert.ok(LEFTOVERS.every((file) => picker.left().includes(file)));
});

test("one harness whose config cannot be read: the others are removed, it is reported when selected, the shared files stay", async (t) => {
  const options = { installed: { cursor: done }, unreadable: ["opencode"], files: LEFTOVERS };
  const other = setup(t, options);
  assert.equal(await other.run(["--yes", "--harness", "cursor"]), 0, other.text());
  assert.ok(other.left().includes("state/a.json"));

  const selected = setup(t, options);
  assert.equal(await selected.run(["--yes", "--harness", "opencode,cursor"]), 1);
  assert.deepEqual(selected.calls, ["cursor", "opencode"]);
  assert.match(selected.text(), /The uninstall will remove:\n {6}remove cursor\n {6}OpenCode: EACCES: opencode\.json\n/u);
});

test("installs this run does not name keep the shared files: a recorded command, one unticked in the picker, another dsh profile", async (t) => {
  const shared = (run) => run.left().includes("state/a.json");
  const recorded = setup(t, { installed: { claude: done }, files: LEFTOVERS });
  fs.writeFileSync(path.join(recorded.ovHome, "agent-integrations", "custom-commands.json"), JSON.stringify({ claude: ["mycli", "gone"] }));
  assert.equal(await recorded.run(["--yes", "--harness", "claude"]), 0, recorded.text());
  assert.ok(shared(recorded));
  assert.equal(await recorded.run(["--yes", "--harness", "claude", "--claude-bin", "claude,mycli"]), 0);
  assert.ok(!shared(recorded), "a recorded command that is gone holds nothing");

  const checklist = async ({ rows, toggle }) => toggle(rows().findIndex((row) => row.label.startsWith("mycli")));
  const unticked = setup(t, { installed: { claude: done }, files: LEFTOVERS, ui: uiWith({ raw: true, checklist }) });
  assert.equal(await unticked.run(["--claude-bin", "claude,mycli"]), 0, unticked.text());
  assert.deepEqual([unticked.calls, shared(unticked)], [["claude"], true]);

  const profile = setup(t, { installed: { dsh: done }, elsewhere: true, files: LEFTOVERS });
  assert.equal(await profile.run(["--yes", "--harness", "dsh"]), 0);
  assert.ok(shared(profile));
});

test("a command named by its path is the default one's install, so the shared files go with it", async (t) => {
  const { run, text, left } = setup(t, { installed: { codex: done }, files: LEFTOVERS });
  assert.equal(await run(["--yes", "--harness", "codex", "--codex-bin", "/opt/bin/codex,trae-cli"]), 0, text());
  assert.ok(!left().includes("state/a.json"));
});

test("interactive with nothing installed any more: what an unfinished uninstall left is still offered for removal", async (t) => {
  const { run, text, left } = setup(t, { files: [...LEFTOVERS, ...KEPT], ui: uiWith({ raw: true }) });
  assert.equal(await run([]), 0, text());
  assert.match(text(), /not installed in any AI tool[^]*The uninstall will remove:\n {6}No longer used by any AI tool:/u);
  assert.ok(LEFTOVERS.every((file) => !left().includes(file)));
});

test("the manual fallback and the summary name the command or dsh profile that is not the default", () => {
  const platform = createPlatform({ os: "win32", env: { USERPROFILE: "C:\\Users\\Jane Doe" } });
  const ctx = { platform, state: { installCommand: "INSTALL", dshProfile: "work" } };
  const line = (id, bin, publicId = id) => uninstallCommand(ctx, { id, publicId, bin, spec: harness(id) });
  assert.equal(line("claude", "claude"), "INSTALL --uninstall --yes --harness claude");
  assert.equal(line("claude", "C:\\Users\\Jane Doe\\mycli.cmd"), 'INSTALL --uninstall --yes --harness claude --claude-bin "$env:USERPROFILE\\mycli.cmd"');
  assert.equal(line("codex", "traex", "trae-cli"), "INSTALL --uninstall --yes --harness trae-cli");
  assert.equal(line("dsh", null), "INSTALL --uninstall --yes --harness dsh --dsh-profile work");
});
