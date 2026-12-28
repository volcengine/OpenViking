/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRslib } from "@rslib/core";
import { withCadParser } from "./withCadParser.mjs";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const outputRoot = path.join(
  packageRoot,
  process.argv.includes("--source")
    ? "src/components/file-viewer/adapters/cad"
    : "dist/components/file-viewer/adapters/cad",
);
await withCadParser(async (parserRoot) => {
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
      resolve: { alias: { "@node-projects/acad-ts": parserRoot } },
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
});
