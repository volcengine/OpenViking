import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { harness } from "../catalog.mjs";
import { createContext } from "../context.mjs";
import { resolveHarnessPaths } from "../detect.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import opencode, { BusyDirectoryError, linkPluginDir, opencodeConfigEdit, pluginLinkType, removeOpencodeMcp } from "./opencode.mjs";

// Dev mode links the checkout; on Windows that is a junction, and a running OpenCode can hold the old one.
test("win32 dev mode: a junction, and a held plugin directory is reported busy with nothing in it deleted", () => {
  const home = "C:\\Users\\Jane O'Doe 张三";
  const platform = createPlatform({ os: "win32", env: { USERPROFILE: home }, probe: memoryProbe({ caseInsensitive: true, pathFlavour: path.win32 }) });
  assert.equal(pluginLinkType(platform), "junction");
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } } });
  ctx.confirm();
  const dest = `${home}\\.config\\opencode\\plugins\\openviking`;
  const calls = [];
  const fsImpl = {
    rmSync: (target) => calls.push(["rm", target]),
    mkdirSync: () => {},
    existsSync: () => true,
    symlinkSync: (...args) => calls.push(["link", ...args]),
    renameSync: (from) => {
      if (from === dest) throw Object.assign(new Error(`EBUSY: resource busy or locked, rename '${from}'`), { code: "EBUSY" });
    },
  };
  assert.throws(() => linkPluginDir(ctx, "D:\\src\\opencode", dest, { aside: "C:\\aside", fsImpl }),
    (error) => error instanceof BusyDirectoryError && error.dir === dest);
  assert.deepEqual(calls, [["rm", "C:\\aside"]]);
});

const PROXY = "/home/u/.config/opencode/plugins/openviking/servers/mcp-proxy.mjs";
// The install's insertion may leave one blank line behind.
const noBlankLines = (text) => text.replace(/\n\n/gu, "\n");
const installEdit = opencodeConfigEdit({ configPath: (file) => file }, PROXY);

test("removing the MCP entry gives back the config the install edited, comments and formatting included", () => {
  for (const raw of [
    "{\n}\n",
    '{\n  // note { "mcp": 1 }\n  "theme": "system" // last\n}\n',
    '{\n  "mcp": {\n    // mine, not "openviking"\n    "other": { "type": "local", "command": ["node", "other.js"] }\n  },\n  "theme": "a}b"\n}\n',
    "{\n  'theme': 'dark } // not a comment'\n}\n",
  ]) {
    const installed = installEdit(raw);
    assert.notEqual(installed, raw);
    assert.equal(noBlankLines(removeOpencodeMcp(installed)), raw);
  }
  const entry = `"openviking": { "command": ["node", "${PROXY}"] }`;
  assert.equal(removeOpencodeMcp(`{ "mcp": { ${entry}, "other": {} } }`), '{ "mcp": {  "other": {} } }');
  assert.equal(removeOpencodeMcp(`{ "mcp": {\n  // keep\n  ${entry}\n} }`), '{ "mcp": {\n  // keep\n} }');
});

test("an openviking server that does not run our proxy is the user's", () => {
  const raw = '{ "mcp": { "openviking": { "type": "remote", "url": "https://ov.example.invalid/mcp" } }, "openviking": 1 }\n';
  assert.equal(removeOpencodeMcp(raw), raw);
});

test("uninstall removes the plugin, the wrapper and the entry of either config file, without the opencode CLI", async (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-opencode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ os: process.platform, env: { HOME: home, USERPROFILE: home, PATH: "" } });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } } });
  const paths = resolveHarnessPaths(platform, harness("opencode"));
  const sel = { id: "opencode", publicId: "opencode", label: "OpenCode", paths };
  fs.mkdirSync(paths.plugin, { recursive: true });
  const theirs = path.join(path.dirname(paths.plugin), "theirs.js");
  assert.equal(await opencode.installed(ctx, { ...sel, paths: { ...paths, plugin: path.join(home, "none") } }), false);
  fs.writeFileSync(path.join(paths.plugin, "index.mjs"), "");
  fs.writeFileSync(paths.wrapper, "");
  fs.writeFileSync(theirs, "");
  fs.writeFileSync(paths.configJson, installEdit("{\n}\n"));
  fs.writeFileSync(paths.configJsonc, '{\n  // mine\n  "theme": "system"\n}');

  assert.equal(await opencode.installed(ctx, sel), true);
  opencode.planUninstall(ctx, sel);
  assert.deepEqual(ctx.records.plan.map((entry) => entry.paths), [[paths.configJson], [paths.plugin, paths.wrapper]]);
  ctx.confirm();
  assert.deepEqual(await opencode.uninstall(ctx, sel), { status: "done" });
  assert.deepEqual(fs.readdirSync(paths.configDir).sort(), ["opencode.json", "opencode.jsonc", "plugins"]);
  assert.deepEqual(fs.readdirSync(path.dirname(theirs)), ["theirs.js"]);
  assert.equal(noBlankLines(fs.readFileSync(paths.configJson, "utf8")), "{\n}\n");
  assert.equal(fs.readFileSync(paths.configJsonc, "utf8"), '{\n  // mine\n  "theme": "system"\n}');
  assert.equal(await opencode.installed(ctx, sel), false);
});
