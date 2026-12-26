/**
 * Every agent at once, through the real engine on the real disk: install,
 * install again, uninstall, the way a Windows user runs it.
 *
 * The other win32 tests of the hosts decide over an in-memory probe or a fake
 * spawn; only this one writes every host's files into a profile whose name has
 * a space, an apostrophe and CJK, with the agent CLIs as .cmd fakes
 * (testing/fake-cli.mjs) and the release bundle staged by
 * testing/staged-bundle.mjs (CI stages it before Git Bash is hidden).
 *
 * It asserts: exit 0 with a clean validation and nothing under "Not done";
 * BOM-free JSON that parses; every registration file the renderer makes for
 * the home where HOME_FILES places it, TRAE's MCP file under %APPDATA%
 * included; a re-install over the first one; and an uninstall
 * that leaves nothing of ours in any host.
 *
 * win32 only. OPENVIKING_E2E_ANY_OS=1 runs the same run on the current OS
 * (with its own file locations), which is how the test itself is debugged
 * without a Windows machine.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rm } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { installFakes, readCliLog } from "../testing/fake-cli.mjs";
import { stagedBundle } from "../testing/staged-bundle.mjs";
import { withMockOpenViking, writeJson } from "../testing/support.mjs";
import { renderHost } from "../lib/install/registrations.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENGINE = path.join(HERE, "install.mjs");
const EXAMPLES = path.resolve(HERE, "..", "..");
const PLUGIN = path.join(EXAMPLES, "agent-hook-plugin");
const IS_WINDOWS = process.platform === "win32";
const SKIP = IS_WINDOWS || process.env.OPENVIKING_E2E_ANY_OS === "1"
  ? false : "win32 only: the engine end to end on a real Windows disk";
// The opt-in POSIX run checks against the linux render.
const TARGET = IS_WINDOWS ? "win32" : "linux";
const PROFILE_NAME = "Jane O'Doe 张三";

// Every agent install.ps1 installs, and the OpenViking CLI.
const HARNESSES = ["claude", "codex", "cursor", "trae", "trae-cn", "zcode", "copilot", "mcode", "kimicode", "codebuddy",
  "qoder", "antigravity", "opencode", "pi", "dsh", "cli"];
const FAKES = {
  claude: true, codex: true, kimi: true, codebuddy: true, qodercli: true, qoderclicn: true, agy: true,
  opencode: true, pi: true, npm: true,
  // dsh composes an added plugin into the profile it dumps; validation reads that dump.
  dsh: { responses: [{ prefix: ["--profile", "web", "--dump-config"], stdout: "plugins:\n  - openviking-memory-runtime\n" }] },
};
// The agents' own config directories, as a machine with every agent has them.
const HOST_DIRS = [".claude", ".codex", ".cursor", ".trae", ".trae-cn", ".zcode", ".copilot", ".minimax", ".kimi-code",
  ".codebuddy", ".qoder", ".gemini", path.join(".config", "opencode"), path.join(".pi", "agent"), ".dsh"];
const APPDATA_DIRS = IS_WINDOWS ? [path.join("AppData", "Roaming", "Trae", "User"), path.join("AppData", "Roaming", "Trae CN", "User")] : [];
// What a re-install or an uninstall must find of ours: a hook or MCP script path, or our plugin's name.
const OURS = /scripts[\\/]+(hook|uri-guard)\.mjs|mcp-proxy\.mjs|openviking-memory/iu;

/** The env a user's PowerShell hands the engine, without anything of the developer's or the runner's agents. */
function runEnv(root, home, bin, extra) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(OPENVIKING_|NODE_USE_ENV_PROXY$|HTTPS?_PROXY$|NO_PROXY$|NODE_OPTIONS$|CLAUDE_CONFIG_DIR$|CODEX_HOME$|HOME$|PATH$|USERPROFILE$|APPDATA$|LOCALAPPDATA$)/iu.test(key)) continue;
    env[key] = value;
  }
  const nodeDir = path.dirname(process.execPath);
  if (IS_WINDOWS) {
    const sys = process.env.SystemRoot || "C:\\Windows";
    env.PATH = [bin, nodeDir, path.join(sys, "System32"), sys, path.join(sys, "System32", "WindowsPowerShell", "v1.0")].join(";");
    env.USERPROFILE = home;
    env.APPDATA = path.join(home, "AppData", "Roaming");
    env.LOCALAPPDATA = path.join(home, "AppData", "Local");
  } else {
    env.PATH = [bin, nodeDir, "/usr/bin", "/bin"].join(":");
    env.HOME = home;
  }
  const modules = path.join(EXAMPLES, "pi-coding-agent-extension", "node_modules");
  if (existsSync(modules)) env.OPENVIKING_FAKE_NPM_MODULES = modules;
  return {
    ...env,
    OPENVIKING_SKIP_VERSION_CHECK: "1",
    OPENVIKING_INSTALLER_REEXEC: "0",
    OPENVIKING_FAKE_CLI_LOG: path.join(root, "cli-log.jsonl"),
    OPENVIKING_FAKE_CLI_STATE: path.join(root, "cli-state"),
    ...extra,
  };
}

