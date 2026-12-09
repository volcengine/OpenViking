import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const hostCompat = join(ROOT, ".github", "scripts", "host-compat.mjs");

/**
 * A plugin whose tests import the shared test harness beside it in the
 * repository, the way examples/dsh-memory-plugin's tests do. host-compat copies
 * the plugin into a scratch directory before running its tests, so it has to
 * bring that sibling along or the import cannot resolve.
 */
function writeFixture(root) {
  const scripts = join(root, ".github", "scripts");
  mkdirSync(scripts, { recursive: true });
  writeFileSync(join(scripts, "host-compat.mjs"), readFileSync(hostCompat, "utf8"));
  writeFileSync(join(root, ".github", "host-compat.json"), JSON.stringify({
    hosts: [{
      id: "fixture",
      name: "Fixture Host",
      plugin: "examples/fixture-plugin",
      probe: "@fixture/host",
      tags: [],
      packages: "^@fixture/host(-.+)?$",
      includePrerelease: true,
      tests: "*.test.mjs",
    }],
  }));

  const plugin = join(root, "examples", "fixture-plugin");
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, "package.json"), JSON.stringify({
    name: "@fixture/plugin",
    version: "1.0.0",
    type: "module",
    devDependencies: { "@fixture/host": "1.0.0" },
  }));
  writeFileSync(join(plugin, "fixture.test.mjs"), `
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

test("fixture host stages the shared test harness beside the plugin", () => {
  assert.ok(existsSync(join(import.meta.dirname, "..", "memory-plugin-shared", "testing", "temp-home.mjs")));
});
`);

  const shared = join(root, "examples", "memory-plugin-shared", "testing");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "temp-home.mjs"), "export const staged = true;\n");

  // host-compat installs before it reads semver from the plugin directory. The
  // fixture has no real host packages, so npm only has to provide semver.
  const bin = join(root, "bin");
  mkdirSync(bin);
  const npm = join(bin, "npm");
  writeFileSync(npm, `#!/usr/bin/env node
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const semver = join(process.cwd(), "node_modules", "semver");
mkdirSync(semver, { recursive: true });
writeFileSync(join(semver, "package.json"), JSON.stringify({ name: "semver", version: "7.0.0", main: "index.js" }));
writeFileSync(join(semver, "index.js"), "exports.satisfies = () => true;\\n");
`);
  chmodSync(npm, 0o755);
  return bin;
}

test("staged plugin resolves the shared test harness beside it", () => {
  const root = mkdtempSync(join(tmpdir(), "host-compat-test-"));
  try {
    const bin = writeFixture(root);
    const env = { ...process.env, PATH: `${bin}${process.platform === "win32" ? ";" : ":"}${process.env.PATH}` };
    // The nested `node --test` host-compat runs must not inherit this file's
    // test-runner context.
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    const result = spawnSync(process.execPath, [
      join(root, ".github", "scripts", "host-compat.mjs"),
      "--host", "fixture",
      "--version", "1.0.0",
    ], {
      cwd: root,
      encoding: "utf8",
      env,
    });
    console.log(result.stdout.trim());
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
