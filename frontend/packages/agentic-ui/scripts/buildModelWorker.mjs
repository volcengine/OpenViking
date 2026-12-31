/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRsbuild } from "@rsbuild/core";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));

export const buildModelWorker = async (outputRoot, { name = "model-worker", entry = "model-worker.ts", define = {} } = {}) => {
  const builder = await createRsbuild({
    cwd: packageRoot,
    rsbuildConfig: {
      mode: "production",
      source: {
        define,
        entry: {
          [name]: path.join(
            packageRoot,
            "src/components/three-d-file-viewer", entry,
          ),
        },
      },
      output: {
        target: "web-worker",
        distPath: { root: outputRoot, js: "." },
        cleanDistPath: false,
        filename: { js: "[name].js" },
        sourceMap: false,
        legalComments: "inline",
      },
      performance: { chunkSplit: { strategy: "all-in-one" } },
      tools: {
        rspack: {
          optimization: { runtimeChunk: false },
          output: { iife: true },
        },
      },
    },
  });
  await builder.build();
};
