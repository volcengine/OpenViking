import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import semver from "semver";
import { PLUGIN_VERSION } from "./config.mjs";

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const FORBIDDEN_IDENTIFIER = ["tra", "ex"].join("");
const FORBIDDEN_PATTERN = new RegExp(FORBIDDEN_IDENTIFIER, "i");
const IMPORT_SPECIFIER_RE = /(?:^|[\s;(=])(?:import|export)\b[^;'"]*?from\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[\s;])import\s*["']([^"']+)["']/g;

test("bundle uses neutral DSH naming and bounded peers", async () => {
  const manifest = JSON.parse(await readFile(
    new URL("./package.json", import.meta.url),
    "utf8",
  ));
  const patch = await readFile(new URL("./cordis.patch.yml", import.meta.url), "utf8");

  assert.equal(manifest.name, "@openviking/dsh-memory-plugin");
  assert.equal(manifest.dependencies, undefined);
  // DSH checks dsh peers at load time with prereleases included in ranges.
  const dshRange = { includePrerelease: true };
  for (const [name, range] of Object.entries(manifest.peerDependencies)) {
    for (const version of [
      "0.1.7-rc.2", "0.2.0-rc.2", "0.2.1-alpha.1", "0.2.1-rc.3", "0.3.0",
    ]) {
      assert.ok(semver.satisfies(version, range, dshRange), `${name} must accept ${version}`);
    }
    for (const version of ["0.1.0-rc.6", "0.1.5", "0.1.7-rc.1", "1.0.0-rc.1", "1.0.0"]) {
      assert.ok(!semver.satisfies(version, range, dshRange), `${name} must reject ${version}`);
    }
  }
  assert.ok(manifest.peerDependencies["@deepseek-ai/dsh-mcp-client"]);
  assert.ok(manifest.peerDependencies["@deepseek-ai/dsh-llm"]);
  for (const [name, version] of Object.entries(manifest.peerDependencies)) {
    assert.equal(
      manifest.overrides[name],
      manifest.devDependencies[name],
      `${name} override must hold the transitive family at the tested minimum`,
    );
  }
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.doesNotMatch(patch, /group:/);
  assert.match(
    patch,
    /- id: openviking-memory-runtime\n\s+name: '@openviking\/dsh-memory-plugin'/,
  );
  assert.doesNotMatch(JSON.stringify(manifest), FORBIDDEN_PATTERN);
  assert.doesNotMatch(patch, FORBIDDEN_PATTERN);
});

test("the runtime and package lock report the published package version", async () => {
  const manifest = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(await readFile(new URL("./package-lock.json", import.meta.url), "utf8"));
  assert.equal(PLUGIN_VERSION, manifest.version);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[""].version, manifest.version);
  assert.deepEqual(lock.packages[""].peerDependencies, manifest.peerDependencies);
});

// DSH's Plugins page shows the file locale `meta.detail` names instead of the
// README. It rejects a root-level document, a path outside the package, and a
// named file that does not exist, and the npm package only has what `files` lists.
test("each locale's detail document exists and ships with the package", async () => {
  const manifest = JSON.parse(await readFile(new URL("./package.json", import.meta.url), "utf8"));
  for (const language of ["en", "zh"]) {
    const { meta } = JSON.parse(await readFile(new URL(`./locale/${language}.json`, import.meta.url), "utf8"));
    const segments = meta.detail.split("/");
    assert.ok(segments.length > 1, `${language}: ${meta.detail} must sit in a subdirectory`);
    assert.ok(segments.every(s => s && s !== "." && s !== ".."), `${language}: ${meta.detail}`);
    assert.match(meta.detail, /\.md$/);
    await readFile(join(PLUGIN_DIR, meta.detail), "utf8");
    assert.ok(manifest.files.includes(`${segments[0]}/`), `${segments[0]}/ must be in files`);
  }
});

test("plugin source tree contains no product-specific identifier", async () => {
  for (const file of await sourceFiles(PLUGIN_DIR)) {
    const path = relative(PLUGIN_DIR, file);
    assert.doesNotMatch(path, FORBIDDEN_PATTERN);
    assert.doesNotMatch(await readFile(file, "utf8"), FORBIDDEN_PATTERN, path);
  }
});

// The host compatibility job copies this directory to a scratch tree and runs
// its tests there; `dsh plugin add` likewise sees only the package directory.
// An import that reaches a sibling of this plugin resolves in the checkout but
// not in either copy, which is how skills.test.mjs failed on a new host release.
test("the plugin's modules only import files that travel with the plugin", async () => {
  const escapes = [];
  for (const file of await sourceFiles(PLUGIN_DIR)) {
    if (!/\.(?:mjs|cjs|js)$/.test(file)) continue;
    for (const match of (await readFile(file, "utf8")).matchAll(IMPORT_SPECIFIER_RE)) {
      const specifier = match[1] ?? match[2] ?? match[3];
      if (!specifier.startsWith(".")) continue;
      const target = resolve(dirname(file), specifier);
      if (target !== PLUGIN_DIR && !target.startsWith(`${PLUGIN_DIR}${sep}`)) {
        escapes.push(`${relative(PLUGIN_DIR, file)} imports ${specifier}`);
      }
    }
  }
  assert.deepEqual(escapes, [], "relative imports must stay inside the plugin directory");
});

async function sourceFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await sourceFiles(path));
    else files.push(path);
  }
  return files;
}
