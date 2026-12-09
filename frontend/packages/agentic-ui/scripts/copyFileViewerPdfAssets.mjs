/*!
 * Copyright (c) 2026 Bytedance, Inc. and its affiliates.
 * SPDX-License-Identifier: MIT
 */
import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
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

const assets = [
  ["@embedpdf/pdfium/dist/pdfium.wasm", "pdfium.wasm"],
  ["@embedpdf/pdfium/LICENSE", "licenses/pdfium-MIT.txt"],
  ["@embedpdf/pdfium/LICENSE.pdfium", "licenses/pdfium-BSD-Apache.txt"],
  [
    "@embedpdf/fonts-latin/fonts/NotoSans-Regular.ttf",
    "fonts/latin/NotoSans-Regular.ttf",
  ],
  [
    "@embedpdf/fonts-sc/fonts/NotoSansHans-Regular.otf",
    "fonts/sc/NotoSansHans-Regular.otf",
  ],
  [
    "@embedpdf/fonts-tc/fonts/NotoSansHant-Regular.otf",
    "fonts/tc/NotoSansHant-Regular.otf",
  ],
  [
    "@embedpdf/fonts-jp/fonts/NotoSansJP-Regular.otf",
    "fonts/jp/NotoSansJP-Regular.otf",
  ],
  [
    "@embedpdf/fonts-kr/fonts/NotoSansKR-Regular.otf",
    "fonts/kr/NotoSansKR-Regular.otf",
  ],
  [
    "@embedpdf/fonts-arabic/fonts/NotoNaskhArabic-Regular.ttf",
    "fonts/arabic/NotoNaskhArabic-Regular.ttf",
  ],
  [
    "@embedpdf/fonts-hebrew/fonts/NotoSansHebrew-Regular.ttf",
    "fonts/hebrew/NotoSansHebrew-Regular.ttf",
  ],
  ["@embedpdf/fonts-latin/LICENSE", "licenses/fonts-latin-OFL.txt"],
  ["@embedpdf/fonts-sc/LICENSE", "licenses/fonts-sc-OFL.txt"],
  ["@embedpdf/fonts-tc/LICENSE", "licenses/fonts-tc-OFL.txt"],
  ["@embedpdf/fonts-jp/LICENSE", "licenses/fonts-jp-OFL.txt"],
  ["@embedpdf/fonts-kr/LICENSE", "licenses/fonts-kr-OFL.txt"],
  ["@embedpdf/fonts-arabic/LICENSE", "licenses/fonts-arabic-OFL.txt"],
  ["@embedpdf/fonts-hebrew/LICENSE", "licenses/fonts-hebrew-OFL.txt"],
];

if (copyToSource) {
  rmSync(path.join(outputRoot, "licenses"), { force: true, recursive: true });
}

const selectedAssets = copyToSource
  ? assets.filter(([, outputPath]) => !outputPath.startsWith("licenses/"))
  : assets;

for (const [sourcePath, outputPath] of selectedAssets) {
  const source = resolveNodeModule(sourcePath);
  if (!existsSync(source)) {
    throw new Error(`Missing required PDF asset: ${sourcePath}`);
  }
  const target = path.join(outputRoot, outputPath);
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(source, target);
}

console.log(
  `Copied ${selectedAssets.length} FileViewer PDF assets to ${path.relative(packageRoot, outputRoot)}.`,
);
