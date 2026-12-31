import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./kimicode-plugin.mjs", import.meta.url));

function run(...args) {
  return runWith([], ...args);
}

function runWith(nodeArgs, ...args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [...nodeArgs, script, ...args], (error, stdout, stderr) => {
      resolve({ code: error?.code || 0, stdout, stderr });
    });
  });
}

/**
 * Make the registry write fail until the returned function is called. POSIX:
 * a read-only plugins directory refuses the temporary file. Windows ignores
 * a directory's read-only bit, so there another process holds installed.json
 * open without FILE_SHARE_DELETE, as an editor or a scanner may, and the
 * rename over it is refused.
 */
async function refuseRegistryWrites(plugins, registry) {
  if (process.platform !== "win32") {
    await chmod(plugins, 0o555);
    return () => chmod(plugins, 0o755);
  }
  const shell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const script = "$f = [IO.File]::Open($env:OV_LOCK_TARGET, 'Open', 'Read', 'Read'); "
    + "[Console]::Out.WriteLine('ready'); [Console]::Out.Flush(); [void][Console]::In.ReadLine(); $f.Close()";
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));
  const child = spawn(shell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...env, OV_LOCK_TARGET: registry }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
  });
  const closed = new Promise((resolve) => child.on("close", resolve));
  let out = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { out += chunk; });
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => { out += chunk; if (out.includes("ready")) resolve(); });
    child.on("error", reject);
    child.on("close", (code) => reject(new Error(`the holder of ${registry} exited ${code}: ${out}`)));
  });
  return async () => { child.stdin.end(); await closed; };
}

test("install preserves unrelated records and remove deletes only OpenViking", async () => {
  const root = await mkdtemp(join(tmpdir(), "ov-kimi-install-"));
  const source = join(root, "source");
  const home = join(root, "home");
  await mkdir(source, { recursive: true });
  await mkdir(join(home, "plugins"), { recursive: true });
  await writeFile(join(source, "kimi.plugin.json"), JSON.stringify({ name: "openviking-memory" }));
  await writeFile(join(source, "marker"), "new");
  await writeFile(join(home, "plugins", "installed.json"), JSON.stringify({
    version: 2,
    plugins: [
      { id: "someone-else", root: "/third-party", enabled: false },
      {
        id: "openviking-memory",
        root: "/stale-managed-copy",
        source: "local-path",
        originalSource: "/deleted-staging-bundle",
        enabled: false,
        installedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  }));

  const installed = await run("install", home, source);
  assert.equal(installed.code, 0, installed.stderr);
  let registry = JSON.parse(await readFile(join(home, "plugins", "installed.json"), "utf8"));
  assert.equal(registry.version, 2);
  assert.equal(registry.plugins.find((item) => item.id === "someone-else").enabled, false);
  const ours = registry.plugins.find((item) => item.id === "openviking-memory");
  assert.equal(ours.enabled, false);
  assert.equal(ours.installedAt, "2026-01-01T00:00:00.000Z");
  assert.equal("originalSource" in ours, false);
  assert.equal(existsSync(join(ours.root, "marker")), true);

  const removed = await run("remove", home);
  assert.equal(removed.code, 0, removed.stderr);
  registry = JSON.parse(await readFile(join(home, "plugins", "installed.json"), "utf8"));
  assert.deepEqual(registry.plugins.map((item) => item.id), ["someone-else"]);
  assert.equal(existsSync(ours.root), false);
});

test("invalid registry fails loudly without overwriting it", async () => {
  const root = await mkdtemp(join(tmpdir(), "ov-kimi-invalid-"));
  const source = join(root, "source");
  const home = join(root, "home");
  await mkdir(source, { recursive: true });
  await mkdir(join(home, "plugins"), { recursive: true });
  await writeFile(join(source, "kimi.plugin.json"), JSON.stringify({ name: "openviking-memory" }));
  const registry = join(home, "plugins", "installed.json");
  await writeFile(registry, "{invalid");
  const result = await run("install", home, source);
  assert.notEqual(result.code, 0);
  assert.equal(await readFile(registry, "utf8"), "{invalid");
});

test("a registry write failure restores the previous managed copy", async () => {
  const root = await mkdtemp(join(tmpdir(), "ov-kimi-rollback-"));
  const source = join(root, "source");
  const home = join(root, "home");
  const plugins = join(home, "plugins");
  const managed = join(plugins, "managed");
  const installed = join(managed, "openviking-memory");
  await mkdir(source, { recursive: true });
  await mkdir(installed, { recursive: true });
  await writeFile(join(source, "kimi.plugin.json"), JSON.stringify({ name: "openviking-memory" }));
  await writeFile(join(source, "marker"), "new");
  await writeFile(join(installed, "marker"), "old");
  const registry = join(plugins, "installed.json");
  const originalRegistry = JSON.stringify({
    version: 1,
    plugins: [{ id: "openviking-memory", root: installed, enabled: true }],
  });
  await writeFile(registry, originalRegistry);

  const release = await refuseRegistryWrites(plugins, registry);
  const result = await run("install", home, source);
  await release();

  assert.notEqual(result.code, 0);
  assert.equal(await readFile(join(installed, "marker"), "utf8"), "old");
  assert.equal(await readFile(registry, "utf8"), originalRegistry);
});

test("an install that cannot move the current copy aside leaves it and the registry as they were", async () => {
  const root = await mkdtemp(join(tmpdir(), "ov-kimi-held-"));
  const source = join(root, "source");
  const home = join(root, "home");
  const managed = join(home, "plugins", "managed");
  const installed = join(managed, "openviking-memory");
  await mkdir(source, { recursive: true });
  await mkdir(installed, { recursive: true });
  await writeFile(join(source, "kimi.plugin.json"), JSON.stringify({ name: "openviking-memory" }));
  await writeFile(join(installed, "kimi.plugin.json"), JSON.stringify({ name: "openviking-memory", old: true }));
  const registry = join(home, "plugins", "installed.json");
  const originalRegistry = JSON.stringify({ version: 1, plugins: [{ id: "openviking-memory", root: installed, enabled: true }] });
  await writeFile(registry, originalRegistry);
  // What Windows does while Kimi's MCP proxy runs in the plugin directory: the rename aside is refused.
  const preload = join(root, "held.cjs");
  await writeFile(preload, `const fsp = require("node:fs/promises");
const rename = fsp.rename;
fsp.rename = async (from, to) => {
  if (String(to).endsWith("-previous")) throw Object.assign(new Error("EBUSY: resource busy or locked, rename"), { code: "EBUSY" });
  return rename(from, to);
};
require("node:module").syncBuiltinESMExports();
`);

  const result = await runWith(["--require", preload], "install", home, source);

  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /EBUSY/u);
  assert.equal(JSON.parse(await readFile(join(installed, "kimi.plugin.json"), "utf8")).old, true);
  assert.deepEqual(await readdir(managed), ["openviking-memory"], "no staging copy left behind");
  assert.equal(await readFile(registry, "utf8"), originalRegistry);
});
