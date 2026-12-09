/**
 * The Windows launcher (install.ps1), run whole against a local download site
 * and a stub engine, and its bootstrap (bootstrap.ps1, served at
 * /install.ps1), run through it. install.sh is covered by the upstream install
 * tests.
 *
 * Runs where a PowerShell is found (`pwsh` on PATH, OPENVIKING_TEST_PWSH, and
 * on Windows also Windows PowerShell 5.1): argument hand-off as JSON, -File,
 * the scriptblock form and `irm | iex`, the download-base choice and marker
 * check, Node.js missing or too old, the proxy hand-off, the checksum refusal.
 * Windows only: installing Node.js from a zip site, and a real install and
 * uninstall through the real engine.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ENGINE_MARKER, ENTRY, ZIP_TOP_DIR } from "./layout.mjs";
import { FAKES, installFakeCli, readCliLog } from "../testing/fake-cli.mjs";
import { stagedBundle } from "../testing/staged-bundle.mjs";
import { withMockOpenViking, writeJson } from "../testing/support.mjs";
import { zipBytes } from "../testing/zip.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SHARED = path.resolve(HERE, "..");
const LAUNCHER = path.join(SHARED, "install.ps1");
const BOOTSTRAP = path.join(SHARED, "bootstrap.ps1");
const BUILD_ZIP = path.join(SHARED, "..", "..", ".github", "scripts", "build-installer-zip.mjs");
const IS_WINDOWS = process.platform === "win32";
// A profile name with a space, an apostrophe and CJK.
const PROFILE_NAME = "Jane O'Doe 张三";

// ---------------------------------------------------------------------------
// helpers

function onPath(name) {
  for (const dir of String(process.env.PATH || process.env.Path || "").split(path.delimiter)) {
    const file = dir && path.join(dir, name + (IS_WINDOWS ? ".exe" : ""));
    try { if (file && statSync(file).isFile()) return file; } catch {}
  }
  return null;
}

/** The PowerShells to run under: pwsh 7 when present; on Windows also 5.1. */
function shells() {
  const out = [];
  const pwsh = process.env.OPENVIKING_TEST_PWSH || onPath("pwsh");
  if (pwsh) out.push({ name: "pwsh", file: pwsh });
  const winps = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (IS_WINDOWS && existsSync(winps)) out.push({ name: "powershell-5.1", file: winps });
  return out;
}
const SHELLS = shells();
const NO_SHELL = SHELLS.length === 0 ? "no PowerShell found (install pwsh or set OPENVIKING_TEST_PWSH)" : false;
const WINDOWS_ONLY = IS_WINDOWS ? NO_SHELL : "Windows only";

/** An env copy with names set case-insensitively, as Windows treats them. */
function envWith(base, changes) {
  const out = { ...base };
  for (const [name, value] of Object.entries(changes)) {
    for (const key of Object.keys(out)) {
      if (key.toLowerCase() === name.toLowerCase()) delete out[key];
    }
    if (value !== undefined && value !== null) out[name] = value;
  }
  return out;
}

