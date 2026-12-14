// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: Apache-2.0

import { zipSync } from "fflate";
import { OpenVikingError } from "./errors.js";

const NODE_FS_SPECIFIER = "node:fs/promises";
const NODE_FS_SYNC_SPECIFIER = "node:fs";
const NODE_PATH_SPECIFIER = "node:path";
const NODE_CRYPTO_SPECIFIER = "node:crypto";
const IMAGE_REFERENCE_PREFIXES = [
  "data:image/",
  "http://",
  "https://",
  "viking://",
] as const;

const nodeFs = () => import(NODE_FS_SPECIFIER);
const nodeFsSync = () => import(NODE_FS_SYNC_SPECIFIER);
const nodePath = () => import(NODE_PATH_SPECIFIER);
const nodeCrypto = () => import(NODE_CRYPTO_SPECIFIER);

async function fileAsStreamBlob(
  path: string,
  requireFileBackedBlob = false,
): Promise<Blob> {
  const fsSync = await nodeFsSync();
  if (typeof fsSync.openAsBlob === "function") {
    return fsSync.openAsBlob(path);
  }
  if (requireFileBackedBlob)
    throw new TypeError(
      "OpenViking: full dump restore requires fs.openAsBlob (Node.js 20+); refusing to buffer the ZIP in memory",
    );
  return new Blob([await (await nodeFs()).readFile(path)]);
}

const statOrUndefined = async (path: string) => {
  try {
    return await (await nodeFs()).stat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
};

const bytesToDataURI = (bytes: Uint8Array, mimeType: string): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `data:${mimeType};base64,${btoa(binary)}`;
};

const imageMimeType = (path: string): string => {
  const extension = path.toLowerCase().match(/\.[^.\\/]+$/)?.[0];
  const mimeTypes: Record<string, string> = {
    ".avif": "image/avif",
    ".bmp": "image/bmp",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".tif": "image/tiff",
    ".tiff": "image/tiff",
    ".webp": "image/webp",
  };
  return (extension && mimeTypes[extension]) || "image/png";
};

/** Convert an existing Node.js image path to a request-safe data URI. */
export async function nodeImagePathToDataURI(
  path: string,
): Promise<string | undefined> {
  if (IMAGE_REFERENCE_PREFIXES.some((prefix) => path.startsWith(prefix)))
    return undefined;
  const stat = await statOrUndefined(path);
  if (!stat?.isFile()) return undefined;
  return bytesToDataURI(
    await (await nodeFs()).readFile(path),
    imageMimeType(path),
  );
}

/** Read a Node.js file or zip a directory for temporary upload. */
export async function nodePathToBlob(
  path: string,
  options: {
    allowDirectory?: boolean;
    allowInlineContent?: boolean;
    requireFileBackedBlob?: boolean;
  } = {},
): Promise<{ blob: Blob; filename: string; sourceName?: string } | undefined> {
  // Keep built-in specifiers dynamic so bundled ESM and CommonJS outputs share
  // this implementation without eager filesystem initialization.
  const [fs, paths, stat] = await Promise.all([
    nodeFs(),
    nodePath(),
    statOrUndefined(path).catch((error: NodeJS.ErrnoException) => {
      // Inline skill content can exceed filesystem filename limits.
      if (options.allowInlineContent && error.code === "ENAMETOOLONG")
        return undefined;
      throw error;
    }),
  ]);
  if (!stat) return undefined;
  if (stat.isFile())
    return {
      blob: await fileAsStreamBlob(path, options.requireFileBackedBlob),
      filename: paths.basename(path),
      sourceName: paths.basename(path),
    };
  if (!stat.isDirectory()) return undefined;
  if (options.allowDirectory === false)
    throw new TypeError(
      `OpenViking: ${path} is a directory, expected an OVPack file`,
    );
  const files: Record<string, Uint8Array> = {};
  const walk = async (directory: string, prefix = ""): Promise<void> => {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = paths.join(directory, entry.name);
      const archivePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(fullPath, archivePath);
      else if (entry.isFile()) files[archivePath] = await fs.readFile(fullPath);
    }
  };
  await walk(path);
  return {
    blob: new Blob([zipSync(files)]),
    filename: `${paths.basename(path)}.zip`,
    sourceName: paths.basename(path),
  };
}

/** Resolve the shared CLI/SDK full-dump ZIP destination contract. */
export async function fullDumpOutputPath(to: string): Promise<string> {
  const [fs, paths] = await Promise.all([nodeFs(), nodePath()]);
  let output = to || ".";
  if ((await statOrUndefined(output))?.isDirectory())
    output = paths.join(output, "openviking-full-dump.zip");
  else if (!output.endsWith(".zip")) output += ".zip";
  await fs.mkdir(paths.dirname(output), { recursive: true });
  return output;
}

/** Resolve the Python/Go-compatible local destination for an OVPack. */
export async function packOutputPath(
  to: string,
  uri: string | undefined,
  fallback: string,
): Promise<string> {
  const [fs, paths] = await Promise.all([nodeFs(), nodePath()]);
  let output = to || ".";
  if ((await statOrUndefined(output))?.isDirectory()) {
    const name = uri
      ? paths.basename(uri.trim().replace(/\/+$/, "")) || fallback
      : fallback;
    output = paths.join(output, `${name}.ovpack`);
  }
  if (!output.endsWith(".ovpack")) output += ".ovpack";
  await fs.mkdir(paths.dirname(output), { recursive: true });
  return output;
}

