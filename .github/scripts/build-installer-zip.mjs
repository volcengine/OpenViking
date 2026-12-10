#!/usr/bin/env node
/**
 * Build memory-plugin-shared/installer.zip, the installer engine the
 * launchers (install.sh, install.ps1) download and run with Node.js.
 *
 *   node build-installer-zip.mjs <out.zip> <version>
 *
 * The zip holds openviking-installer/ with the engine's files as listed by
 * installer/layout.mjs (ENGINE_FILES, without tests and fixtures), the marker
 * file the launcher checks, and installer/version.mjs stamped with <version>,
 * the same value build-plugin-downloads.sh stamps into install.sh.
 *
 * Written with testing/zip.mjs rather than the zip tool: the Windows test
 * suite builds this zip on a runner that has no zip, and the bytes must be the
 * same on every build of the same files (fixed entry order and time), as the
 * other published zips are (reproducible-zip.sh).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { zipBytes } from "../../examples/memory-plugin-shared/testing/zip.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const EXAMPLES = path.join(ROOT, "examples");

const VERSION_FILE = "memory-plugin-shared/installer/version.mjs";
const VERSION_LINE = 'export const INSTALLER_VERSION = "dev";';
// The version lands inside a JS string literal (stamp-installer-version.sh uses the same set).
const VERSION_PATTERN = /^[0-9A-Za-z._+-]+$/u;

/** installer/version.mjs with the published version in place of "dev"; exactly one such line, else refuse. */
export function stampVersion(text, version) {
  if (!VERSION_PATTERN.test(String(version))) {
    throw new Error(`Refusing to stamp installer version '${version}'`);
  }
  const lines = text.split("\n");
  const hits = lines.filter((line) => line === VERSION_LINE).length;
  if (hits !== 1) {
    throw new Error(`${VERSION_FILE}: expected one ${VERSION_LINE} line, found ${hits}`);
  }
  return lines.map((line) => (line === VERSION_LINE ? `export const INSTALLER_VERSION = "${version}";` : line)).join("\n");
}

/**
 * Every entry of installer.zip, in order, as zipBytes takes them: 0644 files
 * and 0755 directories (names end in `/`), all under openviking-installer/.
 */
export async function installerEntries(version, { examples = EXAMPLES } = {}) {
  const layout = await import(pathToFileURL(path.join(examples, "memory-plugin-shared", "installer", "layout.mjs")).href);
  const top = layout.ZIP_TOP_DIR;
  const files = new Map();
  for (const relative of layout.listEngineFiles(examples)) {
    let data = fs.readFileSync(path.join(examples, ...relative.split("/")));
    if (relative === VERSION_FILE) data = Buffer.from(stampVersion(data.toString("utf8"), version), "utf8");
    files.set(`${top}/${relative}`, data);
  }
  if (!files.has(`${top}/${VERSION_FILE}`)) throw new Error(`${VERSION_FILE} is not among the engine files`);
  files.set(`${top}/${layout.ENGINE_MARKER}`, Buffer.from(layout.markerContent(version), "utf8"));

  const dirs = new Set();
  for (const name of files.keys()) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i += 1) dirs.add(`${parts.slice(0, i).join("/")}/`);
  }
  const entries = [...dirs].map((name) => ({ name, data: Buffer.alloc(0), mode: 0o40755 }));
  for (const [name, data] of files) entries.push({ name, data, mode: 0o100644 });
  // A directory sorts before what it holds: its name is a prefix of theirs.
  return entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Build installer.zip at `out`; returns the entry names. */
export async function buildInstallerZip(out, version, options = {}) {
  const entries = await installerEntries(version, options);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, zipBytes(entries));
  return entries.map((entry) => entry.name);
}

function isDirectRun() {
  try {
    return Boolean(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const [out, version] = process.argv.slice(2);
  if (!out || !version) {
    process.stderr.write("usage: build-installer-zip.mjs <out.zip> <version>\n");
    process.exit(2);
  }
  buildInstallerZip(out, version).then((names) => {
    process.stdout.write(`Built ${out} (${names.length} entries, installer ${version})\n`);
  }, (error) => {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  });
}
