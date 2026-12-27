import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { writeZip } from "../testing/zip.mjs";

import { fetchArchive } from "./bundle.mjs";
import { createContext } from "./context.mjs";
import { createPlatform } from "./platform.mjs";

// The win32 extraction runs tar.exe inside the destination because tar.exe
// reads its arguments in the ANSI code page, so the home carries the profile
// name that broke it.
test("bundle: the zip is extracted under a profile name with an apostrophe and CJK", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "ov-bundle-Jane O'Doe 张三-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const [rel, text] of [["top/.claude-plugin/marketplace.json", "{}"], ["top/agent-hook-plugin/a.txt", "x"]]) {
    mkdirSync(join(home, "src", rel, ".."), { recursive: true });
    writeFileSync(join(home, "src", rel), text);
  }
  const zip = join(home, "bundle.zip");
  writeZip(zip, join(home, "src"));
  const platform = createPlatform({ env: { ...process.env, HOME: home, USERPROFILE: home, OPENVIKING_HOME: "" } });
  const ctx = createContext({ platform, io: { stdout: { write() {} }, stderr: { write() {} }, color: false } });
  ctx.confirm();
  const dest = join(home, ".openviking", "memory-plugin-marketplace");
  assert.equal(await fetchArchive(ctx, pathToFileURL(zip).href, dest, ".claude-plugin/marketplace.json"), true);
  assert.ok(existsSync(join(dest, ".openviking-archive-source")));
  assert.equal(readFileSync(join(dest, "agent-hook-plugin", "a.txt"), "utf8"), "x");
});
