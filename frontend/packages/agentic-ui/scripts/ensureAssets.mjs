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

// Public previews use PDF and spreadsheets. Only the full viewer needs engines.
const full = process.argv.includes("--all");
const groups = [
  ["copyFileViewerPdfAssets", "file-viewer/adapters/pdf/assets", pdfAssets.map(([, file]) => file)],
  ["buildFileViewerXlsxWorker", "file-viewer/adapters/table", [
    "xlsx.worker.js", "xlsx.worker.js.LICENSE.txt",
  ]],
];
if (full) {
  groups.push(
    ["copyThreeDAssets", "three-d-file-viewer/assets", [
      ...threeDAssets.map(([, file]) => file), "model-worker.js",
    ]],
    ["buildFileViewerCadWorker", "file-viewer/adapters/cad", [
      "cad.worker.js", "cad.worker.js.LICENSE.txt", "assets/licenses/acad-ts-MIT.txt",
      "assets/licenses/acad-ts-NOTICE.txt",
    ]],
  );
}

for (const [name, dir, files] of groups) {
  const output = path.join(packageRoot, "src/components", dir);
  const missing = () => files.filter(file => !existsSync(path.join(output, file)));
  const stale = name === "copyThreeDAssets" &&
    ["step-worker.js", "occt-import-js.js", "occt-import-js.wasm"].some(
      file => existsSync(path.join(output, file)),
    );
  if (!force && !stale && missing().length === 0) continue;
  const script = 'scripts/' + name + '.mjs';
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
  const incomplete = missing();
  if (incomplete.length) throw new Error(name + ": missing " + incomplete.join(", "));
}
