/**
 * A file probe for the installer tests, in place of platform.mjs's realProbe.
 *
 * It lives in testing/, outside the engine files installer.zip ships
 * (installer/layout.mjs ENGINE_FILES), because only tests use it.
 */

import path from "node:path";

/**
 * A probe over a fixed set of paths, for tests. `files` and `dirs` are
 * absolute paths in the target flavour; every file counts as executable.
 * Lookups are case-insensitive when `caseInsensitive` is set (win32).
 * `mtimes` maps a path to its modification time (default 0); `links` maps a
 * path to what realpath returns for it.
 */
export function memoryProbe({ files = [], dirs = [], caseInsensitive = false, pathFlavour = path.posix, mtimes = {}, links = {} } = {}) {
  const key = (p) => {
    const normal = pathFlavour.normalize(p);
    return caseInsensitive ? normal.toLowerCase() : normal;
  };
  const fileSet = new Set(files.map(key));
  const dirSet = new Set(dirs.map(key));
  for (const file of files) {
    let dir = pathFlavour.dirname(file);
    while (dir && dir !== pathFlavour.dirname(dir)) {
      dirSet.add(key(dir));
      dir = pathFlavour.dirname(dir);
    }
  }
  const children = (dir) => {
    const prefix = key(dir).replace(/[\\/]+$/u, "") + pathFlavour.sep;
    const names = new Set();
    for (const entry of [...fileSet, ...dirSet]) {
      if (!entry.startsWith(prefix)) continue;
      const rest = entry.slice(prefix.length);
      if (rest) names.add(rest.split(pathFlavour.sep)[0]);
    }
    return [...names];
  };
  // readdir answers with the original casing where one is known.
  const original = new Map([...files, ...dirs].map((p) => [key(p), pathFlavour.normalize(p)]));
  return Object.freeze({
    exists: (p) => fileSet.has(key(p)) || dirSet.has(key(p)),
    isFile: (p) => fileSet.has(key(p)),
    isDirectory: (p) => dirSet.has(key(p)),
    isExecutable: (p) => fileSet.has(key(p)),
    readdir: (dir) => children(dir).map((name) => {
      const full = original.get(key(pathFlavour.join(dir, name)));
      return full ? pathFlavour.basename(full) : name;
    }),
    isSymlink: (p) => Object.keys(links).some((link) => key(link) === key(p)),
    realpath: (p) => {
      const hit = Object.keys(links).find((link) => key(link) === key(p));
      return hit === undefined ? p : links[hit];
    },
    mtimeMs: (p) => {
      const hit = Object.keys(mtimes).find((file) => key(file) === key(p));
      return hit === undefined ? 0 : mtimes[hit];
    },
  });
}