function runEngine(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [ENGINE, "--dist", "tos", ...args], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 480_000);
    child.on("error", (error) => { clearTimeout(timer); resolve({ code: null, stdout, stderr: `${stderr}\n${error}` }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
  });
}

function filesUnder(dir, keep) {
  const out = [];
  const visit = (current) => {
    let entries = [];
    try { entries = readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "memory-plugin-marketplace") continue;
        visit(full);
      } else if (keep(entry.name)) {
        out.push(full);
      }
    }
  };
  visit(dir);
  return out;
}

/** The output from the Validation heading on, which must hold no warning or error. */
function validationSection(stdout) {
  const at = stdout.search(/\[\d+\/\d+\] (Validation|安装校验)/u);
  return at === -1 ? "" : stdout.slice(at);
}

function assertCleanRun(result, label) {
  const all = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.code, 0, `${label}\n${all}`);
  assert.doesNotMatch(all, /Not done:|未完成：/u, `${label}\n${all}`);
  const validation = validationSection(result.stdout);
  assert.ok(validation, `${label}: no Validation step\n${all}`);
  assert.doesNotMatch(validation.split(/\n(?:Done|完成)/u)[0], /^(!!|xx) /mu, `${label}: validation reported issues\n${all}`);
}

/** Where each home file of renderHost() lands, as a `~` path; plugin files belong to the agent CLI. */
function homeFileLocations(host) {
  const market = `~/.openviking/agent-integrations/${host}/marketplace`;
  const trae = IS_WINDOWS ? `~/AppData/Roaming/${host === "trae-cn" ? "Trae CN" : "Trae"}/User/mcp.json` : `~/.${host}/mcp.json`;
  const plugin = "~/.gemini/config/plugins/openviking-memory";
  return {
    cursor: { hooks: "~/.cursor/hooks.json", mcp: "~/.cursor/mcp.json" },
    trae: { hooks: "~/.trae/hooks.json", mcp: trae },
    "trae-cn": { hooks: "~/.trae-cn/hooks.json", mcp: trae },
    copilot: { hooks: "~/.copilot/hooks/openviking-copilot.json", mcp: "~/.copilot/mcp-config.json" },
    zcode: { hooks: "~/.zcode/hooks.json", mcp: "~/.zcode/mcp.json", config: "~/.zcode/cli/config.json" },
    mcode: { hooks: "~/.minimax/hooks.json", mcp: "~/.minimax/mcp.json" },
    claude: { settings: "~/.claude/settings.json", statuslineLauncher: "~/.openviking/agent-integrations/claude-code/statusline-launch.mjs" },
    codex: {},
    kimicode: { manifest: "~/.kimi-code/plugins/managed/openviking-memory/kimi.plugin.json" },
    qoder: { marketplace: `${market}/.qoder-plugin/marketplace.json` },
    codebuddy: { marketplace: `${market}/.codebuddy-plugin/marketplace.json` },
    antigravity: { hooks: `${plugin}/hooks.json`, mcp: `${plugin}/mcp_config.json`,
      "launcher:scripts/hook.mjs": `${plugin}/scripts/hook.mjs`, "launcher:scripts/uri-guard.mjs": `${plugin}/scripts/uri-guard.mjs` },
    opencode: { config: "~/.config/opencode/opencode.json" },
  }[host];
}
const HOSTS = ["claude", "codex", "cursor", "trae", "trae-cn", "zcode", "copilot", "mcode", "qoder", "codebuddy", "kimicode", "antigravity", "opencode"];

/** Every home file the renderer makes for this OS, per host, as absolute paths. */
function homeFiles(home) {
  const out = {};
  for (const host of HOSTS) {
    const { files } = renderHost({ host, os: TARGET, home: "H", ovHome: "H/.openviking", nodeBin: "node", version: "v", templateRoot: PLUGIN });
    const where = homeFileLocations(host);
    out[host] = Object.keys(files).filter((name) => where[name])
      .map((name) => path.join(home, ...where[name].slice(2).split("/")));
  }
  return out;
}

