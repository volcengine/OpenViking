/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const resolveNodeModule = (relPath) => {
  for (let dir = packageRoot; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", relPath);
    if (existsSync(candidate)) return candidate;
    if (path.dirname(dir) === dir) break;
  }
  return path.join(packageRoot, "node_modules", relPath);
};
const parserRoot = resolveNodeModule("@node-projects/acad-ts");
const parser = JSON.parse(
  readFileSync(path.join(parserRoot, "package.json"), "utf8"),
);
if (parser.version !== "3.6.0" || parser.license !== "MIT") {
  throw new Error(
    "CAD Worker requires the reviewed acad-ts 3.6.0 MIT runtime.",
  );
}

// The worker and the type checker must see the same patched declarations.
export async function withCadParser(run) {
  if (existsSync(path.join(parserRoot, "dist/CadReadBudget.js"))) {
    return run(parserRoot);
  }
  const patch = gunzipSync(readFileSync(path.join(packageRoot,
    "patches/@node-projects__acad-ts@3.6.0.patch.gz")));
  const temp = mkdtempSync(path.join(tmpdir(), "agentic-ui-acad-ts-"));
  try {
    const patched = path.join(temp, "acad-ts");
    cpSync(parserRoot, patched, { recursive: true, dereference: true });
    execFileSync("git", ["apply", "--directory=acad-ts", "-"], {
      cwd: temp, input: patch, stdio: ["pipe", "inherit", "inherit"],
    });
    return await run(patched);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
