import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./host-compat.mjs", import.meta.url));

// The scheduled check failed when npm resolved the release's floating host
// family range to a just-published cordis whose cosmokit dependency was not yet
// available. A fake registry reproduces that state: cordis@4.2.1 needs
// unavailable cosmokit@~1.10.1, while the release's cordis@4.2.0-alpha.4 and
// cosmokit@1.10.0-alpha.4 stay installable only when the check pins them.
function fakeNpm(dir) {
  const script = join(dir, "fake-npm.cjs");
  writeFileSync(script, `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const command = args[0];
const specs = {
  "@deepseek-ai/cordis": ["4.2.0-alpha.4", "4.2.0", "4.2.1"],
  "@deepseek-ai/cosmokit": ["1.10.0-alpha.4", "1.10.0", "1.10.1"],
  "@deepseek-ai/schemastery": ["3.20.0-alpha.4", "3.20.0", "3.20.1"],
  "@deepseek-ai/cordis-plugin-timer": ["1.3.0-alpha.4", "1.3.0"],
  "@deepseek-ai/cordis-plugin-loader": ["1.2.0-alpha.4", "1.2.0"],
  "@deepseek-ai/cordis-plugin-include": ["1.2.0-alpha.4", "1.2.0"],
};
const releaseDeps = {
  "@deepseek-ai/dsh": {
    "@deepseek-ai/dsh-llm": "0.3.0-alpha.1",
    "@deepseek-ai/dsh-tools": "0.3.0-alpha.1",
    "@deepseek-ai/cordis": "~4.2.0-alpha.4",
    "@deepseek-ai/schemastery": "~3.20.0-alpha.4",
    "@deepseek-ai/cordis-plugin-timer": "~1.3.0-alpha.4",
    "@deepseek-ai/cordis-plugin-loader": "~1.2.0-alpha.4",
    "@deepseek-ai/cordis-plugin-include": "~1.2.0-alpha.4",
    "commander": "^15.0.0",
  },
  "@deepseek-ai/cordis@4.2.0-alpha.4": {
    "@deepseek-ai/cosmokit": "~1.10.0-alpha.4",
  },
  "@deepseek-ai/cordis@4.2.1": {
    "@deepseek-ai/cosmokit": "~1.10.1",
  },
  "@deepseek-ai/schemastery@3.20.0-alpha.4": {
    "@deepseek-ai/cosmokit": "~1.10.0-alpha.4",
  },
  "@deepseek-ai/cordis-plugin-timer@1.3.0-alpha.4": {
    "@deepseek-ai/cosmokit": "~1.10.0-alpha.4",
  },
  "@deepseek-ai/cordis-plugin-loader@1.2.0-alpha.4": {
    "@deepseek-ai/cosmokit": "~1.10.0-alpha.4",
    "@deepseek-ai/schemastery": "~3.20.0-alpha.4",
  },
  "@deepseek-ai/cordis-plugin-include@1.2.0-alpha.4": {
    "@deepseek-ai/cosmokit": "~1.10.0-alpha.4",
  },
};
const peerDeps = {
  "@deepseek-ai/cordis@4.2.0-alpha.4": {
    "@deepseek-ai/cordis-plugin-loader": "~1.2.0-alpha.4",
    "@deepseek-ai/cordis-plugin-include": "~1.2.0-alpha.4",
  },
};
function packageName(spec) {
  const at = spec.lastIndexOf("@");
  return at > 0 ? spec.slice(0, at) : spec;
}
if (command === "view") {
  const spec = args[1];
  const field = args[2];
  const name = packageName(spec);
  if (field === "version") {
    console.log(JSON.stringify(specs[name] ?? []));
  } else if (field === "dependencies") {
    const key = releaseDeps[spec] ?? releaseDeps[name] ?? {};
    console.log(JSON.stringify(key));
  } else if (field === "peerDependencies") {
    console.log(JSON.stringify(peerDeps[spec] ?? {}));
  } else {
    console.log("{}");
  }
  process.exit(0);
}
if (command === "pack") {
  console.log(JSON.stringify([{ filename: "fake.tgz" }]));
  process.exit(0);
}
if (command === "install") {
  const manifestPath = path.join(process.cwd(), "package.json");
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
  const overrides = manifest.overrides ?? {};
  const pinned = overrides["@deepseek-ai/cordis"] === "4.2.0-alpha.4"
    && overrides["@deepseek-ai/cosmokit"] === "1.10.0-alpha.4"
    && overrides["@deepseek-ai/schemastery"] === "3.20.0-alpha.4";
  if (!pinned) {
    console.error("npm error code ETARGET");
    console.error("npm error notarget No matching version found for @deepseek-ai/cosmokit@~1.10.1.");
    console.error("npm error notarget In most cases you or one of your dependencies are requesting a package version that doesn't exist.");
    process.exit(1);
  }
  const semverDir = path.join(process.cwd(), "node_modules", "semver");
  fs.mkdirSync(semverDir, { recursive: true });
  fs.writeFileSync(path.join(semverDir, "package.json"), JSON.stringify({ name: "semver", version: "7.8.5", main: "index.js" }));
  fs.writeFileSync(path.join(semverDir, "index.js"), "module.exports = { satisfies: () => true };\\n");
  process.exit(0);
}
console.error("fake npm: unsupported command " + args.join(" "));
process.exit(1);
`);
  const bin = join(dir, "npm");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

test("host compatibility pins the release's transitive host family instead of floating to a newer cordis", () => {
  const root = mkdtempSync(join(tmpdir(), "host-compat-test-"));
  try {
    const scripts = join(root, ".github", "scripts");
    const plugin = join(root, "plugin");
    const bin = join(root, "bin");
    mkdirSync(scripts, { recursive: true });
    mkdirSync(plugin, { recursive: true });
    mkdirSync(bin, { recursive: true });
    cpSync(SCRIPT, join(scripts, "host-compat.mjs"));
    writeFileSync(join(root, ".github", "host-compat.json"), JSON.stringify({
      hosts: [{
        id: "dsh",
        name: "DeepSeek Harness",
        plugin: "plugin",
        probe: "@deepseek-ai/dsh",
        tags: ["latest"],
        packages: "^@deepseek-ai/dsh(-.+)?$",
        includePrerelease: true,
        tests: "*.test.mjs",
        skipTests: [],
        smoke: [{ run: ["npm", "install", "--no-audit", "--no-fund", "@deepseek-ai/dsh@{version}"] }],
      }],
    }));
    writeFileSync(join(plugin, "package.json"), JSON.stringify({
      name: "@openviking/host-compat-fixture",
      version: "1.0.0",
      type: "module",
      peerDependencies: { "@deepseek-ai/dsh-llm": ">=0.1.7-rc.2 <1.0.0-0" },
      devDependencies: { "@deepseek-ai/dsh-llm": "0.1.7-rc.2" },
      overrides: {
        "@deepseek-ai/dsh-llm": "0.1.7-rc.2",
        "@deepseek-ai/dsh-tools": "0.1.7-rc.2",
      },
    }, null, 2));
    writeFileSync(join(plugin, "fixture.test.mjs"), `
import assert from "node:assert/strict";
import test from "node:test";
test("fixture passes", () => assert.equal(1, 1));
`);
    fakeNpm(bin);

    const result = spawnSync(process.execPath, [
      join(scripts, "host-compat.mjs"), "--host", "dsh", "--version", "0.3.0-alpha.1",
    ], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` },
    });

    assert.doesNotMatch(result.stdout + result.stderr, /No matching version found for @deepseek-ai\/cosmokit@~1\.10\.1/);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /\| DeepSeek Harness \| `0\.3\.0-alpha\.1` \| --version \| passed \|/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
