// How install.sh finds and installs what it needs: Node.js, npm and unzip.
// Every run is piped into bash, as `curl ... | bash -s --` does, with a PATH
// holding nothing but the tools below: the real ones it uses, and fakes for
// whatever tells the platform or changes the system, which log their calls.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const installer = fileURLToPath(new URL("./install.sh", import.meta.url));
const REAL_TOOLS = ["awk", "bash", "cat", "chmod", "cp", "curl", "dirname", "grep", "mkdir", "mktemp", "rm", "sed", "shasum"];
const which = (name) => spawnSync("/bin/sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout?.trim() || "";
const python = process.platform === "win32" ? "" : which("python3");
// install.sh is for macOS and Linux; the Windows launcher has its own tests.
const posix = { skip: process.platform === "win32" };

// Runs a command in a new terminal and types the answer once it is asked.
const TERMINAL = `
import os, pty, sys
pid, fd = pty.fork()
if pid == 0:
    os.execv("/bin/bash", ["bash", "-c", sys.argv[1]])
out, typed = b"", False
while True:
    try:
        chunk = os.read(fd, 4096)
    except OSError:
        break
    if not chunk:
        break
    out += chunk
    if not typed and b"[Y/n]" in out:
        os.write(fd, sys.argv[2].encode())
        typed = True
sys.stdout.buffer.write(out)
sys.exit(os.WEXITSTATUS(os.waitpid(pid, 0)[1]))
`;

/**
 * A machine: `os` is what uname says, `uid` what id says, `tools` the fakes
 * it has besides sudo, `node` the version of the Node.js it already has.
 */
function machine(t, { os = "Linux", uid = 1000, tools = {}, node = "", unzip = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "openviking-deps-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [bin, home, stock, tmp, dist] = ["bin", "home", "stock", "tmp", "dist"].map((name) => join(root, name));
  for (const dir of [bin, home, stock, tmp, dist]) mkdirSync(dir);
  const logFile = join(root, "calls.log");
  writeFileSync(logFile, "");
  for (const name of REAL_TOOLS) symlinkSync(which(name), join(bin, name));

  const script = (dir, name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const fake = (name, body = "") => script(bin, name, `printf '%s\\n' "${name} $*" >>"${logFile}"\n${body}`);
  // Stands in for the core as well: it prints the arguments the core would get.
  const nodeBody = (version) => `[ "$1" != -p ] || { echo ${version}; exit 0; }\nshift\nprintf 'core'; printf ' [%s]' "$@"; echo`;
  // Unpacks the core, whatever the archive holds.
  const unzipBody = [
    'core="$4/openviking-installer"',
    'mkdir -p "$core/memory-plugin-shared/installer"',
    `echo '{"name":"openviking-installer"}' >"$core/.openviking-installer"`,
    ': >"$core/memory-plugin-shared/installer/install.mjs"',
  ].join("\n");
  script(stock, "node", nodeBody("22.0.0"));
  script(stock, "unzip", unzipBody);
  if (node) script(bin, "node", nodeBody(node));
  if (unzip) script(bin, "unzip", unzipBody);
  script(bin, "uname", `echo ${os}`);
  script(bin, "id", `echo ${uid}`);
  fake("sudo", '[ "$1" != -n ] || shift\nexec "$@"');
  for (const [name, body] of Object.entries(tools)) fake(name, body);

  mkdirSync(join(root, "dl", "memory-plugin-shared"), { recursive: true });
  writeFileSync(join(root, "dl", "memory-plugin-shared", "installer.zip"), "");
  const env = {
    HOME: home, PATH: bin, TMPDIR: tmp, LANG: "C", STOCK: stock, BIN: bin,
    OPENVIKING_DOWNLOAD_BASE: `file://${join(root, "dl")}`, OPENVIKING_NODE_DIST: `file://${dist}`,
  };

  return {
    dist,
    calls: () => readFileSync(logFile, "utf8").split("\n").filter(Boolean),
    hasNode: () => existsSync(join(bin, "node")),
    /** Without a terminal: detached puts it in a session that has none. */
    run: (args, extraEnv = {}) => new Promise((resolve, reject) => {
      const child = spawn("/bin/bash", ["-s", "--", ...args], { cwd: home, env: { ...env, ...extraEnv }, detached: true });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk; });
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(readFileSync(installer));
    }),
    /** In a terminal, with `answer` typed at the question. */
    runInTerminal: (args, answer) => spawnSync(
      python, ["-c", TERMINAL, `cat '${installer}' | bash -s -- ${args.join(" ")}`, answer],
      { cwd: home, env, encoding: "utf8", timeout: 30_000 },
    ),
  };
}

// Package managers that put the stock node and unzip on PATH when asked for them.
const INSTALL = 'for word in "$@"; do case "$word" in nodejs|node) cp "$STOCK/node" "$BIN/node" ;; unzip) cp "$STOCK/unzip" "$BIN/unzip" ;; esac; done';
const aptCache = (candidate) => `printf 'nodejs:\\n  Installed: (none)\\n  Candidate: %s\\n' '${candidate}'`;
const apt = (candidate = "18.19.1+dfsg-6ubuntu5") => ({ "apt-get": INSTALL, "apt-cache": aptCache(candidate) });
const changes = (calls) => calls.filter((call) => !call.startsWith("apt-cache "));

function assertCoreGot(result, args) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^core/m);
  assert.equal(result.stdout.match(/^core.*$/m)[0], `core${args.map((arg) => ` [${arg}]`).join("")}`);
}

