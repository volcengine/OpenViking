/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { threeDAssets as assets } from "./assetManifest.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildModelWorker } from "./buildModelWorker.mjs";

const packageRoot = fileURLToPath(new URL("../", import.meta.url));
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
  process.argv.includes("--source") ? "src" : "dist",
  "components/three-d-file-viewer/assets",
);

rmSync(outputRoot, { recursive: true, force: true });
mkdirSync(outputRoot, { recursive: true });
copyFileSync(
  path.join(
    packageRoot,
    "src/components/three-d-file-viewer/worker/step-worker.js",
  ),
  path.join(outputRoot, "step-worker.js"),
);
for (const [source, target] of assets) {
  const destination = path.join(outputRoot, target);
  mkdirSync(path.dirname(destination), { recursive: true });
  copyFileSync(resolveNodeModule(source), destination);
}
await buildModelWorker(outputRoot);
console.log(
  `Copied ${assets.length + 1} 3D assets to ${path.relative(packageRoot, outputRoot)}.`,
);
