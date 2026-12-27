import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import test from "node:test";

import { createPlatform, writeFileAtomic } from "./platform.mjs";
import { memoryProbe } from "../testing/memory-probe.mjs";

const WIN_HOME = "C:\\Users\\Jane O'Doe 张三";

function win(env = {}, files = [], dirs = []) {
  return createPlatform({
    os: "win32",
    env: { USERPROFILE: WIN_HOME, HOME: "/c/Users/wrong", PATH: "", ...env },
    probe: memoryProbe({ files, dirs, caseInsensitive: true, pathFlavour: win32 }),
  });
}

test("win32 home is USERPROFILE, never HOME; env names are case-insensitive", () => {
  const p = win();
  assert.equal(p.home, WIN_HOME);
  assert.equal(p.ovHome, `${WIN_HOME}\\.openviking`);
  assert.equal(p.appData, `${WIN_HOME}\\AppData\\Roaming`);
  assert.equal(win({ OPENVIKING_HOME: "~\\ov" }).ovHome, `${WIN_HOME}\\ov`);
  const mixed = createPlatform({ os: "win32", env: { UserProfile: WIN_HOME, Path: "C:\\bin" } });
  assert.equal(mixed.home, WIN_HOME);
  assert.deepEqual(mixed.pathEntries(), ["C:\\bin"]);
});

test("win32 path forms: forward slashes in configs, ~\\ in messages, \\\\?\\ and UNC compare equal", () => {
  const p = win();
  assert.equal(p.configPath(`${WIN_HOME}\\.openviking\\x.mjs`), "C:/Users/Jane O'Doe 张三/.openviking/x.mjs");
  assert.equal(p.shortPath(`c:\\users\\jane o'doe 张三\\.cursor`), "~\\.cursor");
  assert.ok(p.samePath("\\\\?\\C:\\Users\\X\\.openviking\\m", "c:/users/x/.openviking/m/"));
  // Rust's canonicalize gives \\?\UNC\ for a file on a share.
  assert.ok(p.samePath("\\\\?\\UNC\\srv\\home\\.openviking\\m", "\\\\srv\\home\\.openviking\\m"));
  assert.ok(!p.samePath("\\\\?\\UNC\\srv\\home\\m", "C:\\srv\\home\\m"));
});

test("win32 which uses PATHEXT, skips extensionless shims and .ps1", () => {
  const npm = "C:\\Users\\j\\AppData\\Roaming\\npm";
  const p = win({ PATH: `"${npm}";C:\\Windows`, PATHEXT: ".COM;.EXE;.BAT;.CMD" }, [
    `${npm}\\codex`, `${npm}\\codex.ps1`, `${npm}\\codex.cmd`, "C:\\Windows\\node.exe",
  ]);
  assert.equal(p.which("codex"), `${npm}\\codex.cmd`);
  assert.equal(p.which("node"), "C:\\Windows\\node.exe");
  assert.equal(p.which("C:\\Windows\\node"), "C:\\Windows\\node.exe");
});

test("expandLocations picks the newest Codex App build directory by time, then by numeric name", () => {
  const base = `${WIN_HOME}\\AppData\\Local\\OpenAI\\Codex\\bin`;
  const files = ["26.999.0", "26.1203.1", "a1b2c3", "ffee00"].map((name) => `${base}\\${name}\\codex.exe`);
  const at = (mtimes) => createPlatform({
    os: "win32",
    env: { USERPROFILE: WIN_HOME, PATH: "" },
    probe: memoryProbe({ files, caseInsensitive: true, pathFlavour: win32, mtimes }),
  }).expandLocations({ win32: ["{localAppData}/OpenAI/Codex/bin/*/codex.exe"] });
  assert.equal(at({ [`${base}\\a1b2c3`]: 2000, [`${base}\\ffee00`]: 1000 })[0], `${base}\\a1b2c3\\codex.exe`);
  const tie = at({}).filter((file) => /\\26\./u.test(file));
  assert.deepEqual(tie, [`${base}\\26.1203.1\\codex.exe`, `${base}\\26.999.0\\codex.exe`]);
});

test("win32 nodeBin is a node.exe that outlives the installer's shell", () => {
  const nodeAt = (dir, { links = {}, ext = "exe" } = {}) => createPlatform({
    os: "win32",
    env: { USERPROFILE: WIN_HOME, PATH: dir, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    execPath: "C:\\Program Files\\nodejs\\node.exe",
    probe: memoryProbe({ files: [`${dir}\\node.${ext}`], caseInsensitive: true, pathFlavour: win32, links }),
  }).nodeBin;
  assert.equal(nodeAt("D:\\Tools\\node"), "D:\\Tools\\node\\node.exe");
  // An npm `node` package's node.cmd cannot be started by an exec-form host.
  assert.equal(nodeAt(`${WIN_HOME}\\AppData\\Roaming\\npm`, { ext: "cmd" }), "C:\\Program Files\\nodejs\\node.exe");
  // fnm's per-shell link is followed to the version it points at.
  const shell = `${WIN_HOME}\\AppData\\Local\\fnm_multishells\\1234_5678`;
  const real = `${WIN_HOME}\\AppData\\Roaming\\fnm\\node-versions\\v22.11.0\\installation\\node.exe`;
  assert.equal(nodeAt(shell, { links: { [`${shell}\\node.exe`]: real } }), real);
  // fnm's default alias, when it is that same binary, outlives the version it points at today.
  const fnmAt = (aliasTarget) => {
    const alias = `${WIN_HOME}\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe`;
    return createPlatform({
      os: "win32",
      env: { USERPROFILE: WIN_HOME, PATH: shell, PATHEXT: ".EXE" },
      probe: memoryProbe({
        files: [`${shell}\\node.exe`, alias], caseInsensitive: true, pathFlavour: win32,
        links: { [`${shell}\\node.exe`]: real, [alias]: aliasTarget },
      }),
    }).nodeBin;
  };
  assert.equal(fnmAt(real), `${WIN_HOME}\\AppData\\Roaming\\fnm\\aliases\\default\\node.exe`);
  assert.equal(fnmAt(real.replace("v22.11.0", "v24.1.0")), real, "the default is another version: the shell's own");
});

// Dotfile managers link ~/.claude/settings.json or ~/.codex/config.toml into
// a repo, on Windows as on POSIX: the write goes to the target, the link and
// the target's mode stay.
test("writeFileAtomic keeps a symlinked file a link, and its mode", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ov-platform-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = join(dir, "dot", "config.toml");
  mkdirSync(join(dir, "dot"));
  writeFileSync(real, "old\n", { mode: 0o600 });
  const link = join(dir, "config.toml");
  try {
    symlinkSync(real, link, "file");
  } catch (error) {
    if (process.platform === "win32" && error?.code === "EPERM") return t.skip("file symlinks need Developer Mode or admin on Windows");
    throw error;
  }
  writeFileAtomic(createPlatform(), link, "new\n");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(readFileSync(real, "utf8"), "new\n");
  assert.deepEqual(readdirSync(join(dir, "dot")), ["config.toml"]);
  // Windows keeps no POSIX mode bits.
  if (process.platform !== "win32") assert.equal(statSync(real).mode & 0o777, 0o600);
});