test("every agent: install, re-install and uninstall through the engine in a CJK profile", { skip: SKIP, timeout: 1_500_000 }, async (t) => {
  const bundle = await stagedBundle();
  const root = mkdtempSync(path.join(tmpdir(), "ov-e2e-"));
  // The promise form retries EBUSY on a directory a finished child still held a moment ago.
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  const home = path.join(root, PROFILE_NAME);
  const bin = path.join(root, "bin");
  for (const dir of [...HOST_DIRS, ...APPDATA_DIRS, path.join("AppData", "Local")]) mkdirSync(path.join(home, dir), { recursive: true });
  installFakes(bin, FAKES);

  await withMockOpenViking((req, res) => writeJson(res, { status: "ok", result: {} }), async (server) => {
    const env = runEnv(root, home, bin, { OPENVIKING_DOWNLOAD_BASE: bundle.base });
    const args = ["--yes", "--harness", HARNESSES.join(","), "--url", server, "--api-key", "", "--statusline"];

    const first = await runEngine([...args, "--lang", "en"], env);
    assertCleanRun(first, "install");

    const written = homeFiles(home);
    for (const [host, files] of Object.entries(written)) {
      for (const file of files) assert.ok(existsSync(file), `${host}: ${file} was not written`);
    }
    // MiniMax Code runs user hooks only with the top-level "enabled": true.
    assert.equal(JSON.parse(readFileSync(written.mcode[0], "utf8")).enabled, true);
    for (const file of filesUnder(home, (name) => /\.jsonl?$/u.test(name))) {
      const bytes = readFileSync(file);
      assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), `${file} has a BOM`);
      if (!file.endsWith(".jsonl")) assert.doesNotThrow(() => JSON.parse(bytes.toString("utf8")), file);
    }
    if (IS_WINDOWS) {
      // Without Git, Codex installs from the downloaded bundle directory.
      const adds = readCliLog(env.OPENVIKING_FAKE_CLI_LOG).filter((call) => call.cli === "codex" && call.argv[2] === "add");
      assert.deepEqual(adds.map((call) => call.argv[3]), [path.join(home, ".openviking", "memory-plugin-marketplace")]);
      // PowerShell-run hooks name the OpenViking home through $env:USERPROFILE, so the
      // profile name never sits inside the command text.
      for (const host of ["cursor", "trae", "trae-cn"]) {
        const hooks = readFileSync(written[host][0], "utf8");
        assert.ok(hooks.includes(`$env:USERPROFILE/.openviking/agent-integrations/${host}/scripts/hook.mjs`), `${host}: ${hooks}`);
        assert.ok(!hooks.includes(PROFILE_NAME), `${host}: the profile name is in a hook command\n${hooks}`);
      }
    }

    // Again over the first install, in Chinese: every directory swap now has an old tree to replace.
    const second = await runEngine([...args, "--lang", "zh"], env);
    assertCleanRun(second, "re-install");
    for (const files of Object.values(written)) {
      for (const file of files) assert.ok(existsSync(file), `${file} is gone after the re-install`);
    }

    const removed = await runEngine(["--uninstall", "--yes", "--lang", "en", "--harness", HARNESSES.join(",")], env);
    assert.equal(removed.code, 0, `${removed.stdout}\n${removed.stderr}`);
    const records = [[".codex", "config.toml"], [".claude", "plugins", "installed_plugins.json"], [".dsh", "profiles", "web", "package.json"]]
      .map((names) => path.join(home, ...names));
    for (const file of [...Object.values(written).flat(), ...records]) {
      if (existsSync(file)) assert.doesNotMatch(readFileSync(file, "utf8"), OURS, `${file} still holds OpenViking entries`);
    }
    for (const file of records) assert.ok(existsSync(file), `${file}: the fake CLI did not keep it`);
    assert.ok(!existsSync(path.join(home, ".config", "opencode", "plugins", "openviking")), "the OpenCode plugin is still there");
    assert.ok(!existsSync(path.join(home, ".pi", "agent", "extensions", "openviking")), "the pi extension is still there");
    // With every agent uninstalled, what they shared goes too.
    for (const dir of ["agent-integrations", "memory-plugin-marketplace"]) {
      assert.ok(!existsSync(path.join(home, ".openviking", dir)), `${dir} is still there`);
    }
    assert.ok(existsSync(path.join(home, ".openviking", "ovcli.conf")));
    assert.ok(!existsSync(path.join(home, ".kimi-code", "plugins", "managed", "openviking-memory")), "the Kimi Code plugin is still there");
    assert.ok(!existsSync(path.join(home, ".gemini", "config", "plugins", "openviking-memory")), "the Antigravity plugin is still there");
  });
});