// Async: the download site these runs fetch from lives in this process.
function run(file, args, { env, cwd, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: `${stderr}${error}` }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

/**
 * Serve `routes` ({path: body | () => body}); with `files`, other paths under
 * `/dl/` are read from that directory, laid out like the download site.
 */
async function withServer(routes, fn, { files } = {}) {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, "http://x").pathname;
    let body = routes[pathname];
    if (body === undefined && files && pathname.startsWith("/dl/")) {
      const file = path.join(files, ...decodeURIComponent(pathname.slice(4)).split("/"));
      if (!path.relative(files, file).startsWith("..") && existsSync(file) && statSync(file).isFile()) body = readFileSync(file);
    }
    if (body === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/octet-stream" });
    res.end(typeof body === "function" ? body() : body);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** A zip of {name: text|Buffer} with the directories each name needs. */
function zipOf(files) {
  const dirs = new Set();
  for (const name of Object.keys(files)) {
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i += 1) dirs.add(`${parts.slice(0, i).join("/")}/`);
  }
  const entries = [...[...dirs].map((name) => ({ name, data: Buffer.alloc(0), mode: 0o40755 })),
    ...Object.entries(files).map(([name, data]) => ({ name, data: Buffer.from(data), mode: 0o100644 }))];
  return zipBytes(entries.sort((a, b) => (a.name < b.name ? -1 : 1)));
}

// Records what the launcher handed it and exits with STUB_EXIT.
const STUB_ENGINE = `import fs from "node:fs";
const pick = (names) => Object.fromEntries(names.map((n) => [n, process.env[n] ?? null]));
fs.writeFileSync(process.env.STUB_OUT, JSON.stringify({
  argv: process.argv.slice(1),
  json: process.env.OPENVIKING_INSTALL_ARGV ?? null,
  env: pick(["OPENVIKING_DOWNLOAD_BASE", "OPENVIKING_INSTALLER_REEXEC", "OPENVIKING_NODE_SOURCE", "NODE_USE_ENV_PROXY", "HTTPS_PROXY", "NO_PROXY", "PATH"]),
  execPath: process.execPath,
}));
process.exit(Number(process.env.STUB_EXIT || 0));
`;

function stubZip({ name = "openviking-installer" } = {}) {
  return zipOf({
    [`${ZIP_TOP_DIR}/${ENGINE_MARKER}`]: `${JSON.stringify({ schema: 1, name, version: "test", entry: ENTRY })}\n`,
    [`${ZIP_TOP_DIR}/${ENTRY}`]: STUB_ENGINE,
  });
}
const STUB_ROUTES = () => ({ "/dl/memory-plugin-shared/installer.zip": stubZip() });

/**
 * A temp profile whose path has a space, an apostrophe and CJK, a bin dir
 * with node.exe (a link to this Node on POSIX, where nothing else is named
 * so), and the env a launcher run gets.
 */
function sandbox({ withNode = true } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "ov-launcher-"));
  const home = path.join(root, PROFILE_NAME);
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  mkdirSync(path.join(home, "AppData", "Local"), { recursive: true });
  mkdirSync(path.join(home, "AppData", "Roaming"), { recursive: true });
  let pathValue;
  if (IS_WINDOWS) {
    const sys = process.env.SystemRoot || "C:\\Windows";
    const system = [path.join(sys, "System32"), sys, path.join(sys, "System32", "WindowsPowerShell", "v1.0")];
    pathValue = [bin, ...(withNode ? [path.dirname(process.execPath)] : []), ...system].join(";");
  } else {
    if (withNode) symlinkSync(process.execPath, path.join(bin, "node.exe"));
    pathValue = [bin, "/usr/bin", "/bin"].join(":");
    // Windows' tar.exe, played by unzip: the launcher runs it as tar -xf <zip> in the destination.
    mkdirSync(path.join(root, "windows", "System32"), { recursive: true });
    writeFileSync(path.join(root, "windows", "System32", "tar.exe"), '#!/bin/sh\nexec unzip -qo "$2"\n', { mode: 0o755 });
  }
  const clean = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(OPENVIKING_|NODE_USE_ENV_PROXY$|HTTPS?_PROXY$|NO_PROXY$|NODE_OPTIONS$)/iu.test(key)));
  const out = path.join(root, "stub-out.json");
  const env = envWith(clean, {
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: path.join(home, "AppData", "Local"),
    APPDATA: path.join(home, "AppData", "Roaming"),
    PATH: pathValue,
    STUB_OUT: out,
    ...(IS_WINDOWS ? {} : { SystemRoot: path.join(root, "windows") }),
  });
  return { root, home, bin, env, out, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

// -ExecutionPolicy Bypass: a runner's policy may refuse an unsigned file (pwsh on Linux ignores it).
const fileArgs = (args, script = LAUNCHER) => ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, ...args];
const commandArgs = (command) => ["-NoProfile", "-NonInteractive", "-Command", command];
const readStub = (box) => JSON.parse(readFileSync(box.out, "utf8"));
const psQuote = (text) => `'${String(text).replace(/'/gu, "''")}'`;

test("install.ps1 and bootstrap.ps1 are ASCII without a BOM", () => {
  for (const file of [LAUNCHER, BOOTSTRAP]) {
    const offending = [];
    readFileSync(file).toString("latin1").split("\n").forEach((line, i) => {
      if (/[^\t\r\x20-\x7e]/u.test(line)) offending.push(i + 1);
    });
    assert.deepEqual(offending, [], `${path.basename(file)}: Windows PowerShell 5.1 misreads UTF-8 served without a charset`);
  }
});

