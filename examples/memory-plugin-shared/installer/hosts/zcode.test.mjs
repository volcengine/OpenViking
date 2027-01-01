import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { createContext } from "../context.mjs";
import { createPlatform } from "../platform.mjs";
import { mergeZcode, renderHost } from "../../lib/install/registrations.mjs";
import zcode, { cleanZcodeConfig } from "./zcode.mjs";
import { EXAMPLES, selection } from "./support.test.mjs";

// The bash installer reported success after a config.json write it could not make.
test("uninstall stops on a config.json write failure, before the runtime is removed", async (t) => {
  const home = fs.mkdtempSync(path.join(tmpdir(), "ov-zcode-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const platform = createPlatform({ os: "linux", env: { ...process.env, HOME: home, OPENVIKING_HOME: "" } });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} } }, state: {} });
  const sel = selection(platform, "zcode");
  const configPath = path.join(home, ".zcode", "cli", "config.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ hooks: { events: { SessionStart: [{ hooks: [{ type: "command", command: "X='1' 'node' 'hook.mjs' session-start zcode # openviking-memory" }] }] } } }), { mode: 0o600 });
  fs.mkdirSync(ctx.paths.integration("zcode"), { recursive: true });
  ctx.confirm();
  const { writeText } = ctx;
  ctx.writeText = () => { throw Object.assign(new Error("EPERM: config.json is busy"), { code: "EPERM" }); };
  await assert.rejects(zcode.uninstall(ctx, sel), /EPERM/u);
  assert.ok(fs.existsSync(ctx.paths.integration("zcode")));

  ctx.writeText = writeText;
  assert.deepEqual(await zcode.uninstall(ctx, sel), { status: "done" });
  // It may hold other MCP servers' tokens.
  if (process.platform !== "win32") assert.equal(fs.statSync(configPath).mode & 0o777, 0o600);
});

// install.sh's cleanup finds our groups by their `# openviking-memory` tag, which the win32 process form has no room for.
test("win32 uninstall removes our process-form groups and keeps foreign entries", () => {
  const home = "C:\\Users\\Jane O'Doe 张三";
  const foreignProcess = { hooks: [{ type: "process", command: "node", args: ["C:/x/guard.mjs"] }] };
  const { files } = renderHost({
    host: "zcode", clientId: "zcode", root: `${home}\\.openviking\\agent-integrations\\zcode`, templateRoot: path.join(EXAMPLES, "agent-hook-plugin"),
    nodeBin: "C:\\Program Files\\nodejs\\node.exe", version: "1.0.1", os: "win32", home, ovHome: `${home}\\.openviking`,
  });
  const existing = { theme: "dark", hooks: { events: { Stop: [foreignProcess] } }, mcp: { servers: { other: { command: "x" } } } };
  const installed = mergeZcode(existing, files.hooks, files.mcp).config;
  assert.deepEqual(JSON.parse(cleanZcodeConfig(JSON.stringify(installed), { isWindows: true })), {
    theme: "dark", hooks: { events: { Stop: [foreignProcess] }, enabled: true }, mcp: { servers: { other: { command: "x" } } },
  });
});
