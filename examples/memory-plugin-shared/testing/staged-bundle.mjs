#!/usr/bin/env node
/**
 * The release bundle the real-install tests install from.
 *
 * Staging runs sync.mjs, which writes generated copies. Run inside the repo,
 * that would rewrite files under the feet of everyone else using the checkout,
 * so it never does: the inputs are copied to a scratch directory outside the
 * repo and staged there.
 *
 * Layout of the bundle directory:
 *   memory-plugin-marketplace/                       what stage-memory-plugin-marketplace.sh made
 *   tos/releases/latest/memory-plugin-marketplace.zip  the same, zipped as a release
 *   tos/plugins/claude/marketplace.json              answers a download-base probe
 *   READY                                            written last
 *
 * CLI: `node testing/staged-bundle.mjs` stages the bundle into
 * OPENVIKING_TEST_BUNDLE_DIR and prints it. CI runs it once, with Git Bash,
 * before the tests, which then find it ready there. Without that variable a
 * test process stages its own copy in a temp directory. Needs bash (Git Bash on
 * Windows).
 */

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DATA_TARGETS, ROOT, SKILL_TARGETS, SKILLS_DIR, TARGETS } from "../sync.mjs";
import { writeZip } from "./zip.mjs";

const EXAMPLES = path.join(ROOT, "examples");
// What stage-memory-plugin-marketplace.sh ships (its DIRS list).
const BUNDLE_DIRS = [".claude-plugin", ".agents", "agent-hook-plugin", "opencode-plugin", "pi-coding-agent-extension", "memory-plugin-shared"];
const STAGE_SCRIPTS = [".github/scripts/stage-memory-plugin-marketplace.sh", ".github/scripts/check-marketplace-archive.mjs"];
const SKIPPED_NAMES = new Set(["node_modules", ".git", "__pycache__"]);
// Not part of a release bundle: the engine runs from the checkout, never from the bundle.
const SKIPPED_TREES = ["examples/memory-plugin-shared/installer", "examples/memory-plugin-shared/testing"];

const rel = (abs) => path.relative(ROOT, abs).split(path.sep).join("/");

// sync.mjs writes these; the staged copy builds them from their sources.
function generatedDirs() {
  return new Set([
    ...TARGETS.map((target) => rel(target.dir)),
    ...SKILL_TARGETS.map((target) => `${rel(target.dir)}/${target.skill}`),
  ]);
}

/** Repo-relative roots the staging reads: the bundle dirs, and everything sync.mjs reads or writes. */
function stagingInputs() {
  const roots = new Set([
    ...BUNDLE_DIRS.map((dir) => `examples/${dir}`),
    ...TARGETS.map((target) => rel(target.root)),
    ...DATA_TARGETS.map((target) => rel(target.dir)),
    rel(SKILLS_DIR),
    rel(path.join(EXAMPLES, "agent-hook-plugin")),
  ]);
  return [...roots].sort();
}

function skipped(relPath, generated) {
  if (SKIPPED_NAMES.has(path.posix.basename(relPath))) return true;
  if (relPath.endsWith(".test.mjs")) return true;
  return SKIPPED_TREES.some((tree) => relPath === tree || relPath.startsWith(`${tree}/`))
    || generated.has(relPath);
}

function describe(dir) {
  return {
    root: dir,
    base: pathToFileURL(path.join(dir, "tos")).href,
    zip: path.join(dir, "tos", "releases", "latest", "memory-plugin-marketplace.zip"),
    stage: path.join(dir, "memory-plugin-marketplace"),
  };
}