/** nodejs.org's /dist: releases as [version, lts, files], newest first, and one package. */
function publishNode(dist, releases, { version, sha256 }) {
  writeFileSync(join(dist, "index.tab"), [
    "version\tdate\tfiles\tnpm\tv8\tuv\tzlib\topenssl\tmodules\tlts\tsecurity",
    ...releases.map(([name, lts, files]) => `${name}\t2026-01-01\t${files}\t10\t1\t1\t1\t3\t1\t${lts}\t-`),
    "",
  ].join("\n"));
  mkdirSync(join(dist, version));
  writeFileSync(join(dist, version, `node-${version}.pkg`), "a package");
  const sum = sha256 ?? createHash("sha256").update("a package").digest("hex");
  writeFileSync(join(dist, version, "SHASUMS256.txt"), `${"0".repeat(64)}  node-${version}.tar.gz\n${sum}  node-${version}.pkg\n`);
}

const RELEASES = [
  ["v27.1.0", "-", "linux-x64,osx-arm64-tar,osx-x64-pkg"],
  ["v26.9.0", "Example", "linux-x64"],
  ["v26.8.0", "Example", "linux-x64,osx-arm64-tar,osx-x64-pkg"],
  ["v24.9.0", "Older", "linux-x64,osx-arm64-tar,osx-x64-pkg"],
];

