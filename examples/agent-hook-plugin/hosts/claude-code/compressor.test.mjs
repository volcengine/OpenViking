import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createHostCompressor } from "./compressor.mjs";

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require("node:fs");

const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_CLAUDE_ARGS_LOG, args.join("\\n") + "\\n");

if (args.includes("--version")) {
  console.log("fake-claude 1.0.0");
  process.exit(0);
}
process.stdout.write(process.env.FAKE_CLAUDE_OUTPUT || "");
`;

async function withFakeClaude(fn) {
  const dir = await mkdtemp(join(tmpdir(), "ov-fake-claude-"));
  const binDir = join(dir, "bin");
  const argsLog = join(binDir, "args.log");
  const executable = join(binDir, "claude");
  const saved = {};
  for (const key of ["HOME", "USERPROFILE", "FAKE_CLAUDE_ARGS_LOG", "FAKE_CLAUDE_OUTPUT"]) {
    saved[key] = process.env[key];
  }

  await mkdir(binDir, { recursive: true });
  await writeFile(executable, FAKE_CLAUDE);
  await chmod(executable, 0o755);
  if (process.platform === "win32") {
    const script = join(binDir, "fake-claude.js");
    await writeFile(script, FAKE_CLAUDE);
    await writeFile(
      join(binDir, "claude.cmd"),
      `@echo off\r\nnode "%~dp0fake-claude.js" %*\r\n`,
    );
  }

  process.env.HOME = join(dir, "home");
  process.env.USERPROFILE = join(dir, "home");
  process.env.FAKE_CLAUDE_ARGS_LOG = argsLog;
  process.env.FAKE_CLAUDE_OUTPUT = "compressed digest";

  try {
    return await fn({ command: executable, argsLog, dir });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("recall compressor disables Claude Code session persistence", async () => {
  await withFakeClaude(async ({ command, argsLog }) => {
    const compressor = await createHostCompressor({
      recallRewrite: "client",
      recallCompressCommand: command,
      recallCompressModel: "haiku",
      recallCompressEffort: "low",
      recallCompressTimeoutMs: 5000,
    });
    assert.ok(compressor, "expected a local compressor");

    assert.equal(await compressor("compress this memory"), "compressed digest");
    const args = (await readFile(argsLog, "utf8")).trim().split("\n");
    assert.ok(args.includes("-p"), `missing -p: ${args.join(" ")}`);
    assert.ok(
      args.includes("--no-session-persistence"),
      `missing --no-session-persistence: ${args.join(" ")}`,
    );
  });
});
