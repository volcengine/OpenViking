/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { pdfAssets as assets } from "./assetManifest.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const sourceOutputRoot = path.join(
  packageRoot,
  "src/components/file-viewer/adapters/pdf/assets",
);
const copyToSource = process.argv.includes("--source");
const outputRoot = copyToSource
  ? sourceOutputRoot
  : path.join(packageRoot, "dist/components/file-viewer/adapters/pdf/assets");


for (const [sourcePath, outputPath] of assets) {
  const source = resolveNodeModule(sourcePath);
  if (!existsSync(source)) {
    throw new Error(`Missing required PDF asset: ${sourcePath}`);
  }
  const target = path.join(outputRoot, outputPath);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
}

console.log(
  `Copied ${assets.length} FileViewer PDF assets to ${path.relative(packageRoot, outputRoot)}.`,
);
