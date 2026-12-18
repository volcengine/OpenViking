/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { pdfAssets, threeDAssets } from "./assetManifest.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const force = process.argv.includes("--force");

const requiredOutputs = [
  ...pdfAssets.map(([, file]) => `src/components/file-viewer/adapters/pdf/assets/${file}`),
  ...threeDAssets.map(([, file]) => `src/components/three-d-file-viewer/assets/${file}`),
  "src/components/three-d-file-viewer/assets/step-worker.js",
  "src/components/three-d-file-viewer/assets/model-worker.js",
  "src/components/file-viewer/adapters/cad/cad.worker.js",
  "src/components/file-viewer/adapters/cad/cad.worker.js.LICENSE.txt",
  "src/components/file-viewer/adapters/cad/assets/licenses/acad-ts-MIT.txt",
  "src/components/file-viewer/adapters/cad/assets/licenses/acad-ts-NOTICE.txt",
  "src/components/file-viewer/adapters/table/xlsx.worker.js",
  "src/components/file-viewer/adapters/table/xlsx.worker.js.LICENSE.txt",
];

const missing = requiredOutputs.filter(
  (rel) => !existsSync(path.join(packageRoot, rel)),
);

if (!force && missing.length === 0) {
  process.exit(0);
}

const scripts = [
  "scripts/copyFileViewerPdfAssets.mjs",
  "scripts/copyThreeDAssets.mjs",
  "scripts/buildFileViewerCadWorker.mjs",
  "scripts/buildFileViewerXlsxWorker.mjs",
];

for (const script of scripts) {
  const result = spawnSync(
    process.execPath,
    [path.join(packageRoot, script), "--source"],
    {
      cwd: packageRoot,
      stdio: "inherit",
    },
  );
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