/** Validate a single-segment OVPack bundle filename and resolve it strictly within baseDir. */
export async function resolveBundleChildPath(
  baseDir: string,
  filename: unknown,
  options: { requireContainedFile?: boolean } = {},
): Promise<string> {
  if (
    typeof filename !== "string" ||
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0") ||
    filename.includes(":")
  ) {
    throw new TypeError(`OpenViking: invalid OVPack bundle filename ${String(filename)}`);
  }
  const [fs, paths] = await Promise.all([nodeFs(), nodePath()]);
  if (paths.isAbsolute(filename) || paths.basename(filename) !== filename) {
    throw new TypeError(`OpenViking: invalid OVPack bundle filename ${filename}`);
  }
  const resolvedDir = paths.resolve(baseDir);
  const candidate = paths.resolve(resolvedDir, filename);
  if (paths.dirname(candidate) !== resolvedDir) {
    throw new TypeError(`OpenViking: OVPack bundle filename escapes target directory ${filename}`);
  }
  if (options.requireContainedFile) {
    if (!(await statOrUndefined(candidate))?.isFile()) {
      throw new TypeError(`OpenViking: missing OVPack bundle part file ${candidate}`);
    }
    const [realDir, realFile] = await Promise.all([
      fs.realpath(resolvedDir),
      fs.realpath(candidate),
    ]);
    if (paths.dirname(realFile) !== realDir) {
      throw new TypeError(`OpenViking: OVPack bundle part escapes bundle directory ${filename}`);
    }
  }
  return candidate;
}

/** Detect a local multi-part OVPack v3 bundle directory or manifest.json. */
export async function detectNodePackBundle(
  source: string,
): Promise<{
  manifest: { blob: Blob; filename: string };
  parts: Array<{ blob: Blob; filename: string }>;
} | undefined> {
  const [fs, paths, stat] = await Promise.all([
    nodeFs(),
    nodePath(),
    statOrUndefined(source),
  ]);
  if (!stat) return undefined;
  let manifestPath: string;
  if (stat.isDirectory()) {
    manifestPath = paths.join(source, "manifest.json");
    if (!(await statOrUndefined(manifestPath))?.isFile()) {
      throw new TypeError(
        `OpenViking: ${source} is a directory without manifest.json, expected an OVPack file or bundle directory`,
      );
    }
  } else if (stat.isFile() && paths.basename(source) === "manifest.json") {
    manifestPath = source;
  } else {
    return undefined;
  }

  const parsed = JSON.parse(await fs.readFile(manifestPath, "utf8")) as {
    kind?: string;
    parts?: Array<{ filename?: string }>;
  };
  if (parsed?.kind !== "openviking.ovpack.bundle" || !Array.isArray(parsed.parts) || parsed.parts.length === 0) {
    throw new TypeError(`OpenViking: invalid OVPack bundle manifest ${manifestPath}`);
  }
  const bundleDir = paths.dirname(manifestPath);
  const parts: Array<{ blob: Blob; filename: string }> = [];
  for (const part of parsed.parts) {
    if (typeof part?.filename !== "string" || !part.filename) {
      throw new TypeError(`OpenViking: invalid part entry in ${manifestPath}`);
    }
    const partPath = await resolveBundleChildPath(bundleDir, part.filename, {
      requireContainedFile: true,
    });
    parts.push({
      blob: await fileAsStreamBlob(partPath),
      filename: part.filename,
    });
  }
  return {
    manifest: {
      blob: await fileAsStreamBlob(manifestPath),
      filename: paths.basename(manifestPath),
    },
    parts,
  };
}

/** Prepare a local directory destination for a multi-part OVPack bundle. */
export async function packBundleOutputDir(to: string): Promise<string> {
  const [fs, stat] = await Promise.all([
    nodeFs(),
    statOrUndefined(to || "."),
  ]);
  const output = to || ".";
  if (stat?.isFile()) {
    throw new TypeError(
      `OpenViking: ${output} is an existing file, expected a directory for multi-part OVPack`,
    );
  }
  await fs.mkdir(output, { recursive: true });
  return output;
}

/** Stream a web response body into a Node.js local file with optional SHA-256 verification. */
export async function writeResponseToFile(
  response: Response,
  output: string,
  expectedSha256?: string,
): Promise<string> {
  if (!response.body)
    throw new OpenVikingError("Download response did not include a body", {
      code: "INTERNAL",
    });
  const [fs, paths, crypto] = await Promise.all([
    nodeFs(),
    nodePath(),
    expectedSha256 ? nodeCrypto() : Promise.resolve(undefined),
  ]);
  await fs.mkdir(paths.dirname(output), { recursive: true });
  const temporaryDirectory = await fs.mkdtemp(
    paths.join(paths.dirname(output), `.${paths.basename(output)}-`),
  );
  const temporaryPath = paths.join(temporaryDirectory, "download");
  const hasher = crypto ? crypto.createHash("sha256") : undefined;
  let file: Awaited<ReturnType<typeof fs.open>> | undefined;
  try {
    file = await fs.open(temporaryPath, "wx");
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      hasher?.update(chunk);
      await file.writeFile(chunk);
    }
    await file.close();
    file = undefined;
    if (expectedSha256 && hasher) {
      const actual = hasher.digest("hex");
      if (actual !== expectedSha256.toLowerCase()) {
        throw new OpenVikingError(
          `Downloaded OVPack checksum mismatch for ${output}: expected ${expectedSha256}, got ${actual}`,
          { code: "INTERNAL" },
        );
      }
    }
    await fs.rename(temporaryPath, output);
    return output;
  } finally {
    await file?.close().catch(() => undefined);
    await fs
      .rm(temporaryDirectory, { recursive: true, force: true })
      .catch(() => undefined);
  }
}
