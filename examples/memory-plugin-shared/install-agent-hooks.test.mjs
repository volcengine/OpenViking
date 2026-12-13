import assert from "node:assert/strict";
import { chmodSync, cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { buildInstallerZip } from "../../.github/scripts/build-installer-zip.mjs";
import { harness } from "./installer/catalog.mjs";
import { createContext } from "./installer/context.mjs";
import { resolveHarnessPaths } from "./installer/detect.mjs";
import { hostModule } from "./installer/hosts/index.mjs";
import { createPlatform } from "./installer/platform.mjs";

// `--source dev` installs out of the checkout the installer sits in, and the
// rest of the suite reads that tree while these installs run, so the installs
// here get a copy of their own. The `.git` marker is a file, the way a linked
// worktree keeps it: enough for the installer to recognise a checkout, not
// enough for it to re-run the marketplace tests, which read repo-root files
// this copy does not carry.
const checkout = mkdtempSync(join(tmpdir(), "openviking-checkout-"));
process.on("exit", () => rmSync(checkout, { recursive: true, force: true }));
cpSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."), join(checkout, "examples"), {
  recursive: true,
  filter: (source) => basename(source) !== "node_modules",
});
writeFileSync(join(checkout, ".git"), "gitdir: .\n");

const installer = join(checkout, "examples", "memory-plugin-shared", "install.sh");
// Copilot's home follows COPILOT_HOME, not HOME, so a value from the machine
// running the suite would send these installs into the real one.
delete process.env.COPILOT_HOME;
const installedNode = spawnSync("bash", ["-c", "command -v node"], { encoding: "utf8" }).stdout.trim();

/** Every `command` string a hooks configuration holds, at any depth. */
function hookCommands(value, out = []) {
  if (Array.isArray(value)) for (const item of value) hookCommands(item, out);
  else if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (key === "command" && typeof child === "string") out.push(child);
      else hookCommands(child, out);
    }
  }
  return out;
}

const HOST_SKILLS = ["openviking-memory", "openviking-skills", "ov-experience-memory", "openviking-rule-search", "ov-memory-doctor"];

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function runInstaller(home, args, extraEnv = {}, script = installer) {
  return spawnSync("bash", [script, ...args], {
    cwd: checkout,
    env: {
      ...process.env,
      HOME: home,
      OPENVIKING_HOME: join(home, ".openviking"),
      OPENVIKING_INSTALLER_REEXEC: "0",
      OPENVIKING_DOWNLOAD_BASE: "https://downloads.example.invalid",
      OPENVIKING_SKIP_VERSION_CHECK: "1",
      ...extraEnv,
    },
    encoding: "utf8",
  });
}

// What the installed doctor, given no client name, makes of its own install.
function doctorInstall(home, script, extraEnv = {}) {
  const run = spawnSync(process.execPath, [script, "--offline", "--json"], {
    cwd: home,
    // Only node on PATH, so the `<client> --version` probe starts no real host.
    env: { ...process.env, HOME: home, PATH: dirname(process.execPath), ...extraEnv },
    encoding: "utf8",
  });
  const report = JSON.parse(run.stdout);
  const findings = report.sections.find((section) => section.title === "Plugin install").findings;
  return {
    client: report.resolved.client,
    problems: findings.filter((finding) => ["fail", "warn"].includes(finding.level)).map((finding) => finding.title),
    notes: findings.filter((finding) => finding.level === "info").map((finding) => finding.title),
  };
}

