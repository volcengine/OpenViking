/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { createRslib } from "@rslib/core";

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
const outputRoot = path.join(
  packageRoot,
  process.argv.includes("--source")
    ? "src/components/file-viewer/adapters/cad"
    : "dist/components/file-viewer/adapters/cad",
);
const parserRoot = resolveNodeModule("@node-projects/acad-ts");
const parser = JSON.parse(
  readFileSync(path.join(parserRoot, "package.json"), "utf8"),
);
if (parser.version !== "3.6.0" || parser.license !== "MIT") {
  throw new Error(
    "CAD Worker requires the reviewed acad-ts 3.6.0 MIT runtime.",
  );
}

let tempDir = null;
let effectiveParserRoot = parserRoot;
if (!existsSync(path.join(parserRoot, "dist/CadReadBudget.js"))) {
  const patchGzPath = path.join(
    packageRoot,
    "patches/@node-projects__acad-ts@3.6.0.patch.gz",
  );
  if (!existsSync(patchGzPath)) {
    throw new Error(
      "Missing patched @node-projects/acad-ts runtime and fallback patch archive.",
    );
  }
  tempDir = mkdtempSync(path.join(tmpdir(), "agentic-ui-acad-ts-"));
  effectiveParserRoot = path.join(tempDir, "acad-ts");
  cpSync(parserRoot, effectiveParserRoot, { recursive: true });
  const patchText = gunzipSync(readFileSync(patchGzPath));
  execFileSync("git", ["apply", "--directory=acad-ts", "-"], {
    cwd: tempDir,
    input: patchText,
    stdio: ["pipe", "inherit", "inherit"],
  });
}

try {
  // 使用项目已有 Rslib；浏览器 Worker 的依赖必须完全打包，不依赖宿主 import map。
  const rslib = await createRslib({
    cwd: packageRoot,
    config: {
      source: {
        entry: {
          "cad.worker":
            "./src/components/file-viewer/adapters/cad/cad.worker.ts",
        },
        tsconfigPath: "./tsconfig.build.json",
      },
      resolve:
        effectiveParserRoot !== parserRoot
          ? { alias: { "@node-projects/acad-ts": effectiveParserRoot } }
          : undefined,
      lib: [{ bundle: true, autoExternal: false, dts: false, format: "esm" }],
      output: {
        target: "web",
        distPath: { root: outputRoot },
        cleanDistPath: false,
        minify: true,
        sourceMap: false,
      },
      performance: {
        // 补丁切换会改变解析器实际路径，独立 Worker 每次从当前依赖重新构建。
        buildCache: false,
        chunkSplit: { strategy: "all-in-one" },
      },
      tools: {
        rspack: {
          target: "webworker",
          optimization: { runtimeChunk: false },
          module: {
            rules: [
              {
                // 该依赖混用 ESM 和 require，必须完全内联到独立 Worker。
                test: /[\\/]dist[\\/]CadObject\.js$/,
                type: "javascript/auto",
              },
            ],
          },
        },
      },
    },
  });
  await rslib.build();
} finally {
  if (tempDir) {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

const licenses = path.join(outputRoot, "assets/licenses");
mkdirSync(licenses, { recursive: true });
copyFileSync(
  path.join(parserRoot, "LICENSE"),
  path.join(licenses, "acad-ts-MIT.txt"),
);
writeFileSync(
  path.join(licenses, "acad-ts-NOTICE.txt"),
  [
    "acad-ts 3.6.0 (MIT)",
    "Upstream: https://github.com/node-projects/acad-ts",
    "The CAD Worker bundles this runtime with defensive read budgets and allocation optimizations.",
    "The patch is maintained in packages/agentic-ui/patches/@node-projects__acad-ts@3.6.0.patch.gz.",
    "The upstream copyright and complete MIT terms are included in acad-ts-MIT.txt.",
    "",
  ].join("\n"),
);
console.log(
  "Built standalone FileViewer CAD Worker and copied its MIT attribution.",
);