function run(command, args, options) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status ?? result.error}):\n${result.stdout}\n${result.stderr}`);
  }
  return result;
}

// A Windows path as Git Bash's tools take it. GNU tar unquotes escape
// sequences in its arguments, so the `\a` of `D:\a\_temp` reaches it as a BEL
// character and `tar -C` names a directory that does not exist; forward
// slashes mean the same path to every MSYS tool and to Windows.
const bashPath = (abs) => (process.platform === "win32" ? abs.split(path.sep).join("/") : abs);

// The WSL launchers answer to `bash` too, but cannot open C:/ paths.
const isWslBash = (file) => /[\\/](system32|windowsapps)[\\/]bash\.exe$/iu.test(file);

/**
 * Windows: Git Bash by full path, from OPENVIKING_TEST_GIT_BASH, the Git for
 * Windows that `git` on PATH belongs to, or the default install location;
 * `bash` on PATH is often System32's WSL launcher.
 */
function stageBash() {
  if (process.platform !== "win32") return "bash";
  const candidates = [process.env.OPENVIKING_TEST_GIT_BASH];
  for (const dir of String(process.env.PATH || process.env.Path || "").split(path.delimiter)) {
    if (!dir || !existsSync(path.join(dir, "git.exe"))) continue;
    // <Git>\cmd, <Git>\bin or <Git>\mingw64\bin.
    for (let root = dir, i = 0; i < 3; i += 1, root = path.dirname(root)) candidates.push(path.join(root, "bin", "bash.exe"));
  }
  candidates.push(path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"));
  const found = candidates.find((file) => file && !isWslBash(file) && existsSync(file));
  if (!found) throw new Error("Staging the plugin bundle needs Git for Windows (its bin\\bash.exe); install it, or set OPENVIKING_TEST_BUNDLE_DIR to a bundle staged elsewhere.");
  return found;
}

function build(dir) {
  const bash = stageBash();
  const generated = generatedDirs();
  const src = path.join(dir, "src");
  for (const root of [...stagingInputs(), ...STAGE_SCRIPTS]) {
    const from = path.join(ROOT, root);
    if (!existsSync(from)) continue;
    cpSync(from, path.join(src, root), {
      recursive: true,
      filter: (abs) => {
        const relPath = rel(abs);
        return relPath === root || !skipped(relPath, generated);
      },
    });
  }
  // The staged copies start empty, so sync.mjs builds every one of them from
  // the sources rather than trusting whatever the checkout had generated.
  run(bash, [bashPath(path.join(src, STAGE_SCRIPTS[0])), bashPath(path.join(dir, "memory-plugin-marketplace"))], { cwd: src });

  const latest = path.join(dir, "tos", "releases", "latest");
  mkdirSync(latest, { recursive: true });
  writeZip(path.join(latest, "memory-plugin-marketplace.zip"), dir, "memory-plugin-marketplace");
  const probe = path.join(dir, "tos", "plugins", "claude");
  mkdirSync(probe, { recursive: true });
  cpSync(path.join(dir, "memory-plugin-marketplace", ".claude-plugin", "marketplace.json"), path.join(probe, "marketplace.json"));
  rmSync(src, { recursive: true, force: true });
}

/** Stage the bundle into `dir`, replacing whatever an unfinished staging left there. */
function stage(dir) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  build(dir);
  writeFileSync(path.join(dir, "READY"), `${new Date().toISOString()}\n`);
  return describe(dir);
}

let staged;

/** The staged bundle: OPENVIKING_TEST_BUNDLE_DIR when CI staged it there, else one per process in a temp directory. */
export async function stagedBundle() {
  const ready = process.env.OPENVIKING_TEST_BUNDLE_DIR;
  if (ready && existsSync(path.join(ready, "READY"))) return describe(ready);
  if (!staged) {
    const dir = mkdtempSync(path.join(tmpdir(), "openviking-test-bundle-"));
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    staged = stage(dir);
  }
  return staged;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const dir = process.env.OPENVIKING_TEST_BUNDLE_DIR;
  if (!dir) {
    process.stderr.write("OPENVIKING_TEST_BUNDLE_DIR is not set\n");
    process.exit(2);
  }
  process.stdout.write(`${stage(dir).root}\n`);
}