for (const shell of SHELLS.length ? SHELLS : [{ name: "PowerShell" }]) {
  const skip = NO_SHELL;

  test(`${shell.name}: -File and the scriptblock form hand every argument to the engine as JSON, with its exit code and the proxy`, { skip }, async () => {
    const box = sandbox();
    try {
      await withServer(STUB_ROUTES(), async (site) => {
        // A proxy the user set reaches Node with NODE_USE_ENV_PROXY, which makes its fetch use it.
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl`, STUB_EXIT: "7", HTTPS_PROXY: "http://proxy.example:8080" });
        const args = ["--yes", "--harness", "claude,codex", "--api-key", "", "--url", "https://h.example/p?a=1&b=2", "--lang", "zh", "--account", "张三 O'Doe"];
        const result = await run(shell.file, fileArgs(args), { env });
        assert.equal(result.code, 7, result.stdout + result.stderr);
        const stub = readStub(box);
        assert.deepEqual(stub.argv.slice(1), []);
        assert.ok(stub.argv[0].endsWith(path.join(ZIP_TOP_DIR, ...ENTRY.split("/"))), stub.argv[0]);
        assert.deepEqual(JSON.parse(stub.json), args);
        assert.equal(stub.env.OPENVIKING_DOWNLOAD_BASE, `${site}/dl`);
        assert.equal(stub.env.OPENVIKING_INSTALLER_REEXEC, "0");
        assert.equal(stub.env.OPENVIKING_NODE_SOURCE, null, "Node.js was already there");
        assert.equal(stub.env.HTTPS_PROXY, "http://proxy.example:8080");
        assert.equal(stub.env.NODE_USE_ENV_PROXY, "1");
        // Node.js used no proxy for a local server before that switch, so loopback still skips it.
        assert.equal(stub.env.NO_PROXY, "localhost,127.0.0.1,::1");
        assert.ok(!existsSync(path.dirname(path.dirname(path.dirname(path.dirname(stub.argv[0]))))), "temp dir removed");

        // The documented form with options: PowerShell hands `a,b` over as an array and `''` as an empty string.
        const command = `& ([scriptblock]::Create((Get-Content -Raw -LiteralPath ${psQuote(LAUNCHER)}))) `
          + `--yes --harness claude,codex --api-key '' --url 'https://h.example/a b?q="x"' -y; exit $LASTEXITCODE`;
        const block = await run(shell.file, commandArgs(command), { env: envWith(env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl/`, STUB_EXIT: "0", NO_PROXY: "corp.example" }) });
        assert.equal(block.code, 0, block.stdout + block.stderr);
        assert.deepEqual(JSON.parse(readStub(box).json),
          ["--yes", "--harness", "claude,codex", "--api-key", "", "--url", 'https://h.example/a b?q="x"', "-y"]);
        assert.equal(readStub(box).env.OPENVIKING_DOWNLOAD_BASE, `${site}/dl`, "trailing slash trimmed");
        assert.equal(readStub(box).env.NO_PROXY, "corp.example", "the user's NO_PROXY is kept");
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: irm | iex runs from a web server, leaves the session as it was and sets $LASTEXITCODE`, { skip }, async () => {
    const box = sandbox();
    try {
      await withServer({ ...STUB_ROUTES(), "/install.ps1": readFileSync(LAUNCHER) }, async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl`, OPENVIKING_YES: "1", STUB_EXIT: "5" });
        // The TLS setting is process-wide: SystemDefault must not become Tls12 (TLS 1.3 off).
        const command = [
          "$pathBefore = $env:PATH",
          "$tlsBefore = [string][Net.ServicePointManager]::SecurityProtocol",
          `irm ${site}/install.ps1 | iex`,
          "$code = $LASTEXITCODE",
          "if ($env:PATH -ne $pathBefore) { $code = 'PATH changed' }",
          "if ([string][Net.ServicePointManager]::SecurityProtocol -ne $tlsBefore) { $code = \"TLS changed from $tlsBefore to $([Net.ServicePointManager]::SecurityProtocol)\" }",
          "$leaked = @(Get-Variable -Name 'OpenViking*' -ErrorAction SilentlyContinue).Count + @(Get-Command -Name 'Invoke-Main' -ErrorAction SilentlyContinue).Count",
          "$argvLeft = [string]$env:OPENVIKING_INSTALL_ARGV",
          "Write-Output \"code=$code leaked=$leaked argv=[$argvLeft] alive=yes\"",
          "exit 0",
        ].join("; ");
        const result = await run(shell.file, commandArgs(command), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.match(result.stdout, /code=5 leaked=0 argv=\[\] alive=yes/u, "no exit: the session kept running");
        assert.deepEqual(JSON.parse(readStub(box).json), []);

        // The form the header gives for cmd and CI hands the code to the process.
        const ci = await run(shell.file, commandArgs(`irm ${site}/install.ps1 | iex; exit $LASTEXITCODE`), { env });
        assert.equal(ci.code, 5, ci.stdout + ci.stderr);
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: the first download whose marker names the installer wins; with none it is exit 1`, { skip }, async () => {
    const box = sandbox();
    try {
      const routes = {
        "/bad/memory-plugin-shared/installer.zip": stubZip({ name: "something-else" }),
        "/good/memory-plugin-shared/installer.zip": stubZip(),
      };
      await withServer(routes, async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `http://127.0.0.1:1/dl ${site}/missing  ${site}/bad ${site}/good`, OPENVIKING_LANG: "en" });
        const result = await run(shell.file, fileArgs(["--yes"]), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.equal(readStub(box).env.OPENVIKING_DOWNLOAD_BASE, `${site}/good`);
        rmSync(box.out);

        const none = await run(shell.file, fileArgs(["--yes"]), { env: envWith(env, { OPENVIKING_DOWNLOAD_BASE: `${site}/bad ${site}/missing` }) });
        assert.equal(none.code, 1, none.stdout + none.stderr);
        assert.match(none.stderr, /is not the OpenViking installer/u);
        assert.ok(!existsSync(box.out), "the engine never ran");
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: without Node.js it explains how to get it and returns 1; --help is still answered`, { skip }, async () => {
    const box = sandbox({ withNode: false });
    try {
      const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: "http://127.0.0.1:1/dl" });
      const result = await run(shell.file, fileArgs(["--yes", "--lang", "en"]), { env });
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.match(result.stderr, /OpenViking needs Node\.js 22 or newer\./u);
      assert.match(result.stdout, /winget install OpenJS\.NodeJS\.LTS/u);
      assert.match(result.stdout, /--install-node/u);

      // As install.sh answers it before looking for Node.js.
      const help = await run(shell.file, fileArgs(["-h", "--yes", "--lang", "en"]), { env });
      assert.equal(help.code, 0, help.stdout + help.stderr);
      assert.match(help.stdout, /The full option list comes from the installer/u);
      assert.ok(!existsSync(path.join(box.home, "AppData", "Local", "OpenViking")), "nothing installed");
    } finally {
      box.cleanup();
    }
  });

  // A node.exe that says v18 comes first on PATH: it is skipped, and the engine
  // sees the one the launcher chose first, since it writes hook commands for PATH's node.
  test(`${shell.name}: a too-old Node.js first on PATH is passed over, and the chosen one goes first`, { skip }, async () => {
    const box = sandbox();
    const old = path.join(box.root, "old-node");
    try {
      mkdirSync(old);
      await oldNodeExe(old);
      // POSIX: the sandbox links this node as bin/node.exe; Windows: its own directory is on PATH.
      const chosen = IS_WINDOWS ? path.dirname(process.execPath) : box.bin;
      await withServer(STUB_ROUTES(), async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl`, PATH: `${old}${path.delimiter}${box.env.PATH}` });
        const result = await run(shell.file, fileArgs(["--yes"]), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        // Windows compares PATH entries without case.
        const fold = (p) => (IS_WINDOWS ? p.replace(/[\\/]+$/u, "").toLowerCase() : p);
        const entries = readStub(box).env.PATH.split(path.delimiter).map(fold);
        assert.equal(entries[0], fold(chosen), entries.join(path.delimiter));
        // The rest is the PATH as it was (pwsh puts its own directory first), old node and all.
        assert.ok(entries.indexOf(fold(old)) > 0 && entries.indexOf(fold(old)) < entries.lastIndexOf(fold(chosen)), entries.join(path.delimiter));
      });
    } finally {
      box.cleanup();
    }
  });

  // The conversion runs only when Windows names a system proxy, so its function is run alone.
  test(`${shell.name}: the system proxy's bypass list reaches NO_PROXY in the form Node.js and curl read`, { skip }, async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "ov-ps-noproxy-"));
    try {
      const script = path.join(dir, "noproxy.ps1");
      writeFileSync(script, `param([string]$Launcher)
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Launcher, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($a) ($a -is [System.Management.Automation.Language.FunctionDefinitionAst]) -and ($a.Name -eq 'ConvertTo-NoProxy') }, $true)
. ([scriptblock]::Create($fn.Extent.Text))
ConvertTo-Json -Compress -InputObject @{ none = (ConvertTo-NoProxy ''); list = (ConvertTo-NoProxy '*.corp.example; intranet;<local>;10.*;192.168.1.5;localhost;*.corp.example') }
`);
      const result = await run(shell.file, fileArgs([LAUNCHER], script));
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.deepEqual(JSON.parse(result.stdout.trim().split(/\r?\n/u).pop()), {
        none: "localhost,127.0.0.1,::1",
        list: "localhost,127.0.0.1,::1,.corp.example,intranet,192.168.1.5",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/**
 * A node.exe in `dir` that answers every call with v18.20.0. POSIX: a shell
 * script. Windows: a real console program, built by Windows PowerShell 5.1's
 * Add-Type (pwsh 7 cannot build an exe), so PowerShell's Get-Command and its
 * native call treat it as they treat a real old Node.
 */
async function oldNodeExe(dir) {
  const file = path.join(dir, "node.exe");
  if (!IS_WINDOWS) {
    writeFileSync(file, "#!/bin/sh\necho v18.20.0\n", { mode: 0o755 });
    return;
  }
  const winps = SHELLS.find((s) => s.name === "powershell-5.1");
  assert.ok(winps, "Windows PowerShell 5.1 builds the stand-in program");
  // 5.1 with the module path it computes itself, not pwsh 7's.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  const source = "public static class OldNode { public static int Main(string[] args) { System.Console.WriteLine(\"v18.20.0\"); return 0; } }";
  const built = await run(winps.file, commandArgs("$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition $env:OV_SOURCE -OutputAssembly $env:OV_OUT -OutputType ConsoleApplication"),
    { env: { ...env, OV_SOURCE: source, OV_OUT: file } });
  assert.equal(built.code, 0, built.stdout + built.stderr);
}

// ---------------------------------------------------------------------------
// Node.js from a zip site, and a real install

// A Node.js download site in nodejs.org's layout whose zip holds this very node.exe.
function nodeSite({ corrupt = false } = {}) {
  const arch = process.arch === "arm64" ? "arm64" : "x64";
  const version = "v98.1.0";
  const name = `node-${version}-win-${arch}`;
  // The checksum case never runs it, so a few bytes stand in for node.exe there.
  const zip = zipOf({ [`${name}/node.exe`]: corrupt ? "not node" : readFileSync(process.execPath) });
  const sum = createHash("sha256").update(corrupt ? Buffer.from("other") : zip).digest("hex");
  return {
    "/node/index.json": JSON.stringify([
      { version: "v99.0.0", lts: false, files: [`win-${arch}-zip`] },
      { version, lts: "Test", files: ["linux-x64", `win-${arch}-zip`] },
    ]),
    [`/node/${version}/SHASUMS256.txt`]: `${"0".repeat(64)}  node-${version}.tar.gz\n${sum}  ${name}.zip\n`,
    [`/node/${version}/${name}.zip`]: zip,
  };
}

const USER_ENV_KEY = "registry::HKEY_CURRENT_USER\\Environment";
const SEED_ENTRY = "%USERPROFILE%\\ov-seed-bin";

/**
 * The user PATH as HKCU stores it (unexpanded) and its value kind, read
 * through a UTF-8 file: a redirected PowerShell writes stdout in the OEM code
 * page, which would lose the CJK of the sandbox profile.
 */
async function readUserPath(shell, dir) {
  const out = path.join(dir, "user-path.json");
  const script = `$k = Get-Item -LiteralPath '${USER_ENV_KEY}'; `
    + "$v = [string]$k.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); $kind = [string]$k.GetValueKind('Path'); "
    + "[IO.File]::WriteAllText($env:OV_OUT, (ConvertTo-Json -InputObject @{ value = $v; kind = $kind } -Compress), (New-Object Text.UTF8Encoding($false)))";
  const result = await run(shell.file, commandArgs(script), { env: { ...process.env, OV_OUT: out } });
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const read = JSON.parse(readFileSync(out, "utf8").replace(/^\uFEFF/u, ""));
  rmSync(out);
  return { value: read.value, entries: read.value.split(";").filter(Boolean), kind: read.kind };
}

async function setUserPath(shell, type, value) {
  const result = await run(shell.file, commandArgs(`Set-ItemProperty -Type ${type} -LiteralPath '${USER_ENV_KEY}' -Name Path -Value $env:OV_VALUE`),
    { env: { ...process.env, OV_VALUE: value } });
  assert.equal(result.code, 0, result.stdout + result.stderr);
}

const sameDir = (a, b) => a.replace(/[\\/]+$/u, "").toLowerCase() === b.replace(/[\\/]+$/u, "").toLowerCase();

for (const shell of SHELLS.length ? SHELLS : [{ name: "PowerShell" }]) {
  test(`${shell.name}: with --install-node it installs Node.js from the zip site and runs the engine with it`, { skip: WINDOWS_ONLY }, async () => {
    const box = sandbox({ withNode: false });
    // The user PATH in HKCU, saved and put back with its value kind: the zip path writes it.
    const saved = await readUserPath(shell, box.root);
    try {
      await withServer({ ...nodeSite(), ...STUB_ROUTES() }, async (base) => {
        // An entry naming a variable, which must stay unexpanded (REG_EXPAND_SZ).
        await setUserPath(shell, "ExpandString", `${SEED_ENTRY};${saved.value}`);
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${base}/dl`, OPENVIKING_NODE_DIST: `${base}/node` });
        const result = await run(shell.file, fileArgs(["--yes", "--install-node", "--lang", "en"]), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        const installed = path.join(box.home, "AppData", "Local", "OpenViking", "node", "node.exe");
        assert.ok(existsSync(installed), "node.exe in %LOCALAPPDATA%\\OpenViking\\node");
        const stub = readStub(box);
        assert.equal(stub.execPath.toLowerCase(), installed.toLowerCase());
        assert.equal(stub.env.OPENVIKING_NODE_SOURCE, "zip");
        assert.match(result.stdout, /v98\.1\.0/u);

        // Every bare `node` a registration names resolves through this entry in
        // windows and agents started later: first in the user PATH, which stays
        // REG_EXPAND_SZ with the entries naming variables left unexpanded.
        const userPath = await readUserPath(shell, box.root);
        assert.equal(userPath.kind, "ExpandString");
        assert.ok(sameDir(userPath.entries[0], path.dirname(installed)), userPath.entries.join(";"));
        assert.equal(userPath.entries[1], SEED_ENTRY, userPath.entries.join(";"));

        // The next run finds it there, PATH or not, and leaves the user PATH alone.
        rmSync(box.out);
        const again = await run(shell.file, fileArgs(["--yes"]), { env: envWith(env, { OPENVIKING_NODE_DIST: "http://127.0.0.1:1/node" }) });
        assert.equal(again.code, 0, again.stdout + again.stderr);
        assert.equal(readStub(box).env.OPENVIKING_NODE_SOURCE, null);
        assert.deepEqual((await readUserPath(shell, box.root)).entries, userPath.entries);
      });
    } finally {
      await setUserPath(shell, saved.kind === "String" ? "String" : "ExpandString", saved.value);
      box.cleanup();
    }
  });

  // Runs on POSIX too: the checksum refusal comes before anything Windows-only.
  test(`${shell.name}: a Node.js zip that fails its checksum is not installed`, { skip: NO_SHELL }, async () => {
    const box = sandbox({ withNode: false });
    try {
      await withServer(nodeSite({ corrupt: true }), async (base) => {
        const env = envWith(box.env, {
          OPENVIKING_NODE_DIST: `${base}/node`, OPENVIKING_INSTALL_NODE: "1", OPENVIKING_LANG: "en",
          // Read only when the registry is not there to say (POSIX).
          ...(IS_WINDOWS ? {} : { PROCESSOR_ARCHITECTURE: process.arch === "arm64" ? "ARM64" : "AMD64" }),
        });
        const result = await run(shell.file, fileArgs(["--yes"]), { env });
        assert.equal(result.code, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /SHA-256/u);
        assert.ok(!existsSync(path.join(box.home, "AppData", "Local", "OpenViking", "node")), "nothing installed");
      });
    } finally {
      box.cleanup();
    }
  });

  // The real installer.zip and engine: needs the staged plugin bundle
  // (testing/staged-bundle.mjs; CI stages it beforehand, with Git Bash, and
  // names it in OPENVIKING_TEST_BUNDLE_DIR) and the fake agent CLIs.
  test(`${shell.name}: a real install and uninstall through the launcher`, { skip: WINDOWS_ONLY }, async () => {
    const bundle = await stagedBundle();
    const box = sandbox();
    try {
      const zip = path.join(box.root, "installer.zip");
      const { buildInstallerZip } = await import(pathToFileURL(BUILD_ZIP).href);
      await buildInstallerZip(zip, "20261204-test");
      installFakeCli(box.bin, "claude", FAKES.claude());
      const log = path.join(box.root, "cli-log.jsonl");
      await withMockOpenViking((req, res) => writeJson(res, { status: "ok", result: {} }), async (server) => {
        // One site, as the docs hosts serve it: the engine zip and the staged release beside it.
        await withServer({ "/dl/memory-plugin-shared/installer.zip": () => readFileSync(zip) }, async (site) => {
          const env = envWith(box.env, {
            OPENVIKING_DOWNLOAD_BASE: `${site}/dl`,
            OPENVIKING_SKIP_VERSION_CHECK: "1",
            OPENVIKING_FAKE_CLI_LOG: log,
            OPENVIKING_FAKE_CLI_STATE: path.join(box.root, "cli-state"),
          });
          const install = await run(shell.file, fileArgs(["--yes", "--harness", "claude,cursor", "--url", server, "--api-key", ""]), { env });
          assert.equal(install.code, 0, install.stdout + install.stderr);
          assert.ok(readCliLog(log).some((call) => call.cli === "claude" && call.argv[0] === "plugin"), "claude plugin commands ran");
          const cursorHooks = path.join(box.home, ".cursor", "hooks.json");
          assert.match(readFileSync(cursorHooks, "utf8"), /scripts\/hook\.mjs/u);

          const uninstall = await run(shell.file, fileArgs(["--uninstall", "--yes", "--harness", "cursor"]), { env });
          assert.equal(uninstall.code, 0, uninstall.stdout + uninstall.stderr);
          if (existsSync(cursorHooks)) assert.doesNotMatch(readFileSync(cursorHooks, "utf8"), /openviking|scripts\/hook\.mjs/iu);
          assert.ok(!existsSync(path.join(box.home, ".openviking", "agent-integrations", "cursor")), "cursor integration removed");
        }, { files: fileURLToPath(bundle.base) });
      });
    } finally {
      box.cleanup();
    }
  });
}

// ---------------------------------------------------------------------------
// bootstrap.ps1, served at /install.ps1: it fetches the real install.ps1 from
// the download site and runs it, which runs the stub engine.

/** A site serving the bootstrap at /install.ps1 and install.ps1 with the stub engine under /dl. */
const BOOTSTRAP_ROUTES = () => ({
  "/install.ps1": readFileSync(BOOTSTRAP),
  "/dl/memory-plugin-shared/install.ps1": readFileSync(LAUNCHER),
  ...STUB_ROUTES(),
});

for (const shell of SHELLS.length ? SHELLS : [{ name: "PowerShell" }]) {
  const skip = NO_SHELL;

  test(`${shell.name}: bootstrap.ps1 in the scriptblock form hands its arguments to install.ps1`, { skip }, async () => {
    const box = sandbox();
    try {
      await withServer(BOOTSTRAP_ROUTES(), async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl/` });
        const command = `& ([scriptblock]::Create((irm ${site}/install.ps1))) `
          + "--yes --harness claude,codex --api-key '' --url 'https://h.example/a b' -y; exit $LASTEXITCODE";
        const result = await run(shell.file, commandArgs(command), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        const stub = readStub(box);
        assert.deepEqual(JSON.parse(stub.json), ["--yes", "--harness", "claude,codex", "--api-key", "", "--url", "https://h.example/a b", "-y"]);
        assert.equal(stub.env.OPENVIKING_DOWNLOAD_BASE, `${site}/dl`);
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: bootstrap.ps1 through irm | iex reads the environment and leaves the session as it was`, { skip }, async () => {
    const box = sandbox();
    try {
      await withServer(BOOTSTRAP_ROUTES(), async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl`, OPENVIKING_YES: "1", OPENVIKING_HARNESS: "codex" });
        const command = [
          "$before = @(Get-Variable | ForEach-Object { $_.Name })",
          "$prefs = \"$ErrorActionPreference $ProgressPreference\"",
          `irm ${site}/install.ps1 | iex`,
          "$new = @(Get-Variable | Where-Object { ($before + @('before', 'prefs', 'LASTEXITCODE')) -notcontains $_.Name } | ForEach-Object { $_.Name })",
          "if (\"$ErrorActionPreference $ProgressPreference\" -ne $prefs) { $new += 'preferences' }",
          "Write-Output \"new=[$($new -join ',')] base=[$env:OPENVIKING_DOWNLOAD_BASE]\"",
          "exit 0",
        ].join("; ");
        const result = await run(shell.file, commandArgs(command), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.match(result.stdout, new RegExp(`new=\\[\\] base=\\[${site}/dl\\]`, "u"));
        assert.deepEqual(JSON.parse(readStub(box).json), []);
        assert.equal(readStub(box).env.OPENVIKING_DOWNLOAD_BASE, `${site}/dl`);
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: bootstrap.ps1 hands back the installer's exit code as install.ps1 does`, { skip }, async () => {
    const box = sandbox();
    try {
      await withServer(BOOTSTRAP_ROUTES(), async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `${site}/dl` });
        for (const code of ["0", "3"]) {
          const stubEnv = envWith(env, { STUB_EXIT: code });
          // In the session: $LASTEXITCODE, with the session still running.
          const session = await run(shell.file, commandArgs(`irm ${site}/install.ps1 | iex; Write-Output "code=$LASTEXITCODE"; exit 0`), { env: stubEnv });
          assert.match(session.stdout, new RegExp(`code=${code}\\b`, "u"), session.stdout + session.stderr);
          // The form the header gives for cmd and CI, and the file run.
          const ci = await run(shell.file, commandArgs(`irm ${site}/install.ps1 | iex; exit $LASTEXITCODE`), { env: stubEnv });
          assert.equal(ci.code, Number(code), ci.stdout + ci.stderr);
          const file = await run(shell.file, fileArgs(["--yes"], BOOTSTRAP), { env: stubEnv });
          assert.equal(file.code, Number(code), file.stdout + file.stderr);
        }
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: bootstrap.ps1 passes over locations that fail or serve something else`, { skip }, async () => {
    const box = sandbox();
    try {
      const routes = {
        ...BOOTSTRAP_ROUTES(),
        "/page/memory-plugin-shared/install.ps1": "<!doctype html>\n<html><body># OpenViking context plugin installer for Windows. </body></html>\n",
      };
      await withServer(routes, async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `http://127.0.0.1:1/dl ${site}/missing ${site}/page ${site}/dl` });
        const result = await run(shell.file, fileArgs(["--yes"], BOOTSTRAP), { env });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.equal(readStub(box).env.OPENVIKING_DOWNLOAD_BASE, `${site}/dl`);
      });
    } finally {
      box.cleanup();
    }
  });

  test(`${shell.name}: bootstrap.ps1 is not held up by a location that never answers`, { skip }, async () => {
    const box = sandbox();
    // Accepts the connection and never answers.
    const sockets = [];
    const silent = createTcpServer((socket) => {
      // The losing download is cancelled, which on Windows resets the connection.
      socket.on("error", () => {});
      sockets.push(socket);
    });
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
    try {
      await withServer(BOOTSTRAP_ROUTES(), async (site) => {
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: `http://127.0.0.1:${silent.address().port}/dl ${site}/dl` });
        const started = Date.now();
        const result = await run(shell.file, fileArgs(["--yes"], BOOTSTRAP), { env, timeoutMs: 60_000 });
        assert.equal(result.code, 0, result.stdout + result.stderr);
        assert.equal(readStub(box).env.OPENVIKING_DOWNLOAD_BASE, `${site}/dl`);
        assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
      });
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => silent.close(resolve));
      box.cleanup();
    }
  });

  test(`${shell.name}: bootstrap.ps1 with no location serving the installer names them and returns 1`, { skip }, async () => {
    const box = sandbox();
    try {
      await withServer(BOOTSTRAP_ROUTES(), async (site) => {
        const bases = `${site}/missing http://127.0.0.1:1/dl`;
        const env = envWith(box.env, { OPENVIKING_DOWNLOAD_BASE: bases, OPENVIKING_LANG: "en" });
        const result = await run(shell.file, commandArgs(`irm ${site}/install.ps1 | iex; exit $LASTEXITCODE`), { env });
        assert.equal(result.code, 1, result.stdout + result.stderr);
        assert.match(result.stderr, new RegExp(`Could not download the OpenViking installer from: ${bases}`, "u"));
        assert.ok(!existsSync(box.out), "the engine never ran");
      });
    } finally {
      box.cleanup();
    }
  });
}
