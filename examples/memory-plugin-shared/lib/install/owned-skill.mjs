/** Preserve unmanaged skills and edits made after an installer-owned copy. */
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

function stat(path) {
  try { return fs.lstatSync(path); } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function fingerprint(root) {
  const hash = createHash("sha256");
  function visit(path, relative) {
    const entry = fs.lstatSync(path);
    hash.update(JSON.stringify([relative, entry.mode]));
    if (entry.isSymbolicLink()) hash.update(fs.readlinkSync(path));
    else if (entry.isDirectory()) {
      for (const name of fs.readdirSync(path).sort()) visit(join(path, name), `${relative}/${name}`);
    } else if (entry.isFile()) hash.update(fs.readFileSync(path));
    else throw new Error(`Unsupported skill entry: ${path}`);
  }
  visit(root, "");
  return hash.digest("hex");
}

function cpTree(from, to, options) {
  fs.cpSync(from, to, { recursive: true, ...options });
}

/**
 * `rename` replaces fs.renameSync: the Windows installer passes one that
 * retries briefly while an editor, the agent or a virus scan holds a file in
 * the directory. `copy(from, to, options)` replaces a recursive fs.cpSync:
 * the Windows installer passes one that copes with Node 22's cpSync failing
 * on non-ASCII paths there.
 */
export function manageSkill(action, source, destination, statePath, adoptUntracked = "0", { rename = fs.renameSync, copy = cpTree } = {}) {
  fs.mkdirSync(dirname(statePath), { recursive: true });
  const lock = `${statePath}.lock`;
  try { fs.mkdirSync(lock); } catch (error) {
    if (error.code !== "EEXIST") throw error;
    console.warn(`Preserved skill while another installation is active: ${destination}`);
    return false;
  }
  try {
    const current = stat(destination);
    let ownership;
    let recorded = true;
    try { ownership = JSON.parse(fs.readFileSync(statePath, "utf8")); } catch (error) {
      if (error.code === "ENOENT") recorded = false;
      else if (!(error instanceof SyntaxError)) throw error;
    }
    const owned = current?.isDirectory() && !current.isSymbolicLink()
      && ownership?.destination === destination
      && ownership?.dev === current.dev && ownership?.ino === current.ino
      && ownership?.digest === fingerprint(destination);
    // A copy an installer made before ownership tracking has no record; when the
    // caller knows the client predates tracking, it is replaced and kept beside the record.
    const untracked = action === "install" && adoptUntracked === "1" && !recorded
      && current?.isDirectory() && !current.isSymbolicLink();
    if (current && !owned && !untracked) {
      console.warn(`Preserved unmanaged or modified skill: ${destination}`);
      return false;
    }
    if (action === "uninstall") {
      if (owned) fs.rmSync(destination, { recursive: true });
      fs.rmSync(statePath, { force: true });
      return true;
    }
    if (action !== "install") throw new Error(`Unknown skill action: ${action}`);
    fs.mkdirSync(dirname(destination), { recursive: true });
    const staging = `${destination}.install-${randomUUID()}`;
    const backup = `${destination}.backup-${randomUUID()}`;
    const stateTmp = `${statePath}.${randomUUID()}.tmp`;
    let backedUp = false;
    let published = false;
    try {
      copy(source, staging, { dereference: false });
      if (current) { rename(destination, backup); backedUp = true; }
      rename(staging, destination);
      published = true;
      const installed = fs.lstatSync(destination);
      fs.writeFileSync(stateTmp, JSON.stringify({
        destination, dev: installed.dev, ino: installed.ino, digest: fingerprint(destination),
      }), { mode: 0o600 });
      rename(stateTmp, statePath);
    } catch (error) {
      if (published) fs.rmSync(destination, { recursive: true, force: true });
      if (backedUp) rename(backup, destination);
      throw error;
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
      fs.rmSync(stateTmp, { force: true });
    }
    if (backedUp && untracked) {
      const kept = join(dirname(statePath), "replaced", `${basename(destination)}-${Date.now()}`);
      copy(backup, kept, {});
      console.warn(`Replaced untracked skill ${destination}; previous copy: ${kept}`);
    }
    if (backedUp) fs.rmSync(backup, { recursive: true });
    return true;
  } finally {
    fs.rmdirSync(lock);
  }
}