function runInstall(home, harnesses = "cursor,trae,trae-cn,zcode") {
  const result = runInstaller(home, [
    "--harness", harnesses,
    "--source", "dev",
    "--lang", "en",
    "--url", "http://127.0.0.1:9",
    "--api-key", "",
    "--yes",
  ]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function runUninstall(home, harnesses = "cursor,trae,trae-cn,zcode") {
  const result = runInstaller(home, [
    "--harness", harnesses,
    "--uninstall",
    "--yes",
  ]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

test("Cursor preserves unmanaged and user-modified skills on install and uninstall", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-cursor-ownership-"));
  const skill = join(home, ".cursor", "skills", "openviking-rule-search");
  try {
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "My hand-installed rule workflow.\n");
    writeFileSync(join(skill, "custom.txt"), "Keep this file.\n");
    runInstall(home, "cursor");
    assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "My hand-installed rule workflow.\n");
    runUninstall(home, "cursor");
    assert.equal(readFileSync(join(skill, "custom.txt"), "utf8"), "Keep this file.\n");

    rmSync(skill, { recursive: true });
    runInstall(home, "cursor");
    const original = readFileSync(join(skill, "SKILL.md"), "utf8");
    runInstall(home, "cursor");
    assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), original);
    writeFileSync(join(skill, "SKILL.md"), "My edited managed skill.\n");
    runInstall(home, "cursor");
    assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "My edited managed skill.\n");
    runUninstall(home, "cursor");
    assert.equal(readFileSync(join(skill, "SKILL.md"), "utf8"), "My edited managed skill.\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Cursor replaces skills an installer copied before ownership tracking", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-cursor-legacy-skill-"));
  const skill = join(home, ".cursor", "skills", "openviking-memory");
  try {
    mkdirSync(join(home, ".openviking", "agent-integrations", "cursor"), { recursive: true });
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, "SKILL.md"), "Old installer copy.\n");
    runInstall(home, "cursor");
    assert.notEqual(readFileSync(join(skill, "SKILL.md"), "utf8"), "Old installer copy.\n");
    const replaced = join(home, ".openviking", "cursor-skill-ownership", "replaced");
    const [kept] = readdirSync(replaced).filter((name) => name.startsWith("openviking-memory-"));
    assert.equal(readFileSync(join(replaced, kept, "SKILL.md"), "utf8"), "Old installer copy.\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Cursor preserves a same-named symlink and its target", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-cursor-link-"));
  try {
    const target = join(home, "custom-skill");
    mkdirSync(target);
    writeFileSync(join(target, "SKILL.md"), "External skill.\n");
    mkdirSync(join(home, ".cursor", "skills"), { recursive: true });
    symlinkSync(target, join(home, ".cursor", "skills", "openviking-rule-search"));
    runInstall(home, "cursor");
    runUninstall(home, "cursor");
    assert.equal(readFileSync(join(home, ".cursor", "skills", "openviking-rule-search", "SKILL.md"), "utf8"), "External skill.\n");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const KIMI_INSTALL_ARGS = [
  "--harness", "kimicode", "--source", "dev", "--lang", "en",
  "--url", "http://127.0.0.1:9", "--api-key", "", "--yes",
];

test("Kimi installs a self-contained native bundle without legacy config edits", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-kimi-hooks-"));
  try {
    writeJson(join(home, ".kimi-code", "plugins", "installed.json"), {
      version: 1,
      plugins: [{ id: "third-party", root: "/third-party", enabled: false }],
    });

    const binDir = join(home, "bin");
    writeKimiStub(binDir, "2.10.0");
    const result = runKimiInstaller(home, KIMI_INSTALL_ARGS, binDir);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const root = join(home, ".kimi-code", "plugins", "managed", "openviking-memory");
    const manifest = JSON.parse(readFileSync(join(root, "kimi.plugin.json"), "utf8"));
    assert.deepEqual(manifest.hooks.map((hook) => hook.event), [
      "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "Stop", "PreCompact", "SessionEnd", "Interrupt",
    ]);
    const history = "mcp__plugin-openviking-memory_openviking__session_history";
    const [pre, post] = manifest.hooks.slice(2, 4).map((hook) => new RegExp(hook.matcher));
    for (const name of ["Read", "Glob", "Grep", history]) assert.match(name, pre);
    assert.match(history, post);
    assert.doesNotMatch("Read", post);
    for (const matcher of [pre, post]) assert.doesNotMatch(`${history}_other`, matcher);
    assert.match(manifest.mcpServers.openviking.args[0], /agent-integrations\/kimicode\/servers\/mcp-proxy\.mjs$/);
    // Kimi Code discovers no skills directory by default; the manifest names it.
    assert.equal(manifest.skills, "./skills/");
    for (const skill of HOST_SKILLS) assert.ok(existsSync(join(root, "skills", skill, "SKILL.md")), skill);
    assert.ok(existsSync(join(root, "agent-integrations", "kimicode", "scripts", "hook.mjs")));
    assert.ok(existsSync(join(root, "agent-integrations", "kimicode", "lib", "agent-hook-runtime.mjs")));
    assert.equal(existsSync(join(root, "agent-integrations", "memory-plugin-shared")), false);
    assert.deepEqual(readdirSync(join(root, "agent-integrations", "kimicode", "hosts")).sort(), ["index.mjs", "kimicode"]);
    assert.equal(existsSync(join(home, ".kimi-code", "config.toml")), false);
    assert.equal(existsSync(join(home, ".kimi-code", "mcp.json")), false);

    const registry = JSON.parse(readFileSync(join(home, ".kimi-code", "plugins", "installed.json"), "utf8"));
    assert.deepEqual(registry.plugins.map((plugin) => plugin.id).sort(), ["openviking-memory", "third-party"]);
    assert.ok(existsSync(join(home, ".openviking", "agent-integrations", "kimicode", "lib", "install", "kimicode-plugin.mjs")));
    const kimiDoctor = join(root, "agent-integrations", "kimicode", "scripts", "ov-memory-doctor.mjs");
    const doctorEnv = { USERPROFILE: home, KIMI_CODE_HOME: join(home, ".kimi-code"), OPENVIKING_HOME: join(home, ".openviking") };
    const kimiReport = doctorInstall(home, kimiDoctor, doctorEnv);
    assert.equal(kimiReport.client, "kimicode");
    assert.deepEqual(kimiReport.problems, []);
    writeJson(join(home, ".kimi-code", "plugins", "installed.json"), {
      ...registry,
      plugins: registry.plugins.map((plugin) => (plugin.id === "openviking-memory" ? { ...plugin, enabled: false } : plugin)),
    });
    assert.deepEqual(doctorInstall(home, kimiDoctor, doctorEnv).problems, ["Kimi Code has not loaded this plugin"]);
    // An upgrade keeps that choice and says so.
    const upgraded = runKimiInstaller(home, KIMI_INSTALL_ARGS, binDir);
    assert.equal(upgraded.status, 0, `${upgraded.stdout}\n${upgraded.stderr}`);
    assert.match(`${upgraded.stdout}${upgraded.stderr}`, /kimicode: the plugin is switched off in Kimi Code and stays off/);
    const kept = JSON.parse(readFileSync(join(home, ".kimi-code", "plugins", "installed.json"), "utf8"));
    assert.equal(kept.plugins.find((plugin) => plugin.id === "openviking-memory").enabled, false);
    writeJson(join(home, ".kimi-code", "plugins", "installed.json"), registry);

    const removed = runKimiInstaller(home, ["--harness", "kimicode", "--uninstall", "--yes"], binDir);
    assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    assert.equal(existsSync(root), false);
    const after = JSON.parse(readFileSync(join(home, ".kimi-code", "plugins", "installed.json"), "utf8"));
    assert.deepEqual(after.plugins.map((plugin) => plugin.id), ["third-party"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Qoder CLI installs a self-contained plugin through a local marketplace and uninstalls it", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-qoder-hooks-"));
  try {
    const binDir = join(home, "bin");
    const cliLog = join(home, "qodercli.log");
    const qoderHome = join(home, "qoder-config");
    mkdirSync(binDir, { recursive: true });
    const cliPath = join(binDir, "qodercli");
    writeFileSync(cliPath, `#!/bin/sh
printf '%s\n' "$*" >> "$QODER_TEST_LOG"
case "$*" in
  "plugins list") printf 'openviking-memory@openviking  enabled\n' ;;
esac
exit 0
`);
    chmodSync(cliPath, 0o755);
    const staleCache = join(qoderHome, "plugins", "cache", "openviking", "openviking-memory", "0.0.1");
    mkdirSync(staleCache, { recursive: true });
    const env = {
      PATH: `${binDir}:${dirname(installedNode)}:/usr/bin:/bin`,
      QODER_TEST_LOG: cliLog,
      QODER_CONFIG_DIR: qoderHome,
    };

    const installed = runInstaller(home, [
      "--harness", "qoder",
      "--source", "dev",
      "--lang", "en",
      "--url", "http://127.0.0.1:9",
      "--api-key", "",
      "--yes",
    ], env);
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    assert.match(installed.stdout, /Selected harnesses: qoder/u);
    assert.match(installed.stdout, /qoder: plugin assembled/u);

    const marketplace = join(home, ".openviking", "agent-integrations", "qoder", "marketplace");
    const root = join(marketplace, "openviking-memory");
    const manifest = JSON.parse(readFileSync(join(marketplace, ".qoder-plugin", "marketplace.json"), "utf8"));
    const plugin = JSON.parse(readFileSync(join(root, ".qoder-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "openviking");
    assert.deepEqual(manifest.plugins.map((entry) => [entry.name, entry.source, entry.version]),
      [["openviking-memory", "./openviking-memory", plugin.version]]);
    const hooks = JSON.parse(readFileSync(join(root, "hooks", "hooks.json"), "utf8"));
    assert.ok(hookCommands(hooks).every((command) => command.includes("${QODER_PLUGIN_ROOT}/agent-integrations/qoder/")));
    const mcp = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8"));
    assert.equal(mcp.mcpServers.openviking.env.OPENVIKING_HOOK_SOURCE, "qoder");
    assert.ok(existsSync(join(root, "skills", "openviking-memory", "SKILL.md")));
    assert.ok(existsSync(join(root, "agent-integrations", "qoder", "lib", "agent-hook-runtime.mjs")));
    const hostsDir = join(root, "agent-integrations", "qoder", "hosts");
    assert.deepEqual(readdirSync(hostsDir).sort(), ["index.mjs", "qoder"]);
    assert.deepEqual(readdirSync(join(hostsDir, "qoder")).sort(), ["decode.mjs", "host.mjs"]);
    assert.equal(existsSync(staleCache), false, "a re-install drops the cached copy");
    assert.equal(existsSync(join(qoderHome, "settings.json")), false, "the installer never writes Qoder's settings");

    const commands = readFileSync(cliLog, "utf8").split("\n");
    const removeAt = commands.indexOf("plugins marketplace remove openviking");
    const addAt = commands.indexOf(`plugins marketplace add ${marketplace}`);
    const installAt = commands.indexOf("plugins install openviking-memory@openviking -s user");
    assert.ok(removeAt !== -1 && removeAt < addAt && addAt < installAt, commands.join("\n"));

    const qoderDoctor = join(root, "agent-integrations", "qoder", "scripts", "ov-memory-doctor.mjs");
    const doctorEnv = { QODER_CONFIG_DIR: qoderHome };
    assert.deepEqual(doctorInstall(home, qoderDoctor, doctorEnv).problems, ["Qoder CLI has not loaded this plugin"]);
    const cached = join(qoderHome, "plugins", "cache", "openviking", "openviking-memory", plugin.version);
    mkdirSync(cached, { recursive: true });
    const qoderReport = doctorInstall(home, qoderDoctor, doctorEnv);
    assert.equal(qoderReport.client, "qoder");
    assert.deepEqual(qoderReport.problems, []);
    // Qoder marks the cached copy on uninstall instead of deleting it.
    writeFileSync(join(cached, ".orphaned_at"), "1");
    assert.deepEqual(doctorInstall(home, qoderDoctor, doctorEnv).problems, ["Qoder CLI has not loaded this plugin"]);
    rmSync(join(cached, ".orphaned_at"));
    writeJson(join(qoderHome, "settings.json"), { enabledPlugins: { "openviking-memory@openviking": false } });
    assert.deepEqual(doctorInstall(home, qoderDoctor, doctorEnv).problems, ["Qoder CLI has not loaded this plugin"]);
    rmSync(join(qoderHome, "settings.json"));
    writeFileSync(cliLog, "");
    const removed = runInstaller(home, ["--harness", "qoder", "--uninstall", "--yes"], env);
    assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    const uninstallCommands = readFileSync(cliLog, "utf8").split("\n");
    const uninstallAt = uninstallCommands.indexOf("plugins uninstall openviking-memory@openviking");
    const marketplaceRemoveAt = uninstallCommands.indexOf("plugins marketplace remove openviking");
    assert.ok(uninstallAt !== -1 && uninstallAt < marketplaceRemoveAt, uninstallCommands.join("\n"));
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "qoder")), false);
    assert.equal(existsSync(join(qoderHome, "plugins", "cache", "openviking")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Qoder CLI CN installs through qoderclicn and its own config root", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-qoder-cn-hooks-"));
  try {
    const binDir = join(home, "bin");
    const cliLog = join(home, "qoderclicn.log");
    const qoderHome = join(home, "qoder-cn-config");
    mkdirSync(binDir, { recursive: true });
    const cliPath = join(binDir, "qoderclicn");
    writeFileSync(cliPath, `#!/bin/sh
printf '%s\n' "$*" >> "$QODER_TEST_LOG"
case "$*" in
  "plugins list") printf 'openviking-memory@openviking  enabled\n' ;;
esac
exit 0
`);
    chmodSync(cliPath, 0o755);
    const staleCache = join(qoderHome, "plugins", "cache", "openviking", "openviking-memory", "0.0.1");
    mkdirSync(staleCache, { recursive: true });
    const env = {
      PATH: `${binDir}:${dirname(installedNode)}:/usr/bin:/bin`,
      QODER_TEST_LOG: cliLog,
      QODERCN_CONFIG_DIR: qoderHome,
    };

    const installed = runInstaller(home, [
      "--harness", "qoder",
      "--source", "dev",
      "--lang", "en",
      "--url", "http://127.0.0.1:9",
      "--api-key", "",
      "--yes",
    ], env);
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    const marketplace = join(home, ".openviking", "agent-integrations", "qoder", "marketplace");
    const commands = readFileSync(cliLog, "utf8").split("\n");
    assert.ok(commands.includes(`plugins marketplace add ${marketplace}`), commands.join("\n"));
    assert.ok(commands.includes("plugins install openviking-memory@openviking -s user"), commands.join("\n"));
    assert.equal(existsSync(staleCache), false, "a re-install drops the CN cached copy");
    assert.match(installed.stdout, /start a new qoderclicn session/u);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Qoder CLI and its CN build both get the plugin when both are on PATH", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-qoder-both-hooks-"));
  try {
    const binDir = join(home, "bin");
    mkdirSync(binDir, { recursive: true });
    const builds = [
      { bin: "qodercli", config: join(home, "qoder-config"), log: join(home, "qodercli.log") },
      { bin: "qoderclicn", config: join(home, "qoder-cn-config"), log: join(home, "qoderclicn.log") },
    ];
    for (const build of builds) {
      const cliPath = join(binDir, build.bin);
      writeFileSync(cliPath, `#!/bin/sh
printf '%s\n' "$*" >> "${build.log}"
case "$*" in
  "plugins list") printf 'openviking-memory@openviking  enabled\n' ;;
esac
exit 0
`);
      chmodSync(cliPath, 0o755);
      mkdirSync(join(build.config, "plugins", "cache", "openviking", "openviking-memory", "0.0.1"), { recursive: true });
    }
    const env = {
      PATH: `${binDir}:${dirname(installedNode)}:/usr/bin:/bin`,
      QODER_CONFIG_DIR: builds[0].config,
      QODERCN_CONFIG_DIR: builds[1].config,
    };

    const installed = runInstaller(home, [
      "--harness", "qoder",
      "--source", "dev",
      "--lang", "en",
      "--url", "http://127.0.0.1:9",
      "--api-key", "",
      "--yes",
    ], env);
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    const marketplace = join(home, ".openviking", "agent-integrations", "qoder", "marketplace");
    for (const build of builds) {
      const commands = readFileSync(build.log, "utf8").split("\n");
      assert.ok(commands.includes(`plugins marketplace add ${marketplace}`), `${build.bin}\n${commands.join("\n")}`);
      assert.ok(commands.includes("plugins install openviking-memory@openviking -s user"), `${build.bin}\n${commands.join("\n")}`);
      assert.equal(existsSync(join(build.config, "plugins", "cache", "openviking", "openviking-memory", "0.0.1")), false, build.bin);
      writeFileSync(build.log, "");
    }

    const removed = runInstaller(home, ["--harness", "qoder", "--uninstall", "--yes"], env);
    assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    for (const build of builds) {
      const commands = readFileSync(build.log, "utf8").split("\n");
      assert.ok(commands.includes("plugins uninstall openviking-memory@openviking"), `${build.bin}\n${commands.join("\n")}`);
      assert.ok(commands.includes("plugins marketplace remove openviking"), `${build.bin}\n${commands.join("\n")}`);
    }
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "qoder")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("TraeCode CLI 2.0 installs the Codex plugin alias and removes the deprecated integration", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-trae-cli-hooks-"));
  try {
    const binDir = join(home, "bin");
    const cliLog = join(home, "trae-cli.log");
    mkdirSync(binDir, { recursive: true });
    const cliPath = join(binDir, "trae-cli");
    writeFileSync(cliPath, `#!/bin/sh
printf '%s\n' "$*" >> "$TRAE_CLI_TEST_LOG"
case "$*" in
  "plugin marketplace list --json") printf '{"marketplaces":[]}\n' ;;
  "plugin marketplace list") printf 'Marketplaces:\n' ;;
  "plugin list") printf 'openviking-memory\n' ;;
  "plugin add "*) exit 2 ;;
esac
exit 0
`);
    chmodSync(cliPath, 0o755);

    const hooksPath = join(home, ".trae", "cli", "hooks.json");
    const configPath = join(home, ".trae", "traecli.toml");
    writeJson(hooksPath, {
      version: 1,
      hooks: {
        Stop: [
          { hooks: [{ type: "command", command: "third-party stop" }] },
          {
            hooks: [{
              type: "command",
              command: "OPENVIKING_INTEGRATION_ID=openviking-memory node /tmp/agent-integrations/trae-cli/scripts/auto-capture.mjs",
            }],
          },
        ],
      },
    });
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(configPath, [
      'model = "test-model"',
      "",
      "[mcp_servers.third_party]",
      'url = "https://example.com/mcp"',
      "",
      '[mcp_servers."openviking-memory"]',
      'command = "node"',
      'args = ["/tmp/agent-integrations/trae-cli/servers/mcp-proxy.mjs"]',
      "",
    ].join("\n"));
    const integrationRoot = join(home, ".openviking", "agent-integrations", "trae-cli");
    mkdirSync(integrationRoot, { recursive: true });
    writeFileSync(join(integrationRoot, "integration.json"), "{}\n");
    const sharedRoot = join(home, ".openviking", "agent-integrations", "memory-plugin-shared");
    mkdirSync(sharedRoot, { recursive: true });

    const installed = runInstaller(home, [
      "--harness", "trae-cli",
      "--source", "dev",
      "--lang", "en",
      "--url", "http://127.0.0.1:9",
      "--api-key", "",
      "--yes",
    ], {
      PATH: `${binDir}:${dirname(installedNode)}:/usr/bin:/bin`,
      TRAE_CLI_TEST_LOG: cliLog,
    });
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    assert.match(installed.stdout, /Selected harnesses: trae-cli/u);
    assert.doesNotMatch(installed.stdout, /Selected harnesses: codex/u);
    assert.match(installed.stdout, /TraeCode CLI 2.0/);
    assert.doesNotMatch(installed.stdout, /trae-cli harness is deprecated/);
    assert.match(installed.stdout, /Removes the deprecated TRAE CLI Hooks integration: ~\/\.trae\/cli\/hooks\.json, ~\/\.trae\/traecli\.toml, ~\/\.openviking\/agent-integrations\/trae-cli\n/);
    assert.match(installed.stdout, /Uninstall: trae-cli plugin uninstall openviking-memory@openviking && trae-cli plugin marketplace remove openviking\n/);

    const hooks = JSON.parse(readFileSync(hooksPath, "utf8"));
    assert.ok(hooks.hooks.Stop.some((entry) => JSON.stringify(entry).includes("third-party stop")));
    assert.doesNotMatch(JSON.stringify(hooks), /openviking/i);

    const config = readFileSync(configPath, "utf8");
    assert.match(config, /model = "test-model"/);
    assert.match(config, /\[mcp_servers\.third_party\]/);
    assert.doesNotMatch(config, /openviking-memory/);
    assert.equal(existsSync(integrationRoot), false);
    assert.equal(existsSync(sharedRoot), false);

    const commands = readFileSync(cliLog, "utf8");
    assert.match(commands, /plugin marketplace add .*\/examples/mu);
    assert.match(commands, /plugin install openviking-memory@openviking/mu);
    assert.match(commands, /plugin enable openviking-memory@openviking/mu);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const [failure, commands, warning] of [
  ["install", '"plugin add "*|"plugin install "*) exit 1 ;;', /plugin add\/install returned non-zero/u],
  ["enable", '"plugin add "*) exit 2 ;;\n  "plugin enable "*) exit 1 ;;', /could not be enabled/u],
]) {
  test(`failed TraeCode CLI ${failure} preserves the old integration`, () => {
    const home = mkdtempSync(join(tmpdir(), "openviking-trae-cli-failed-migration-"));
    try {
      const binDir = join(home, "bin");
      mkdirSync(binDir, { recursive: true });
      const cliPath = join(binDir, "trae-cli");
      writeFileSync(cliPath, `#!/bin/sh
  case "$*" in
    "plugin marketplace list --json") printf '{"marketplaces":[]}\n' ;;
    "plugin marketplace list") printf 'Marketplaces:\n' ;;
    ${commands}
  esac
  exit 0
  `);
      chmodSync(cliPath, 0o755);

      const hooksPath = join(home, ".trae", "cli", "hooks.json");
      const configPath = join(home, ".trae", "traecli.toml");
      writeJson(hooksPath, { hooks: { Stop: [{ hooks: [{
        type: "command",
        command: "OPENVIKING_INTEGRATION_ID=openviking-memory node /tmp/agent-integrations/trae-cli/scripts/auto-capture.mjs",
      }] }] } });
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, '[mcp_servers."openviking-memory"]\ncommand = "node"\n');
      const integrationRoot = join(home, ".openviking", "agent-integrations", "trae-cli");
      mkdirSync(integrationRoot, { recursive: true });

      const installed = runInstaller(home, [
        "--harness", "trae-cli",
        "--source", "dev",
        "--lang", "en",
        "--url", "http://127.0.0.1:9",
        "--api-key", "",
        "--yes",
      ], { PATH: `${binDir}:${dirname(installedNode)}:/usr/bin:/bin` });

      assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
      assert.match(installed.stdout, warning);
      assert.match(readFileSync(hooksPath, "utf8"), /openviking-memory/u);
      assert.match(readFileSync(configPath, "utf8"), /openviking-memory/u);
      assert.equal(existsSync(integrationRoot), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("combined hook-host install preserves unrelated hooks and is idempotent", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-agent-hooks-"));
  try {
    const cursorHooks = join(home, ".cursor", "hooks.json");
    const cursorMcpPath = join(home, ".cursor", "mcp.json");
    const traeHooks = join(home, ".trae", "hooks.json");
    const traeCnHooks = join(home, ".trae-cn", "hooks.json");
    const zcodeConfig = join(home, ".zcode", "cli", "config.json");
    const thirdPartyShellHook = { command: "third-party shell audit" };
    writeJson(cursorHooks, { version: 1, hooks: {
      stop: [{ command: "third-party stop" }],
      postToolUse: [{ command: "node /tmp/openviking/cursor-hook.mjs postToolUse # openviking-memory" }],
      beforeShellExecution: [
        thirdPartyShellHook,
        {
          command: "OPENVIKING_INTEGRATION_ID='openviking-memory' OPENVIKING_INTEGRATION_VERSION='0.3.0' OPENVIKING_HOOK_SOURCE='cursor' 'node' '/tmp/openviking/agent-integrations/cursor/scripts/uri-guard.mjs' cursor # openviking-memory",
          timeout: 5,
        },
      ],
    } });
    writeJson(traeHooks, { version: 1, hooks: { Stop: [
      { hooks: [{ type: "command", command: "third-party trae" }] },
      { hooks: [{ type: "command", command: "OPENVIKING_HOOK_SOURCE=trae node /tmp/openviking/claude-code-memory-plugin/scripts/trae-auto-capture.mjs" }] },
    ] } });
    writeJson(traeCnHooks, { version: 1, hooks: { Stop: [{ hooks: [{ type: "command", command: "third-party trae-cn" }] }] } });
    writeJson(cursorMcpPath, { mcpServers: {
      "ov-mcp-server": { url: "https://example.com/mcp" },
      "third-party": { url: "https://third-party.example/mcp" },
    } });
    const traeCnMcp = process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Trae CN", "User", "mcp.json")
      : join(home, ".trae-cn", "mcp.json");
    writeJson(traeCnMcp, { mcpServers: {
      "ov-mcp-server": { url: "https://api.vikingdb.cn-beijing.volces.com/openviking/mcp" },
      "third-party": { url: "http://127.0.0.1:3000/mcp" },
    } });

    runInstall(home);
    const firstInstallTimes = Object.fromEntries(["cursor", "trae", "trae-cn"].map((client) => {
      const manifest = JSON.parse(readFileSync(join(home, ".openviking", "agent-integrations", client, "integration.json"), "utf8"));
      return [client, { installedAt: manifest.installedAt, updatedAt: manifest.updatedAt }];
    }));
    runInstall(home);

    const cursor = JSON.parse(readFileSync(cursorHooks, "utf8"));
    assert.equal(cursor.hooks.stop.filter((entry) => entry.command.includes("scripts/hook.mjs")).length, 1);
    assert.ok(cursor.hooks.stop.some((entry) => entry.command === "third-party stop"));
    assert.ok(cursor.hooks.stop.some((entry) => entry.command.includes(installedNode)));
    assert.ok(cursor.hooks.stop.some((entry) => entry.command.includes("OPENVIKING_INTEGRATION_ID='openviking-memory'")));
    assert.ok(cursor.hooks.stop.some((entry) => entry.command.includes("OPENVIKING_HOOK_SOURCE='cursor'")));
    assert.equal(cursor.hooks.beforeReadFile.filter((entry) => entry.command.includes("uri-guard.mjs")).length, 1);
    assert.equal(cursor.hooks.afterMCPExecution.filter((entry) => entry.command.includes("scripts/hook.mjs")).length, 1);
    assert.deepEqual(cursor.hooks.beforeShellExecution, [thirdPartyShellHook]);
    assert.deepEqual(cursor.hooks.postToolUse.map((entry) => /scripts\/hook\.mjs.* postToolUse cursor/u.test(entry.command)), [true]);

    for (const [file, label] of [[traeHooks, "trae"], [traeCnHooks, "trae-cn"]]) {
      const config = JSON.parse(readFileSync(file, "utf8"));
      assert.equal(config.hooks.Stop.filter((entry) => JSON.stringify(entry).includes("scripts/hook.mjs")).length, 1, label);
      assert.ok(config.hooks.Stop.some((entry) => JSON.stringify(entry).includes(`third-party ${label}`)), label);
      assert.equal(config.hooks.Stop.some((entry) => JSON.stringify(entry).includes("trae-auto-capture.mjs")), false, label);
      assert.ok(config.hooks.Stop.some((entry) => JSON.stringify(entry).includes(`OPENVIKING_HOOK_SOURCE='${label}'`)), label);
      assert.equal(
        config.hooks.PreToolUse.filter((entry) => JSON.stringify(entry).includes("uri-guard.mjs")).length,
        1,
        label,
      );
    }
    const zcodeEvents = JSON.parse(readFileSync(zcodeConfig, "utf8")).hooks.events;
    assert.equal(
      zcodeEvents.PreToolUse.filter((entry) => JSON.stringify(entry).includes("uri-guard.mjs")).length,
      1,
    );

    const cursorServers = JSON.parse(readFileSync(cursorMcpPath, "utf8")).mcpServers;
    const cursorMcp = cursorServers.openviking;
    assert.equal(cursorMcp.command, installedNode);
    assert.equal(cursorMcp.env.OPENVIKING_INTEGRATION_ID, "openviking-memory");
    assert.equal(cursorMcp.env.OPENVIKING_HOOK_SOURCE, "cursor");
    assert.ok(cursorServers["ov-mcp-server"], "unknown legacy aliases must be preserved");
    assert.ok(cursorServers["third-party"]);
    assert.match(readFileSync(join(home, ".cursor", "rules", "openviking-memory.mdc"), "utf8"), /OpenViking/);
    assert.match(readFileSync(join(home, ".cursor", "skills", "openviking-memory", "SKILL.md"), "utf8"), /OpenViking Context/);
    assert.match(readFileSync(join(home, ".cursor", "skills", "ov-experience-memory", "SKILL.md"), "utf8"), /OpenViking Experience Memory/);
    assert.match(readFileSync(join(home, ".cursor", "skills", "openviking-rule-search", "SKILL.md"), "utf8"), /OpenViking Rule Search/);
    const shared = join(home, ".openviking", "agent-integrations", "cursor", "lib");
    assert.ok(existsSync(join(shared, "agent-hook-runtime.mjs")));
    assert.ok(existsSync(join(shared, "batch-send.mjs")));
    assert.ok(existsSync(join(shared, "mcp-proxy-core.mjs")));
    assert.ok(existsSync(join(shared, "uri-guard.mjs")));
    for (const client of ["cursor", "trae", "trae-cn"]) {
      const root = join(home, ".openviking", "agent-integrations", client);
      assert.ok(existsSync(join(root, "plugin.json")), `${client}: host-neutral plugin manifest is missing`);
      assert.equal(existsSync(join(root, ".claude-plugin")), false, `${client}: stale Claude manifest directory`);
      const manifest = JSON.parse(readFileSync(join(home, ".openviking", "agent-integrations", client, "integration.json"), "utf8"));
      assert.equal(manifest.id, "openviking-memory");
      assert.equal(manifest.client, client);
      assert.equal(manifest.installMode, "managed-native");
      assert.equal(manifest.source, "dev");
      assert.deepEqual(
        { installedAt: manifest.installedAt, updatedAt: manifest.updatedAt },
        firstInstallTimes[client],
        `${client} manifest must be idempotent`,
      );
    }
    const doctor = spawnSync(
      process.execPath,
      [join(home, ".openviking", "agent-integrations", "cursor", "scripts", "ov-memory-doctor.mjs"), "cursor", "--offline", "--no-color"],
      { env: { ...process.env, HOME: home }, encoding: "utf8" },
    );
    const version = JSON.parse(readFileSync(join(checkout, "examples", "agent-hook-plugin", "plugin.json"), "utf8")).version;
    assert.ok(doctor.stdout.includes(`version ${version}, client cursor`));
    // A hooks.json entry that names a script the install did not put on disk
    // fails only when the host first runs it, so the rendered commands are
    // checked against the tree they were rendered for.
    for (const [file, label] of [[cursorHooks, "cursor"], [traeHooks, "trae"], [traeCnHooks, "trae-cn"]]) {
      const commands = hookCommands(JSON.parse(readFileSync(file, "utf8")))
        .filter((command) => command.includes("# openviking-memory"));
      assert.ok(commands.length > 0, `${label}: no OpenViking hook commands were installed`);
      for (const command of commands) {
        const script = /'([^']*\.mjs)'/u.exec(command)?.[1];
        assert.ok(script, `${label}: ${command} names no script`);
        assert.ok(existsSync(script), `${label}: ${script} is missing after install`);
      }
    }
    for (const [client, event] of [["cursor", "sessionStart"], ["trae", "session-start"], ["trae-cn", "session-start"]]) {
      const hook = join(home, ".openviking", "agent-integrations", client, "scripts", "hook.mjs");
      const smoke = spawnSync(process.execPath, [hook, event, client], {
        env: { ...process.env, HOME: home, OPENVIKING_MEMORY_ENABLED: "0" },
        input: "{}",
        encoding: "utf8",
      });
      assert.equal(smoke.status, 0, `${client}: ${smoke.stderr}`);
      assert.equal(smoke.stderr, "", client);
    }
    for (const client of ["cursor", "trae", "trae-cn"]) {
      const guard = join(
        home,
        ".openviking",
        "agent-integrations",
        client,
        "scripts",
        "uri-guard.mjs",
      );
      const input = client === "cursor"
        ? { file_path: "viking://resources/project/file.md" }
        : { tool_name: "Read", tool_input: { file_path: "viking://resources/project/file.md" } };
      const guarded = spawnSync(process.execPath, [guard, client], {
        env: { ...process.env, HOME: home },
        input: JSON.stringify(input),
        encoding: "utf8",
      });
      assert.equal(guarded.status, 0, `${client}: ${guarded.stderr}`);
      assert.match(guarded.stdout, /deny/, `${client}: ${guarded.stderr}`);
    }
    const traeMcp = process.platform === "darwin"
      ? join(home, "Library", "Application Support", "Trae", "User", "mcp.json")
      : join(home, ".trae", "mcp.json");
    assert.ok(JSON.parse(readFileSync(traeMcp, "utf8")).mcpServers.openviking);
    assert.equal(JSON.parse(readFileSync(traeMcp, "utf8")).mcpServers.openviking.env.OPENVIKING_HOOK_SOURCE, "trae");
    const traeCnServers = JSON.parse(readFileSync(traeCnMcp, "utf8")).mcpServers;
    assert.ok(traeCnServers.openviking);
    assert.equal(traeCnServers.openviking.env.OPENVIKING_HOOK_SOURCE, "trae-cn");
    assert.ok(traeCnServers["third-party"]);
    assert.equal(Boolean(traeCnServers["ov-mcp-server"]), false);

    runUninstall(home);
    assert.ok(JSON.parse(readFileSync(cursorHooks, "utf8")).hooks.stop.some((entry) => entry.command === "third-party stop"));
    assert.equal(JSON.parse(readFileSync(cursorHooks, "utf8")).hooks.stop.some((entry) => entry.command.includes("scripts/hook.mjs")), false);
    const cursorServersAfterUninstall = JSON.parse(readFileSync(cursorMcpPath, "utf8")).mcpServers;
    assert.ok(cursorServersAfterUninstall["ov-mcp-server"]);
    assert.ok(cursorServersAfterUninstall["third-party"]);
    assert.equal(Boolean(cursorServersAfterUninstall.openviking), false);
    assert.equal(existsSync(join(home, ".cursor", "rules", "openviking-memory.mdc")), false);
    assert.equal(existsSync(join(home, ".cursor", "skills", "openviking-memory")), false);
    assert.equal(existsSync(join(home, ".cursor", "skills", "openviking-rule-search")), false);
    assert.equal(Boolean(JSON.parse(readFileSync(traeMcp, "utf8")).mcpServers.openviking), false);
    assert.equal(Boolean(JSON.parse(readFileSync(traeCnMcp, "utf8")).mcpServers.openviking), false);
    assert.ok(JSON.parse(readFileSync(traeCnMcp, "utf8")).mcpServers["third-party"]);
    // Every event the installer wrote has to come back empty, the URI guard's
    // included: a surviving entry runs a script the uninstall just deleted.
    const cursorEventsAfter = JSON.parse(readFileSync(cursorHooks, "utf8")).hooks;
    assert.deepEqual(cursorEventsAfter.beforeReadFile || [], [], "beforeReadFile");
    assert.deepEqual(cursorEventsAfter.beforeShellExecution, [thirdPartyShellHook]);
    for (const [file, label] of [[traeHooks, "trae"], [traeCnHooks, "trae-cn"]]) {
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")).hooks.PreToolUse || [], [], label);
    }
    assert.deepEqual(
      JSON.parse(readFileSync(zcodeConfig, "utf8")).hooks?.events?.PreToolUse || [],
      [],
      "zcode",
    );
    // A backup taken while removing entries would keep a copy of them, so the
    // uninstall writes none and reclaims the one the install left.
    for (const file of [cursorHooks, cursorMcpPath, traeHooks, traeMcp, traeCnHooks, traeCnMcp]) {
      assert.equal(existsSync(`${file}.bak`), false, `${file}.bak`);
    }
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "memory-plugin-shared")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Installing the thin harnesses together lets one client's verification pass
// against a directory another client happened to create, so each is installed
// into a HOME of its own.
for (const client of ["cursor", "trae", "trae-cn", "zcode", "copilot"]) {
  test(`${client} installs and verifies on its own`, () => {
    const home = mkdtempSync(join(tmpdir(), `openviking-solo-${client}-`));
    try {
      const result = runInstaller(home, [
        "--harness", client,
        "--source", "dev",
        "--lang", "en",
        "--url", "http://127.0.0.1:9",
        "--api-key", "",
        "--yes",
      ]);
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.doesNotMatch(result.stdout, new RegExp(`^!!\\s+${client}:`, "mu"), result.stdout);
      assert.ok(existsSync(join(home, ".openviking", "agent-integrations", client, "scripts", "hook.mjs")));
      const skills = join(home, `.${client}`, "skills");
      for (const skill of HOST_SKILLS) assert.ok(existsSync(join(skills, skill, "SKILL.md")), skill);
      const report = doctorInstall(home, join(home, ".openviking", "agent-integrations", client, "scripts", "ov-memory-doctor.mjs"));
      assert.equal(report.client, client);
      assert.deepEqual(report.problems, []);

      // A skill the user edited is theirs: uninstall removes only the untouched copies.
      writeFileSync(join(skills, "openviking-skills", "SKILL.md"), "Edited by the user.\n");
      runUninstall(home, client);
      assert.equal(readFileSync(join(skills, "openviking-skills", "SKILL.md"), "utf8"), "Edited by the user.\n");
      assert.equal(existsSync(join(skills, "openviking-memory")), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}

test("copilot honours COPILOT_HOME, keeps foreign entries, warns about another OpenViking hook file, uninstalls only its own", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-copilot-"));
  const copilotHome = join(home, "copilot-home");
  const hooksPath = join(copilotHome, "hooks", "openviking-copilot.json");
  const mcpPath = join(copilotHome, "mcp-config.json");
  const otherHooks = join(copilotHome, "hooks", "other.json");
  const foreignServer = { type: "stdio", command: "foreign-mcp", args: [], tools: ["*"] };
  const otherHookFile = { version: 1, hooks: { sessionStart: [{ type: "command", command: "node ~/openviking/old-hook.mjs" }] } };
  try {
    writeJson(mcpPath, { mcpServers: { foreign: foreignServer } });
    writeJson(otherHooks, otherHookFile);
    const args = ["--harness", "copilot", "--source", "dev", "--lang", "en", "--url", "http://127.0.0.1:9", "--api-key", "", "--yes"];
    const installed = runInstaller(home, args, { COPILOT_HOME: copilotHome });
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    assert.match(installed.stdout, /Another OpenViking hook file is loaded by Copilot: .*other\.json\. Remove it, or both run\./u);

    const { hooks } = JSON.parse(readFileSync(hooksPath, "utf8"));
    assert.deepEqual(Object.keys(hooks), ["sessionStart", "userPromptSubmitted", "preToolUse", "agentStop", "preCompact", "sessionEnd"]);
    for (const [event, [entry]] of Object.entries(hooks)) {
      assert.equal(entry.timeoutSec, event === "preToolUse" ? 5 : 30, event);
      assert.match(entry.command, /OPENVIKING_HOOK_SOURCE='copilot'/u, event);
      assert.ok(entry.command.includes(`'${installedNode}'`), event);
    }
    assert.equal(hooks.preToolUse[0].matcher, "view|create|edit|grep|glob|bash|powershell");
    const servers = JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers;
    assert.deepEqual(servers.foreign, foreignServer);
    assert.equal(servers.openviking.type, "stdio");
    assert.deepEqual(servers.openviking.tools, ["*"]);
    for (const skill of HOST_SKILLS) assert.ok(existsSync(join(copilotHome, "skills", skill, "SKILL.md")), skill);
    assert.equal(existsSync(join(home, ".copilot")), false);

    const removed = runInstaller(home, ["--harness", "copilot", "--uninstall", "--yes"], { COPILOT_HOME: copilotHome });
    assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    assert.equal(existsSync(hooksPath), false);
    assert.deepEqual(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers, { foreign: foreignServer });
    assert.deepEqual(JSON.parse(readFileSync(otherHooks, "utf8")), otherHookFile);
    assert.equal(existsSync(join(copilotHome, "skills", "openviking-memory")), false);
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "copilot")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("validation fails a hook host whose files are missing or whose hook does not run", async () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-validate-hooks-"));
  try {
    runInstall(home, "cursor,trae,trae-cn,zcode,copilot");
    // The installer core's validation of one host, run on its own.
    const validate = async (client) => {
      let stdout = "";
      const stream = { write: (text) => { stdout += text; } };
      const platform = createPlatform({ env: { ...process.env, HOME: home, OPENVIKING_HOME: join(home, ".openviking") } });
      const ctx = createContext({ platform, lang: "en", io: { stdout: stream, stderr: stream, color: false }, state: {} });
      // Validation runs after the confirmation.
      ctx.confirm();
      const spec = harness(client);
      const sel = { id: client, publicId: client, spec, bin: null, label: spec.label, paths: resolveHarnessPaths(platform, spec) };
      const { level } = await hostModule(spec).validate(ctx, sel);
      return { level, stdout };
    };

    for (const client of ["cursor", "trae", "trae-cn", "zcode", "copilot"]) {
      const result = await validate(client);
      assert.equal(result.level, "ok", `${client}: ${result.stdout}`);
      assert.match(result.stdout, new RegExp(`${client}: hooks, MCP and skills are configured`));
    }

    rmSync(join(home, ".trae-cn", "skills", "openviking-rule-search"), { recursive: true });
    assert.equal((await validate("trae-cn")).level, "fail");

    rmSync(join(home, ".cursor", "skills", "openviking-skills"), { recursive: true });
    const incomplete = await validate("cursor");
    assert.equal(incomplete.level, "fail");
    assert.match(incomplete.stdout, /cursor: OpenViking hook or MCP config is incomplete/);

    writeFileSync(join(home, ".openviking", "agent-integrations", "zcode", "scripts", "hook.mjs"), "process.exit(3);\n");
    const broken = await validate("zcode");
    assert.equal(broken.level, "fail");
    assert.match(broken.stdout, /zcode: installed Hook runtime failed its smoke test/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The documented uninstall pipes install.sh from a URL, so the running script
// has no core beside it and downloads installer.zip, and the first uninstall
// drops the assembled copy under $OV_HOME. Nothing left there is not a reason
// to abort — and never a reason to fetch sources.
const coreBase = mkdtempSync(join(tmpdir(), "openviking-core-base-"));
process.on("exit", () => rmSync(coreBase, { recursive: true, force: true }));
await buildInstallerZip(join(coreBase, "memory-plugin-shared", "installer.zip"), "dev");

test("uninstall with no installer runtime on disk removes what it can and fetches nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-uninstall-sourceless-"));
  try {
    runInstall(home, "cursor");
    const detached = join(home, "install.sh");
    cpSync(installer, detached);
    rmSync(join(home, ".openviking", "agent-integrations", "memory-plugin-shared"), {
      recursive: true,
      force: true,
    });
    const result = runInstaller(home, ["--harness", "cursor", "--uninstall", "--lang", "en", "--yes"], {
      OPENVIKING_DOWNLOAD_BASE: `file://${coreBase}`,
    }, detached);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.equal(existsSync(join(home, ".openviking", "memory-plugin-marketplace")), false);
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "cursor")), false);
    assert.equal(existsSync(join(home, ".cursor", "rules", "openviking-memory.mdc")), false);
    // The core carries the runtime that edits the host's own files.
    assert.deepEqual(hookCommands(JSON.parse(readFileSync(join(home, ".cursor", "hooks.json"), "utf8"))).filter((command) => command.includes("openviking-memory")), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A symlinked OPENVIKING_HOME puts a symlink in every helper path the installer
// resolves under it; a detached script (no lib/ sibling) reads its helpers
// from there, as the documented piped uninstall does.
test("cursor installs and uninstalls through a symlinked OPENVIKING_HOME", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-symlinked-home-"));
  try {
    const realOvHome = join(home, "real-openviking");
    mkdirSync(realOvHome);
    const ovHome = join(home, ".openviking");
    symlinkSync(realOvHome, ovHome, "dir");
    const hooksPath = join(home, ".cursor", "hooks.json");
    const mcpPath = join(home, ".cursor", "mcp.json");
    const detached = join(home, "install.sh");
    cpSync(installer, detached);

    const installed = runInstaller(home, [
      "--harness", "cursor",
      "--source", "dev",
      "--lang", "en",
      "--url", "http://127.0.0.1:9",
      "--api-key", "",
      "--yes",
    ], { OPENVIKING_HOME: ovHome });
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    assert.ok(hookCommands(JSON.parse(readFileSync(hooksPath, "utf8"))).some((command) => command.includes("openviking-memory")));
    assert.ok(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers.openviking);

    const removed = runInstaller(home, ["--harness", "cursor", "--uninstall", "--lang", "en", "--yes"], {
      OPENVIKING_HOME: ovHome,
      OPENVIKING_DOWNLOAD_BASE: `file://${coreBase}`,
    }, detached);
    assert.equal(removed.status, 0, `${removed.stdout}\n${removed.stderr}`);
    assert.deepEqual(
      hookCommands(JSON.parse(readFileSync(hooksPath, "utf8"))).filter((command) => command.includes("openviking-memory")),
      [],
    );
    assert.equal(Boolean(JSON.parse(readFileSync(mcpPath, "utf8")).mcpServers?.openviking), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("malformed existing agent JSON fails without overwriting user configuration", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-agent-invalid-json-"));
  try {
    const hooks = join(home, ".cursor", "hooks.json");
    mkdirSync(dirname(hooks), { recursive: true });
    const original = '{"hooks":{"stop":[{"command":"third-party"}]},}';
    writeFileSync(hooks, original);
    const result = runInstaller(home, [
      "--harness", "cursor",
      "--source", "dev",
      "--lang", "en",
      "--url", "http://127.0.0.1:9",
      "--api-key", "",
      "--yes",
    ]);
    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(readFileSync(hooks, "utf8"), original);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Antigravity loads a plugin from a directory of its own under ~/.gemini/config,
// and runs each hook command through a shell, so the rendered command has to
// work as a shell line exactly as written.
test("Antigravity installs its plugin directory, replaces a hand-made copy and uninstalls cleanly", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-antigravity-install-"));
  const pluginDir = join(home, ".gemini", "config", "plugins", "openviking-memory");
  const runtime = join(home, ".openviking", "agent-integrations", "antigravity");
  try {
    // The manual steps the docs gave before the installer knew this host.
    writeJson(join(pluginDir, "hooks.json"), {
      "openviking-memory": { Stop: [{ type: "command", command: "node /checkout/examples/agent-hook-plugin/scripts/hook.mjs stop antigravity" }] },
    });
    runInstall(home, "cursor,antigravity");

    const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8"));
    assert.deepEqual(Object.keys(hooks), ["openviking-memory"]);
    assert.deepEqual(Object.keys(hooks["openviking-memory"]), ["SessionStart", "PreInvocation", "PreToolUse", "Stop"]);
    assert.equal(JSON.parse(readFileSync(join(pluginDir, "plugin.json"), "utf8")).name, "openviking-memory");
    const commands = hookCommands(hooks);
    assert.equal(commands.length, 4);
    for (const command of commands) {
      assert.match(command, /OPENVIKING_INTEGRATION_ID='openviking-memory'/);
      assert.ok(command.includes(join(runtime, "scripts")), command);
      assert.doesNotMatch(command, /__OPENVIKING_/);
    }
    // The guard is grouped under a matcher, and its rendered command denies a
    // file tool aimed at a viking:// URI.
    const guard = hooks["openviking-memory"].PreToolUse[0];
    assert.equal(guard.matcher, "*");
    const denied = spawnSync("sh", ["-c", guard.hooks[0].command], {
      env: { ...process.env, HOME: home },
      input: JSON.stringify({ toolCall: { name: "read_file", args: { Path: "viking://user/default/memories/profile.md" } } }),
      encoding: "utf8",
    });
    assert.equal(JSON.parse(denied.stdout).decision, "deny", denied.stderr);

    const mcp = JSON.parse(readFileSync(join(pluginDir, "mcp_config.json"), "utf8")).mcpServers.openviking;
    assert.equal(mcp.args[0], join(runtime, "servers", "mcp-proxy.mjs"));
    assert.ok(existsSync(mcp.command), mcp.command);
    assert.equal(mcp.env.OPENVIKING_HOOK_SOURCE, "antigravity");
    for (const skill of HOST_SKILLS) assert.ok(existsSync(join(pluginDir, "skills", skill, "SKILL.md")), skill);
    assert.deepEqual(JSON.parse(readFileSync(join(runtime, "integration.json"), "utf8")).capabilities, ["hooks", "mcp", "skills"]);
    const sessionStart = spawnSync("sh", ["-c", hooks["openviking-memory"].SessionStart[0].command], {
      env: { ...process.env, HOME: home, OPENVIKING_MEMORY_ENABLED: "0" },
      input: "{}",
      encoding: "utf8",
    });
    assert.equal(sessionStart.status, 0, sessionStart.stderr);
    assert.equal(JSON.parse(readFileSync(join(runtime, "integration.json"), "utf8")).client, "antigravity");
    const report = doctorInstall(home, join(runtime, "scripts", "ov-memory-doctor.mjs"));
    assert.equal(report.client, "antigravity");
    assert.deepEqual(report.problems, []);
    // One host's installation carries no other host's configuration.
    assert.equal(existsSync(join(runtime, "hosts", "cursor")), false);

    // Antigravity still runs from its own runtime after Cursor is removed.
    runUninstall(home, "cursor");
    assert.ok(existsSync(join(runtime, "lib", "agent-hook-runtime.mjs")));

    runUninstall(home, "antigravity");
    assert.equal(existsSync(pluginDir), false);
    assert.equal(existsSync(runtime), false);
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "memory-plugin-shared")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The renderer shell-quotes the runtime path, so an apostrophe in it no longer
// appears verbatim in hooks.json; validation has to run the command instead.
test("Antigravity installs and validates under a home path containing an apostrophe", () => {
  const base = mkdtempSync(join(tmpdir(), "openviking-antigravity-quote-"));
  const home = join(base, "Agent's Space");
  const pluginDir = join(home, ".gemini", "config", "plugins", "openviking-memory");
  try {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    runInstall(home, "antigravity");

    const hooks = JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8"));
    for (const [event, input] of [["SessionStart", "{}"], ["Stop", "{}"]]) {
      const run = spawnSync("sh", ["-c", hooks["openviking-memory"][event][0].command], {
        env: { ...process.env, HOME: home, OPENVIKING_MEMORY_ENABLED: "0" },
        input,
        encoding: "utf8",
      });
      assert.equal(run.status, 0, `${event}: ${run.stderr}`);
    }

    runUninstall(home, "antigravity");
    assert.equal(existsSync(pluginDir), false);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("Antigravity adds no second MCP server beside one the user configured", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-antigravity-mcp-"));
  const pluginDir = join(home, ".gemini", "config", "plugins", "openviking-memory");
  const userMcp = join(home, ".gemini", "config", "mcp_config.json");
  // The manual steps the docs used to give named no key for the server.
  const own = '{\n  // my server\n  "mcpServers": { "OpenViking": { "url": "https://ov.example/mcp" } }\n}\n';
  try {
    mkdirSync(dirname(userMcp), { recursive: true });
    writeFileSync(userMcp, own);
    const install = runInstaller(home, [
      "--harness", "antigravity", "--source", "dev", "--lang", "en",
      "--url", "http://127.0.0.1:9", "--api-key", "", "--yes",
    ]);
    assert.equal(install.status, 0, `${install.stdout}\n${install.stderr}`);
    assert.match(install.stdout, /Kept the openviking MCP server you already configured/);
    assert.equal(existsSync(join(pluginDir, "mcp_config.json")), false);
    assert.ok(existsSync(join(pluginDir, "skills", "openviking-memory", "SKILL.md")));
    assert.equal(readFileSync(userMcp, "utf8"), own);
    const report = doctorInstall(home, join(home, ".openviking", "agent-integrations", "antigravity", "scripts", "ov-memory-doctor.mjs"));
    assert.deepEqual(report.problems, []);
    assert.ok(report.notes.some((note) => note.startsWith("the installer wrote no MCP server")), report.notes.join("\n"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Antigravity leaves a plugin directory it did not write alone", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-antigravity-foreign-"));
  const pluginDir = join(home, ".gemini", "config", "plugins", "openviking-memory");
  const foreign = { "my-hooks": { Stop: [{ type: "command", command: "echo mine" }] } };
  try {
    writeJson(join(pluginDir, "hooks.json"), foreign);
    const install = runInstaller(home, [
      "--harness", "antigravity", "--source", "dev", "--lang", "en",
      "--url", "http://127.0.0.1:9", "--api-key", "", "--yes",
    ]);
    assert.match(`${install.stdout}\n${install.stderr}`, /is not an OpenViking plugin/);
    assert.deepEqual(JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")), foreign);

    runUninstall(home, "antigravity");
    assert.deepEqual(JSON.parse(readFileSync(join(pluginDir, "hooks.json"), "utf8")), foreign);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Kimi Code runs its native plugin only from CLI 2.9.0 on. A stand-in `kimi`
// reports the version; win32 needs a .cmd, elsewhere an executable sh script.
function writeKimiStub(binDir, output) {
  mkdirSync(binDir, { recursive: true });
  if (process.platform === "win32") {
    const file = join(binDir, "kimi.cmd");
    writeFileSync(file, `@echo off\r\necho ${output}\r\nexit /b 0\r\n`);
    return file;
  }
  const file = join(binDir, "kimi");
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit 0\n`);
  chmodSync(file, 0o755);
  return file;
}

function kimiEnv(binDir) {
  // The stub goes first; the machine's own PATH keeps bash, node and curl reachable.
  const separator = process.platform === "win32" ? ";" : ":";
  return { PATH: [binDir, process.env.PATH].filter(Boolean).join(separator) };
}

// install.sh is POSIX-only; on Windows the same core runs directly, as install.ps1
// does, with USERPROFILE naming the temporary home.
function runKimiInstaller(home, args, binDir) {
  const env = {
    ...process.env,
    HOME: home,
    OPENVIKING_HOME: join(home, ".openviking"),
    OPENVIKING_INSTALLER_REEXEC: "0",
    OPENVIKING_DOWNLOAD_BASE: "https://downloads.example.invalid",
    OPENVIKING_SKIP_VERSION_CHECK: "1",
    ...kimiEnv(binDir),
  };
  delete env.KIMI_CODE_HOME;
  if (process.platform !== "win32") return runInstaller(home, args, { PATH: env.PATH, KIMI_CODE_HOME: "" });
  env.USERPROFILE = home;
  const core = join(checkout, "examples", "memory-plugin-shared", "installer", "install.mjs");
  return spawnSync(process.execPath, [core, ...args], { cwd: checkout, env, encoding: "utf8" });
}

test("Kimi Code version parsing names only a readable x.y.z as old", async () => {
  const { kimiVersionIn, kimiVersionState } = await import("./installer/hosts/kimicode.mjs");
  assert.equal(kimiVersionState("2.8.1"), "old");
  assert.equal(kimiVersionState("0.43.1"), "old");
  assert.equal(kimiVersionState("2.9.0"), "ok");
  assert.equal(kimiVersionState("Kimi Code CLI 2.10.0 (build 7)"), "ok");
  assert.equal(kimiVersionState("kimi code"), "unknown");
  assert.equal(kimiVersionState(""), "unknown");
  assert.equal(kimiVersionIn("Kimi Code CLI 2.10.0 (build 7)"), "2.10.0");
  assert.equal(kimiVersionIn("no version here"), "");
});

test("Kimi Code older than 2.9.0 is told to upgrade and no Kimi file is written", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-kimi-old-"));
  try {
    const binDir = join(home, "bin");
    writeKimiStub(binDir, "2.8.1");
    const registry = join(home, ".kimi-code", "plugins", "installed.json");
    writeJson(registry, { version: 1, plugins: [{ id: "third-party", root: "/third-party", enabled: false }] });
    const before = readFileSync(registry, "utf8");
    const config = join(home, ".openviking", "ovcli.conf");
    writeJson(config, { url: "http://127.0.0.1:8" });
    const original = readFileSync(config, "utf8");

    const result = runKimiInstaller(home, KIMI_INSTALL_ARGS, binDir);
    assert.equal(readFileSync(config, "utf8"), original);
    assert.deepEqual(readdirSync(join(home, ".openviking")), ["ovcli.conf"]);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(output, /Skipping Kimi Code: its CLI is 2\.8\.1/u);
    assert.match(output, /Kimi Code 2\.9\.0 or newer/u);
    assert.doesNotMatch(output, /The install will change|Credentials saved/u);
    assert.equal(existsSync(join(home, ".kimi-code", "plugins", "managed")), false);
    assert.equal(readFileSync(registry, "utf8"), before);
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "kimicode")), false);
    assert.equal(existsSync(join(home, ".kimi-code", "config.toml")), false);
    assert.equal(existsSync(join(home, ".kimi-code", "mcp.json")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Kimi Code below the floor does not block another selected host", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-kimi-mixed-"));
  try {
    const binDir = join(home, "bin");
    writeKimiStub(binDir, "2.8.1");
    const args = KIMI_INSTALL_ARGS.map((arg) => arg === "kimicode" ? "kimicode,cursor" : arg);
    const result = runKimiInstaller(home, args, binDir);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(output, /Kimi Code: Kimi Code CLI 2\.8\.1 is older than 2\.9\.0/u);
    assert.match(output, /Skipping Kimi Code/u);
    assert.ok(existsSync(join(home, ".cursor", "hooks.json")));
    assert.ok(existsSync(join(home, ".openviking", "ovcli.conf")));
    assert.equal(existsSync(join(home, ".kimi-code", "plugins")), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Kimi Code at the 2.9.0 floor installs the native plugin", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-kimi-floor-"));
  try {
    const binDir = join(home, "bin");
    writeKimiStub(binDir, "2.9.0");
    const result = runKimiInstaller(home, KIMI_INSTALL_ARGS, binDir);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.doesNotMatch(output, /Skipping Kimi Code/u);
    assert.ok(existsSync(join(home, ".kimi-code", "plugins", "managed", "openviking-memory", "kimi.plugin.json")));
    assert.ok(existsSync(join(home, ".openviking", "agent-integrations", "kimicode", "lib", "install", "kimicode-plugin.mjs")));
    const registry = JSON.parse(readFileSync(join(home, ".kimi-code", "plugins", "installed.json"), "utf8"));
    assert.deepEqual(registry.plugins.map((plugin) => plugin.id), ["openviking-memory"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Kimi Code version undetected keeps the install and says so", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-kimi-unknown-"));
  try {
    const binDir = join(home, "bin");
    writeKimiStub(binDir, "kimi code");
    const result = runKimiInstaller(home, KIMI_INSTALL_ARGS, binDir);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.match(output, /Kimi Code CLI version not detected/u);
    assert.match(output, /without the 2\.9\.0 minimum check/u);
    assert.ok(existsSync(join(home, ".kimi-code", "plugins", "managed", "openviking-memory", "kimi.plugin.json")));
    const registry = JSON.parse(readFileSync(join(home, ".kimi-code", "plugins", "installed.json"), "utf8"));
    assert.deepEqual(registry.plugins.map((plugin) => plugin.id), ["openviking-memory"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("Kimi Code uninstall ignores the CLI version", () => {
  const home = mkdtempSync(join(tmpdir(), "openviking-kimi-uninstall-old-"));
  try {
    const binDir = join(home, "bin");
    writeKimiStub(binDir, "2.10.0");
    const installed = runKimiInstaller(home, KIMI_INSTALL_ARGS, binDir);
    assert.equal(installed.status, 0, `${installed.stdout}\n${installed.stderr}`);
    const root = join(home, ".kimi-code", "plugins", "managed", "openviking-memory");
    assert.ok(existsSync(root));

    // The same machine now runs an older CLI: removal still works.
    writeKimiStub(binDir, "2.8.1");
    const removed = runKimiInstaller(home, ["--harness", "kimicode", "--uninstall", "--yes"], binDir);
    const output = `${removed.stdout}\n${removed.stderr}`;
    assert.equal(removed.status, 0, output);
    assert.doesNotMatch(output, /Skipping Kimi Code/u);
    assert.equal(existsSync(root), false);
    assert.equal(existsSync(join(home, ".openviking", "agent-integrations", "kimicode")), false);
    const registry = JSON.parse(readFileSync(join(home, ".kimi-code", "plugins", "installed.json"), "utf8"));
    assert.deepEqual(registry.plugins, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
