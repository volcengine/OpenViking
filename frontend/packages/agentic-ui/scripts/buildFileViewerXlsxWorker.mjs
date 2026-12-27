/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRslib } from "@rslib/core";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const outputRoot = path.join(
  packageRoot,
  process.argv.includes("--source")
    ? "src/components/file-viewer/adapters/table"
    : "dist/components/file-viewer/adapters/table",
);

// 使用项目已有 Rslib；浏览器 Worker 必须完全内联依赖（含 xlsx），不依赖宿主 import map。
const rslib = await createRslib({
  cwd: packageRoot,
  config: {
    source: {
      entry: {
        "xlsx.worker": "./src/components/file-viewer/adapters/table/xlsx.worker.ts",
      },
      tsconfigPath: "./tsconfig.build.json",
    },
    lib: [{ bundle: true, autoExternal: false, dts: false, format: "esm" }],
    output: {
      target: "web",
      distPath: { root: outputRoot },
      cleanDistPath: false,
      minify: true,
      sourceMap: false,
    },
    performance: {
      buildCache: false,
      chunkSplit: { strategy: "all-in-one" },
    },
    tools: {
      rspack: {
        target: "webworker",
        optimization: { runtimeChunk: false },
      },
    },
  },
});
await rslib.build();

console.log("Built standalone FileViewer XLSX Worker.");
