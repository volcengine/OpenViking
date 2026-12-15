/**
 * A small zip writer for test fixtures and for installer.zip
 * (.github/scripts/build-installer-zip.mjs), so neither needs the `zip`
 * program: neither Windows runners nor every Linux machine have it, and
 * `unzip`/`tar.exe` read what this writes.
 *
 * Entries are written in sorted order with a fixed timestamp, so the same tree
 * always gives the same bytes. Unix modes travel in the external attributes
 * (APPNOTE 4.4.2 / 4.4.15, "version made by" = 3), which keeps executable bits
 * and symlinks through `unzip`.
 */

import { lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

// 2000-01-01 00:00 in MS-DOS form (ZIP_STAMP in build-plugin-downloads.sh).
const DOS_TIME = 0;
const DOS_DATE = ((2000 - 1980) << 9) | (1 << 5) | 1;

function entriesUnder(base, dir, out) {
  const names = readdirSync(dir).sort();
  for (const name of names) {
    const path = join(dir, name);
    const info = lstatSync(path);
    const rel = relative(base, path).split(sep).join(posix.sep);
    if (info.isSymbolicLink()) {
      out.push({ name: rel, data: Buffer.from(readlinkSync(path)), mode: 0o120777 });
    } else if (info.isDirectory()) {
      out.push({ name: `${rel}/`, data: Buffer.alloc(0), mode: 0o040755 });
      entriesUnder(base, path, out);
    } else if (info.isFile()) {
      const exec = (info.mode & 0o111) !== 0;
      out.push({ name: rel, data: readFileSync(path), mode: exec ? 0o100755 : 0o100644 });
    }
  }
  return out;
}

/**
 * Zip `top` (a directory inside `base`) into `outFile`, entries named
 * `top/...` the way `cd base && zip -rq out top` names them. With no `top`,
 * everything under `base` goes in at the root, as `cd base && zip -rq out .`.
 */
export function writeZip(outFile, base, top = "") {
  const entries = top ? [{ name: `${top}/`, data: Buffer.alloc(0), mode: 0o040755 }] : [];
  entriesUnder(base, top ? join(base, top) : base, entries);
  writeFileSync(outFile, zipBytes(entries));
}

/** The zip of `entries` ({name, data, mode}; names of directories end in `/`), in the order given. */
export function zipBytes(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const isDir = entry.name.endsWith("/");
    const compressed = isDir || entry.data.length === 0 ? entry.data : deflateRawSync(entry.data, { level: 9 });
    const method = compressed === entry.data ? 0 : 8;
    const crc = crc32(entry.data) >>> 0;
    // Bit 11: the name is UTF-8.
    const flags = 0x0800;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    // MS-DOS directory bit as well, for readers that ignore the Unix mode.
    central.writeUInt32LE(((entry.mode << 16) | (isDir ? 0x10 : 0)) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + compressed.length;
  }

  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  if (entries.length > 0xffff || offset > 0xffffffff) throw new Error("too large for a zip without zip64");
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