test("--yes without Node.js installs nothing and names --with-dependencies", posix, async (t) => {
  const box = machine(t, { tools: apt() });
  const result = await box.run(["--yes", "--url", "http://127.0.0.1:1933", "--api-key", "example-secret"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Missing: Node\.js 18\+ \(node not found\)\. Nothing was installed\./);
  assert.match(result.stderr, /run the same command again with --with-dependencies added/);
  assert.match(result.stderr, /^ +sudo -n apt-get install -y --no-install-recommends nodejs npm$/m);
  assert.match(result.stderr, /https:\/\/nodejs\.org\/en\/download/);
  assert.doesNotMatch(result.stdout + result.stderr, /example-secret/);
  assert.deepEqual(changes(box.calls()), []);
});

test("--with-dependencies installs Node.js and unzip with apt-get, then runs the core", posix, async (t) => {
  const box = machine(t, { tools: apt(), unzip: false });
  const args = ["--yes", "--with-dependencies", "--harness", "claude,codex"];
  const result = await box.run(args);

  assertCoreGot(result, args);
  assert.deepEqual(changes(box.calls()), [
    "sudo -n apt-get update", "apt-get update",
    "sudo -n apt-get install -y --no-install-recommends nodejs npm unzip", "apt-get install -y --no-install-recommends nodejs npm unzip",
  ]);
  assert.match(result.stderr, /Missing: Node\.js 18\+ \(node not found\), unzip\. Installing with:\n +sudo -n apt-get update\n/);
});

test("root installs without sudo, and only what is missing", posix, async (t) => {
  const box = machine(t, { uid: 0, node: "20.1.0", unzip: false, tools: { dnf: INSTALL } });
  assertCoreGot(await box.run(["--with-dependencies"]), ["--with-dependencies"]);
  assert.deepEqual(box.calls(), ["dnf install -y unzip"]);
});

test("an apt that offers Node.js 12 is not used", posix, async (t) => {
  const box = machine(t, { tools: apt("12.22.9~dfsg-1ubuntu3") });
  const result = await box.run(["--yes", "--with-dependencies"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /apt-get would install Node\.js 12, which is too old/);
  assert.match(result.stderr, /https:\/\/nodejs\.org\/en\/download/);
  assert.doesNotMatch(result.stderr, /--with-dependencies/);
  assert.deepEqual(changes(box.calls()), []);
});

test("a failed install says which command failed and does not suggest the flag again", posix, async (t) => {
  const box = machine(t, { tools: { apk: "exit 3" } });
  const result = await box.run(["--yes", "--with-dependencies"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /This command failed: sudo -n apk add --no-cache nodejs npm/);
  assert.match(result.stderr, /run the commands above in a terminal, without -n/);
  assert.doesNotMatch(result.stderr, /--with-dependencies/);
});

test("a Node.js older than 18 counts as missing, also when the install leaves it first on PATH", posix, async (t) => {
  const box = machine(t, { node: "16.20.0", tools: { pacman: "" } });
  const refused = await box.run(["--yes"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Missing: Node\.js 18\+ \(found 16\.20\.0 at .*\/bin\/node\)/);
  assert.deepEqual(box.calls(), []);

  const result = await box.run(["--yes", "--with-dependencies"]);
  assert.equal(result.status, 1);
  assert.equal(box.calls().at(-1), "pacman -S --needed --noconfirm nodejs npm");
  assert.match(result.stderr, /found 16\.20\.0 at .*\nxx {2}The install finished, but this is still missing/);
  assert.doesNotMatch(result.stdout, /^core/m);
});

test("the earlier --install-node and the environment variables work like the flag", posix, async (t) => {
  for (const [args, env] of [
    [["--yes", "--install-node"], {}],
    [["--yes"], { OPENVIKING_WITH_DEPENDENCIES: "1" }],
    [["--yes"], { OPENVIKING_INSTALL_NODE: "1" }],
  ]) {
    const box = machine(t, { os: "Darwin", tools: { brew: INSTALL } });
    assertCoreGot(await box.run(args, env), args);
    assert.deepEqual(box.calls(), ["brew install node"]);
  }
});

test("without Homebrew or a terminal, a Mac installs the newest LTS package through a dialog", posix, async (t) => {
  const box = machine(t, { os: "Darwin", tools: { osascript: 'cp "$STOCK/node" "$BIN/node"' } });
  publishNode(box.dist, RELEASES, { version: "v26.8.0" });
  const result = await box.run(["--yes", "--with-dependencies"]);

  assertCoreGot(result, ["--yes", "--with-dependencies"]);
  const call = box.calls().join("\n");
  assert.match(call, /^osascript -e on run argv -e display dialog "OpenViking installer needs to install Node\.js/);
  assert.match(call, /do shell script "\/usr\/sbin\/installer -pkg " & quoted form of \(item 1 of argv\) & " -target \/" with administrator privileges/);
  assert.match(call, /\/node-v26\.8\.0\.pkg$/);
  assert.doesNotMatch(call, /^sudo/m);
});

test("a Node.js package that fails its checksum is not installed", posix, async (t) => {
  const box = machine(t, { os: "Darwin", tools: { osascript: "" } });
  publishNode(box.dist, RELEASES, { version: "v26.8.0", sha256: "1".repeat(64) });
  const result = await box.run(["--yes", "--with-dependencies"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /node-v26\.8\.0\.pkg could not be verified against its SHASUMS256\.txt/);
  assert.deepEqual(box.calls(), []);
});

test("cancelling the macOS dialog ends the run", posix, async (t) => {
  const box = machine(t, { os: "Darwin", tools: { osascript: "echo 'execution error: User canceled. (-128)' >&2; exit 1" } });
  publishNode(box.dist, RELEASES, { version: "v26.8.0" });
  const result = await box.run(["--yes", "--with-dependencies"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Cancelled; Node\.js was not installed\./);
  assert.doesNotMatch(result.stderr, /--with-dependencies/);
  assert.doesNotMatch(result.stdout, /^core/m);
});

test("--help without Node.js explains itself and installs nothing", posix, async (t) => {
  const box = machine(t, { tools: apt() });
  const result = await box.run(["--help"]);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /The full option list comes from the installer/);
  assert.match(result.stdout, /--with-dependencies/);
  assert.deepEqual(box.calls(), []);
});

const terminal = { skip: python ? false : "needs python3 for a terminal" };

test("in a terminal it asks once, reading the answer from there and not from the script", terminal, (t) => {
  // -y is the API key here, so the question still comes.
  const args = ["--api-key", "-y"];
  const accepted = machine(t, { tools: apt() });
  const yes = accepted.runInTerminal(args, "\n");
  assert.equal(yes.status, 0, yes.stdout);
  assert.match(yes.stdout, /^ +sudo apt-get install -y --no-install-recommends nodejs npm\r?$/m);
  assert.match(yes.stdout, /administrator rights; sudo may ask for your password/);
  assert.equal(yes.stdout.match(/\[Y\/n\]/g).length, 1);
  assert.match(yes.stdout, /^core \[--api-key\] \[-y\]\r?$/m);
  assert.ok(changes(accepted.calls()).includes("sudo apt-get install -y --no-install-recommends nodejs npm"));

  const declined = machine(t, { tools: apt() });
  const no = declined.runInTerminal(args, "n\n");
  assert.equal(no.status, 1, no.stdout);
  assert.match(no.stdout, /Nothing was installed\./);
  assert.match(no.stdout, /https:\/\/nodejs\.org\/en\/download/);
  assert.deepEqual(changes(declined.calls()), []);
  assert.equal(declined.hasNode(), false);
});

test("in a terminal, a Mac without Homebrew installs the package through sudo", terminal, (t) => {
  // This sudo only logs: the real installer is not there to run.
  const box = machine(t, { os: "Darwin", tools: { sudo: 'cp "$STOCK/node" "$BIN/node"' } });
  publishNode(box.dist, RELEASES, { version: "v26.8.0" });
  const result = box.runInTerminal(["--harness", "claude"], "\n");

  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /^core \[--harness\] \[claude\]\r?$/m);
  assert.match(box.calls().join("\n"), /^sudo \/usr\/sbin\/installer -pkg .*\/node-v26\.8\.0\.pkg -target \/$/);
});

test("--yes in a terminal does not ask", terminal, (t) => {
  const box = machine(t, { tools: apt() });
  const result = box.runInTerminal(["--yes"], "\n");
  assert.equal(result.status, 1, result.stdout);
  assert.doesNotMatch(result.stdout, /\[Y\/n\]/);
  assert.deepEqual(changes(box.calls()), []);
});
