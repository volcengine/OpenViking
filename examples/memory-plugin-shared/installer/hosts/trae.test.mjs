import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";

import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import { memoryProbe } from "../../testing/memory-probe.mjs";
import trae from "./trae.mjs";
import { selection } from "./support.test.mjs";

// CI runs on Linux only: macOS's location is pinned nowhere else.
test("macOS keeps install.sh's TRAE and TRAE CN MCP location", () => {
  const darwin = createPlatform({ os: "darwin", env: { HOME: "/Users/u" } });
  assert.equal(selection(darwin, "trae").paths.mcp, "/Users/u/Library/Application Support/Trae/User/mcp.json");
  assert.equal(selection(darwin, "trae-cn").paths.mcp, "/Users/u/Library/Application Support/Trae CN/User/mcp.json");
});

// install.sh under Git Bash wrote MCP to ~/.trae/mcp.json, where TRAE on Windows does not read it.
test("win32: the mcp.json install.sh wrote through Git Bash is planned for cleanup only when present", () => {
  const home = "C:\\Users\\Jane Doe";
  const legacy = `${home}\\.trae\\mcp.json`;
  const planned = (files) => {
    const probe = memoryProbe({ files, caseInsensitive: true, pathFlavour: path.win32 });
    const platform = createPlatform({ os: "win32", env: { USERPROFILE: home, APPDATA: `${home}\\AppData\\Roaming` }, probe });
    const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } }, fsImpl: { existsSync: (file) => probe.exists(file) } });
    trae.plan(ctx, selection(platform, "trae"));
    return ctx.records.plan[0].paths;
  };
  assert.ok(!planned([]).includes(legacy));
  assert.deepEqual(planned([legacy]).slice(1, 4), [`${home}\\AppData\\Roaming\\Trae\\User\\mcp.json`, `${home}\\.openviking\\agent-integrations\\trae`, legacy]);
});
