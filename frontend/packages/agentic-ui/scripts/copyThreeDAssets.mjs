/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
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
const assets = [
  ["occt-import-js/dist/occt-import-js.wasm", "occt-import-js.wasm"],
  ["occt-import-js/dist/occt-import-js.js", "occt-import-js.js"],
  ["image-dimensions/license", "licenses/image-dimensions-MIT.txt"],
  [
    "@file-viewer/geometry-engine/dist/vendor/license.occt-import-js.txt",
    "licenses/occt-import-js-LGPL-2.1.txt",
  ],
  [
    "@file-viewer/geometry-engine/dist/vendor/license.occt.txt",
    "licenses/OCCT-LGPL-2.1.txt",
  ],
  [
    "@file-viewer/geometry-engine/dist/vendor/OCCT_LGPL_EXCEPTION.txt",
    "licenses/OCCT_LGPL_EXCEPTION.txt",
  ],
  [
    "@file-viewer/geometry-engine/dist/vendor/occt.NOTICE.txt",
    "licenses/occt.NOTICE.txt",
  ],
];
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
