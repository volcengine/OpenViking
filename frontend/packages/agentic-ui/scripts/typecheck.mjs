/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { withCadParser } from "./withCadParser.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
await withCadParser((parserRoot) => {
  const config = path.join(root, "tsconfig.json");
  const { compilerOptions } = JSON.parse(readFileSync(config, "utf8"));
  const paths = Object.fromEntries(Object.entries(compilerOptions.paths).map(
    ([name, values]) => [name, values.map(value => path.resolve(root, value))],
  ));
  paths["@node-projects/acad-ts"] = [path.join(parserRoot, "dist/index.d.ts")];
  const temp = mkdtempSync(path.join(tmpdir(), "agentic-ui-types-"));
  try {
    const project = path.join(temp, "tsconfig.json");
    writeFileSync(project, JSON.stringify({ extends: config, compilerOptions: { paths } }));
    execFileSync(process.execPath, [fileURLToPath(new URL("./bin/tsc", import.meta.resolve("typescript/package.json"))), "--noEmit", "-p", project], { cwd: root, stdio: "inherit" });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
