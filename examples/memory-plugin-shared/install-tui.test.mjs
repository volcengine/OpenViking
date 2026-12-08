import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { resolveConnection } from "../agent-hook-plugin/lib/credentials.mjs";
import { defaultOptions, splitCsv, splitHarnesses } from "./installer/args.mjs";
import { SERVICE_URLS } from "./installer/catalog.mjs";
import { createContext } from "./installer/context.mjs";
import { detectHarness, resolveHarnessPaths } from "./installer/detect.mjs";
import { InstallerExit, StepFailure } from "./installer/errors.mjs";
import { HOST_MODULES, hostModule } from "./installer/hosts/index.mjs";
import { resolveDesktopCli } from "./installer/hosts/dsh.mjs";
import { knownLocationsFor, main } from "./installer/install.mjs";
import { confirmPlan } from "./installer/plan.mjs";
import { createPlatform } from "./installer/platform.mjs";
import {
  addDetectedTraecodeAlias, binLabel, buildSelections, finishPicked, initialState, menuRows, preselection,
  refreshAvailable, selectDshProfile, selectHarnesses, validateSelectedHarnesses,
} from "./installer/selection.mjs";
import { checkServer, gatherCredentials, probeServer, promptConnection, readConfField, writeOvcli } from "./installer/steps/ovcli.mjs";
import { onboardingUrl } from "./installer/summary.mjs";
import { createUi } from "./installer/tui.mjs";

const installer = fileURLToPath(new URL("./install.sh", import.meta.url));
// The core as a published copy (not a checkout) runs it.
const ENGINE = { root: "/nowhere", kind: "zip", checkoutDir: null };

// An `undefined` value removes the variable from the child's environment.
function preludeEnv(env) {
  const merged = { ...process.env, OPENVIKING_LANG: "en", ...env };
  for (const [key, value] of Object.entries(merged)) if (value === undefined) delete merged[key];
  return merged;
}

function makeTempHome(t) {
  const home = mkdtempSync(join(tmpdir(), "openviking-trae-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function sink() {
  let text = "";
  return { write: (chunk) => { text += chunk; return true; }, text: () => text };
}

/**
 * Questions as the installer asks them, with the menus answered by `menu`:
 * answers in order (then the defaults), or a function of the title, the
 * default and a writer for the output. Other questions read the lines of
 * `input`, and get null once it runs out.
 */
function scriptedUi(menu, input, output) {
  const lines = new PassThrough();
  lines.end(input);
  const answers = Array.isArray(menu) ? [...menu] : null;
  return {
    ...createUi({ input: lines, output, interactive: true }),
    menu: async (title, def) => {
      if (!answers) return menu(title, def, (text) => output.write(text));
      return answers.length ? answers.shift() : def;
    },
  };
}

/**
 * A step context of the installer core, as install.mjs builds one, in a
 * fresh home unless `env` names one. `menu` makes it interactive.
 */
function coreContext(t, { env = {}, os = process.platform, lang = "en", menu, input = "", ui, options = {}, spawnImpl } = {}) {
  const platformEnv = preludeEnv({ HOME: env.HOME ?? makeTempHome(t), ...env });
  const platform = createPlatform({ os, env: platformEnv });
  const stdout = sink();
  const stderr = sink();
  const ctx = createContext({
    platform,
    lang,
    options: { ...defaultOptions(), ...options },
    io: { stdout, stderr, color: false },
    ui: ui || (menu === undefined ? null : scriptedUi(menu, input, stdout)),
    knownLocations: knownLocationsFor(platform),
    ...(spawnImpl ? { spawnImpl } : {}),
  });
  return { ctx, platform, stdout: stdout.text, stderr: stderr.text };
}

/** The exit status a step leaves the run with. */
async function exitStatus(body) {
  try {
    await body();
    return 0;
  } catch (error) {
    if (error instanceof InstallerExit || error instanceof StepFailure) return error.exitCode;
    throw error;
  }
}

/** Detection as install.mjs runs it: the host module's own, else detect.mjs's. */
function detectFor(platform) {
  return (spec, opts) => {
    const module = hostModule(spec);
    return module.detect ? module.detect(platform, spec, opts) : detectHarness(platform, spec, opts);
  };
}

function detectedState(ctx, options = defaultOptions()) {
  const state = initialState(ctx, options);
  refreshAvailable(ctx, state, detectFor(ctx.platform));
  return state;
}

/** A stand-in raw terminal: keys are written to it. */
function fakeTty() {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => input;
  return input;
}

test("finishing TUI selection succeeds when the final harness is not selected", (t) => {
  const { ctx } = coreContext(t);
  const state = initialState(ctx, defaultOptions());
  finishPicked(state, { claude: ["claude"], codex: ["codex"], ids: new Set(["opencode", "pi", "cursor", "trae"]) });

  assert.equal(state.selected.join(","), "claude,codex,opencode,pi,cursor,trae");
});

test("unexpected installer failures include actionable diagnostics", async (t) => {
  const failing = { ...HOST_MODULES.dsh, install: async () => { throw new Error("false"); } };
  const { run } = detachedInstaller(t, { hosts: { ...HOST_MODULES, dsh: failing } });

  const result = await run(["--harness", "dsh", "--lang", "en", "--yes"]);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /OpenViking installer stopped unexpectedly\./);
  assert.match(result.stderr, /Exit status: 1/);
  assert.match(result.stderr, /Step: DeepSeek Harness bundle/);
  assert.match(result.stderr, /Error: false/);
  // The handler restores the cursor on /dev/tty; with no controlling terminal
  // that redirection must not narrate itself ahead of the real diagnostic.
  assert.doesNotMatch(result.stderr, /\/dev\/tty/);
});

test("a pre-existing TRAE home directory keeps TRAE Desktop as the default", async (t) => {
  const home = makeTempHome(t);
  mkdirSync(join(home, ".trae"));

  const { ctx } = coreContext(t, { env: { PATH: "/usr/bin:/bin", HOME: home } });
  const state = detectedState(ctx);
  Object.assign(state.have, { cursor: false, "trae-cn": false, "dsh-desktop": false });
  await selectHarnesses(ctx, state, defaultOptions());

  assert.equal(`${Number(state.have.trae)}:${state.selected.join(",")}`, "1:trae,cli");
});

test("TRAE CLI configuration does not auto-select the TRAE CLI harness", async (t) => {
  const home = makeTempHome(t);
  const cliHome = join(home, ".trae", "cli");
  mkdirSync(cliHome, { recursive: true });
  writeFileSync(join(cliHome, "hooks.json"), "{}\n");

  const { ctx } = coreContext(t, { env: { PATH: "/usr/bin:/bin", HOME: home } });
  const state = detectedState(ctx);
  Object.assign(state.have, { cursor: false, "trae-cn": false, "dsh-desktop": false });
  await selectHarnesses(ctx, state, defaultOptions());

  assert.equal(state.selected.join(","), "trae,cli");
});

test("TraeCode CLI 2.0 command aliases use the Codex-format selection", async (t) => {
  const home = makeTempHome(t);
  const cliHome = join(home, ".trae", "cli");
  mkdirSync(cliHome, { recursive: true });
  writeFileSync(join(cliHome, "hooks.json"), "{}\n");
  for (const command of ["traecli", "traex"]) {
    const bin = join(home, `bin-${command}`);
    mkdirSync(bin);
    writeFileSync(join(bin, command), "#!/bin/sh\nexit 0\n");
    chmodSync(join(bin, command), 0o755);

    const { ctx } = coreContext(t, { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home } });
    const options = defaultOptions();
    const state = detectedState(ctx, options);
    addDetectedTraecodeAlias(ctx, state, options);
    refreshAvailable(ctx, state, detectFor(ctx.platform));
    Object.assign(state.have, { cursor: false, "trae-cn": false, "dsh-desktop": false });
    await selectHarnesses(ctx, state, options);
    const row = menuRows(state).some((entry) => entry.kind === "codex" && entry.bin === command);
    const detected = row && ctx.hasCli(command) ? "yes" : "no";
    const label = binLabel(ctx.t, "codex", command);

    assert.equal(`${state.selected.join(",")}:${detected}:${label}`, "codex,trae,cli:yes:TraeCode CLI 2.0", command);
  }
});

test("trae-cli is the public harness and resolves to the Codex plugin internally", async (t) => {
  const home = makeTempHome(t);
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "trae-cli"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "trae-cli"), 0o755);

  const { ctx } = coreContext(t, { env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home } });
  const options = { ...defaultOptions(), harness: "trae-cli" };
  const state = detectedState(ctx, options);
  await selectHarnesses(ctx, state, options);

  assert.equal(`${state.selected.join(",")}:${state.codexBins.join(" ")}:${binLabel(ctx.t, "codex", "trae-cli")}`, "codex:trae-cli:TraeCode CLI 2.0");
});

test("keeping the stored API key leaves the wizard on its feet", async (t) => {
  const { ctx } = coreContext(t, { menu: [1, 0], input: "\n" });
  const wiz = await promptConnection(ctx, SERVICE_URLS.volcengine, "stored-key");

  assert.equal(
    `${wiz.url}|${wiz.key}`,
    "https://api.vikingdb.cn-beijing.volces.com/openviking|__OPENVIKING_KEEP__",
  );
});

test("choosing the cloud service says where to get an API key", async (t) => {
  const { ctx, stdout } = coreContext(t, { menu: [1, 0], input: "cloud-key\n" });
  const wiz = await promptConnection(ctx, "", "");

  assert.match(stdout(), /User Management → API Key/);
  assert.match(stdout(), /https:\/\/console\.volcengine\.com\/vikingdb\/openviking\//);
  assert.equal(`${wiz.url}|${wiz.key}`, "https://api.vikingdb.cn-beijing.volces.com/openviking|cloud-key");
});

test("a custom URL that is not an http(s) URL is refused and asked again", async (t) => {
  const { ctx, stderr } = coreContext(t, { menu: [2], input: "not a url\nftp://ov.example\nhttp://ov.example:1933\n\n" });
  const wiz = await promptConnection(ctx, "", "");

  assert.match(stderr(), /Not a server URL: not a url\. Enter an http:\/\/ or https:\/\/ URL/);
  assert.match(stderr(), /Not a server URL: ftp:\/\/ov\.example\./);
  assert.equal(`${wiz.url}|${wiz.key}`, "http://ov.example:1933|");
});

test("an API key with full-width or CJK characters is refused at the prompt and asked again; '-' and Enter keep their meaning", async (t) => {
  const pasted = await (async () => {
    const { ctx, stderr } = coreContext(t, { menu: [0], input: "ｓｋ－密钥\nsk-ascii\n" });
    const wiz = await promptConnection(ctx, "", "");
    assert.match(stderr(), /The API key contains characters other than printable ASCII \(such as full-width or CJK characters\)/);
    assert.doesNotMatch(stderr(), /密钥/);
    return wiz;
  })();
  assert.equal(`${pasted.url}|${pasted.key}`, "http://127.0.0.1:1933|sk-ascii");
  const cleared = await promptConnection(coreContext(t, { menu: [0], input: "-\n" }).ctx, "http://127.0.0.1:1933", "old-key");
  assert.equal(cleared.key, "");
  const kept = await promptConnection(coreContext(t, { menu: [0], input: "\n" }).ctx, "http://127.0.0.1:1933", "old-key");
  assert.equal(kept.key, "__OPENVIKING_KEEP__");
});

test("the credentials step writes ovcli.conf when the stored key is kept", async (t) => {
  const home = makeTempHome(t);
  const conf = join(home, "ovcli.conf");
  writeFileSync(conf, `${JSON.stringify({ url: "https://api.vikingdb.cn-beijing.volces.com/openviking", api_key: "stored-key", output: "table" }, null, 2)}\n`);

  const { ctx } = coreContext(t, {
    env: { OPENVIKING_HOME: home, OPENVIKING_CLI_CONFIG_FILE: conf },
    menu: [1, 1, 0],
    input: "\n",
  });
  const conn = await gatherCredentials(ctx, ctx.options);
  ctx.confirm();
  writeOvcli(ctx, conn);

  assert.deepEqual(JSON.parse(readFileSync(conf, "utf8")), {
    url: "https://api.vikingdb.cn-beijing.volces.com/openviking",
    api_key: "stored-key",
    output: "table",
  });
});

test("menu digit shortcuts move the cursor instead of confirming", async () => {
  // Confirming on the digit itself leaves the Enter most users press right
  // after it in the tty buffer, where the next prompt reads it as an empty
  // answer. Every menu, the compatible-format choice included, is this one.
  const input = fakeTty();
  const ui = createUi({ input, output: sink(), interactive: true, raw: true });
  let answered = false;
  const pick = ui.menu("Pick", 0, ["a", "b", "c"]).then((choice) => { answered = true; return choice; });
  input.write("2");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, false, "a digit confirmed the menu");
  input.write("\r");
  assert.equal(await pick, 1);

  const chooseFormat = ui.menu("Choose compatible format:", 0, ["Claude-format", "Codex-format"], { quit: -1 });
  input.write("2");
  input.write("1");
  input.write("\r");
  assert.equal(await chooseFormat, 0);
  const second = ui.menu("Choose compatible format:", 0, ["Claude-format", "Codex-format"], { quit: -1 });
  input.write("2");
  input.write("\r");
  assert.equal(await second, 1);
});

test("q at the install confirmation cancels rather than taking the default", async (t) => {
  // Every other menu keeps its default on q; here the default is Proceed.
  const input = fakeTty();
  const ui = createUi({ input, output: sink(), interactive: true, raw: true });
  const menu = ui.menu("Pick", 1, ["a", "b"]);
  input.write("q");
  assert.equal(await menu, 1);
  const { ctx, stdout } = coreContext(t, { ui });
  const confirm = confirmPlan(ctx);
  input.write("q");
  await assert.rejects(confirm, (error) => error instanceof InstallerExit && error.exitCode === 0);
  assert.match(stdout(), /Cancelled; nothing was changed\./);
});

test("an empty element in a comma-separated list is skipped, not fatal", (t) => {
  // As at the call sites: a trailing comma used to make the loop -- and so
  // the function -- exit 1, which `set -e` turned into an abort.
  const { ctx } = coreContext(t);
  const bins = initialState(ctx, { ...defaultOptions(), claudeBins: "claude," }).claudeBins.join("\n");
  const items = splitCsv(",,seed, claude ,").join("\n");
  const harnesses = splitHarnesses("claude,,CODEX,").join("\n");

  assert.equal(`${bins}|${items}|${harnesses}`, "claude|seed\nclaude|claude\ncodex");
});

test("the credentials step names the field it changed", async (t) => {
  const home = makeTempHome(t);
  const conf = join(home, "ovcli.conf");
  const url = "https://api.vikingdb.cn-beijing.volces.com/openviking";
  writeFileSync(conf, `${JSON.stringify({ url, api_key: "stored-key" }, null, 2)}\n`);

  const { ctx, stdout } = coreContext(t, {
    env: { OPENVIKING_HOME: home, OPENVIKING_CLI_CONFIG_FILE: conf },
    menu: [1, 1, 0],
    input: "rotated-key\n",
  });
  const conn = await gatherCredentials(ctx, ctx.options);
  ctx.confirm();
  writeOvcli(ctx, conn);

  assert.doesNotMatch(stdout(), /Updated: url:/);
  assert.match(stdout(), /Updated: api_key: stor…-key \(10\) -> rota…-key \(11\)/);
  assert.equal(JSON.parse(readFileSync(conf, "utf8")).api_key, "rotated-key");
});

test("the API key reaches ovcli.conf without passing through a process argument", (t) => {
  const home = makeTempHome(t);
  // Every process the core starts is logged.
  const calls = [];
  const spawnImpl = (command, args = []) => {
    calls.push([command, ...args].join(" "));
    throw new Error("no process expected");
  };
  const conf = join(home, "ovcli.conf");

  const { ctx } = coreContext(t, { env: { OPENVIKING_HOME: home, OPENVIKING_CLI_CONFIG_FILE: conf }, spawnImpl });
  ctx.confirm();
  writeOvcli(ctx, { url: "https://example.invalid/openviking", key: "secret-api-key", account: "acct", user: "usr", curUrl: "", curKey: "" });

  assert.deepEqual(JSON.parse(readFileSync(conf, "utf8")), {
    url: "https://example.invalid/openviking",
    api_key: "secret-api-key",
    account: "acct",
    user: "usr",
  });
  assert.doesNotMatch(calls.join("\n"), /secret-api-key/);
});

test("a first-time setup offers the local server first", async (t) => {
  const { ctx } = coreContext(t, { menu: (title, def) => def, input: "\n" });
  const wiz = await promptConnection(ctx, "", "");

  assert.equal(`${wiz.url}|${wiz.key}`, "http://127.0.0.1:1933|");
});

test("without a terminal, the language follows --lang, OPENVIKING_LANG, the locale, then the macOS setting", async (t) => {
  const fake = makeTempHome(t);
  writeFileSync(join(fake, "defaults"), [
    "#!/bin/sh",
    '[ "$*" = "read -g AppleLocale" ] && [ -n "$FAKE_APPLE_LOCALE" ] || exit 1',
    'printf \'%s\\n\' "$FAKE_APPLE_LOCALE"',
    "",
  ].join("\n"), { mode: 0o755 });
  // The language shows in the message a run with no installable harness stops with.
  const detect = async (env, langArg = "") => {
    const { FAKE_UNAME = "Darwin", ...rest } = env;
    const platformEnv = preludeEnv({
      OPENVIKING_LANG: undefined,
      LC_ALL: undefined,
      LANG: undefined,
      FAKE_APPLE_LOCALE: "zh_CN",
      PATH: `${fake}:/usr/bin:/bin`,
      HOME: fake,
      OPENVIKING_INSTALLER_REEXEC: "0",
      ...rest,
    });
    const platform = createPlatform({
      os: FAKE_UNAME === "Darwin" ? "darwin" : "linux",
      env: platformEnv,
      spawnSync: (command, args, options) => spawnSync(command, args, { ...options, env: platformEnv }),
    });
    const stderr = sink();
    const status = await main({
      argv: [...(langArg ? ["--lang", langArg] : []), "--yes", "--harness", "claude"],
      platform,
      io: { stdout: sink(), stderr, color: false },
      engine: ENGINE,
    });
    assert.equal(status, 2, stderr.text());
    if (stderr.text().includes("No selected compatible CLI command was found in PATH.")) return "en";
    if (stderr.text().includes("未在 PATH 中找到任何已选择的兼容 CLI 命令。")) return "zh";
    return stderr.text();
  };

  assert.equal(await detect({ OPENVIKING_LANG: "zh" }, "en"), "en");
  assert.equal(await detect({ OPENVIKING_LANG: "zh", LC_ALL: "en_US.UTF-8" }), "zh");
  assert.equal(await detect({ OPENVIKING_LANG: "en", LANG: "zh_CN.UTF-8" }), "en");
  assert.equal(await detect({ LC_ALL: "zh_CN.UTF-8", LANG: "en_US.UTF-8" }), "zh");
  assert.equal(await detect({ LANG: "zh_TW.UTF-8" }), "zh");
  assert.equal(await detect({ LANG: "en_US.UTF-8" }), "en");
  assert.equal(await detect({ LANG: "C" }), "zh");
  assert.equal(await detect({ LC_ALL: "POSIX" }), "zh");
  assert.equal(await detect({ FAKE_APPLE_LOCALE: "zh-Hans_CN" }), "zh");
  assert.equal(await detect({ FAKE_APPLE_LOCALE: "" }), "en");
  assert.equal(await detect({ FAKE_UNAME: "Linux" }), "en");
});

test("the server check tells an unreachable server, a rejected key and other failures apart", async (t) => {
  const key = 'good"key\\';
  const seen = [];
  const server = createServer((req, res) => {
    const [, scenario, ...rest] = req.url.split("/");
    seen.push({ path: `/${rest.join("/")}`, headers: req.headers });
    let status = 200;
    if (rest.join("/") === "api/v1/system/status") {
      if (scenario === "authed") status = req.headers.authorization === `Bearer ${key}` ? 200 : 401;
      if (scenario === "broken") status = 500;
    }
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const closed = createServer();
  await new Promise((resolve) => closed.listen(0, "127.0.0.1", resolve));
  const unreachable = `http://127.0.0.1:${closed.address().port}`;
  await new Promise((resolve) => closed.close(resolve));

  // Every curl call is logged, so the key can be checked to stay out of argv.
  const bin = makeTempHome(t);
  const log = join(bin, "curl.log");
  const realCurl = spawnSync("bash", ["-c", "command -v curl"], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$*" >> "${log}"\nexec "${realCurl}" "$@"\n`, { mode: 0o755 });

  const { platform } = coreContext(t, { env: { PATH: `${bin}:${process.env.PATH}` } });
  const results = [];
  for (const [url, probeKey, account] of [
    [`${base}/open`, "", ""], [`${base}/authed`, key, "acct"], [`${base}/authed`, "wrong", ""],
    [`${base}/authed`, "", ""], [`${base}/broken`, "", ""], [unreachable, "", ""],
  ]) {
    const probe = await probeServer(platform, { url: `${url}/`, key: probeKey, account, user: "usr" });
    // curl's %{http_code}: 000 for no answer.
    results.push(`${probe.result}:${String(probe.code).padStart(3, "0")}`);
  }

  assert.deepEqual(results, [
    "ok:200",
    "ok:200",
    "rejected:401",
    "key-required:401",
    "http:500",
    "unreachable:000",
  ]);
  const authed = seen.find((req) => req.headers.authorization === `Bearer ${key}`);
  assert.equal(authed.headers["x-openviking-account"], "acct");
  assert.equal(authed.headers["x-openviking-user"], "usr");
  assert.ok(seen.filter((req) => req.path === "/health").every((req) => !req.headers.authorization));
  assert.doesNotMatch(readFileSync(log, "utf8"), /good|wrong/);
});

test("re-entering after a failed server check probes the new values", async (t) => {
  const server = createServer((req, res) => {
    res.writeHead(req.headers.authorization === "Bearer fresh-key" || req.url.endsWith("/health") ? 200 : 401);
    res.end("{}");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;

  // First answer: re-enter; then the custom-URL arm, whose prompt keeps the URL.
  const { ctx, stdout } = coreContext(t, { menu: [0, 2], input: "\nfresh-key\n" });
  const conn = { url, key: "stale-key", account: "", user: "", curUrl: "", curKey: "", curAccount: "", curUser: "" };
  await checkServer(ctx, conn);

  assert.match(stdout(), /The server rejected the API key \(HTTP 401\)\./);
  assert.ok(stdout().endsWith(`Server check passed: ${url}\n`), stdout());
  assert.equal(`${conn.url}|${conn.key}`, `${url}|fresh-key`);
});

test("the onboarding guide is linked on the docs host the downloads came from, in the UI language", () => {
  const cases = [
    ["https://docs.openviking.ai/dl", "en", "https://docs.openviking.ai/agents/en/onboarding.md"],
    ["https://docs.openviking.net/dl", "en", "https://docs.openviking.net/agents/en/onboarding.md"],
    ["https://docs.openviking.net/dl", "zh", "https://docs.openviking.net/agents/zh/onboarding.md"],
    ["https://docs.openviking.ai/dl", "zh", "https://docs.openviking.ai/agents/zh/onboarding.md"],
    // A mirror or a dev checkout names neither host: Chinese goes to the .net mirror.
    ["https://mirror.example.com/dl", "en", "https://docs.openviking.ai/agents/en/onboarding.md"],
    ["", "zh", "https://docs.openviking.net/agents/zh/onboarding.md"],
    // A look-alike host is not the docs site.
    ["https://docs.openviking.net.example.com/dl", "en", "https://docs.openviking.ai/agents/en/onboarding.md"],
  ];
  assert.deepEqual(cases.map(([base, lang]) => onboardingUrl(base, lang)), cases.map(([, , url]) => url));
});

// The core run the way a published copy runs it, so the run is not in dev
// mode and the release installer is not fetched. `menu` makes it interactive.
function detachedInstaller(t, { menu, os = process.platform, hosts } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "openviking-flow-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  const dshLog = join(dir, "dsh.log");
  writeFileSync(join(bin, "dsh"), `#!/bin/sh\necho "$*" >> "${dshLog}"\necho "@openviking/dsh-memory-plugin openviking-memory-runtime"\n`, { mode: 0o755 });
  // Nothing here downloads, and a curl that cannot connect keeps the server
  // check away from whatever listens on the default port.
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 7\n", { mode: 0o755 });
  const run = async (args, env = {}) => {
    const platformEnv = {
      ...process.env,
      HOME: home,
      PATH: `${bin}:${process.env.PATH}`,
      OPENVIKING_HOME: join(home, ".openviking"),
      OPENVIKING_DOWNLOAD_BASE: "https://tos.example.invalid",
      OPENVIKING_INSTALLER_REEXEC: "0",
      OPENVIKING_SKIP_VERSION_CHECK: "1",
      ...env,
    };
    for (const [key, value] of Object.entries(platformEnv)) if (value === undefined) delete platformEnv[key];
    const stdout = sink();
    const stderr = sink();
    const status = await main({
      argv: args,
      platform: createPlatform({ os, env: platformEnv }),
      io: { stdout, stderr, color: false, interactive: Boolean(menu) },
      ui: menu && scriptedUi(menu, "", stdout),
      engine: ENGINE,
      hosts,
    });
    return { status, stdout: stdout.text(), stderr: stderr.text() };
  };
  return { home, dshLog, run };
}

test("cancelling at the confirmation leaves the machine untouched", async (t) => {
  // Drive the interactive flow without a terminal: every menu takes its
  // default except the confirmation, which is cancelled.
  const { home, dshLog, run } = detachedInstaller(t, { menu: (title, def) => (title.includes("Proceed") ? 1 : def) });

  const result = await run(["--harness", "cursor,dsh", "--lang", "en", "--url", "http://127.0.0.1:9", "--api-key", "secret-api-key"]);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /\[2\/5\] Review/);
  assert.match(result.stdout, /~\/\.cursor\/hooks\.json/);
  assert.match(result.stdout, /Shared hook runtime: ~\/\.openviking\/agent-integrations\/memory-plugin-shared\n/);
  assert.match(result.stdout, /Cancelled; nothing was changed\./);
  assert.doesNotMatch(`${result.stdout}${result.stderr}`, /secret-api-key/);
  assert.deepEqual(readdirSync(home), ["bin"]);
  assert.equal(existsSync(dshLog), false);
});

test("an interactive run without --lang asks for the language first", async (t) => {
  const { run } = detachedInstaller(t, {
    menu: (title, def, write) => {
      write(`menu: ${title}\n`);
      return title.startsWith("Language") || title.startsWith("开始安装") ? 1 : def;
    },
  });

  const result = await run(["--harness", "cursor", "--url", "http://127.0.0.1:9", "--api-key", ""], { OPENVIKING_LANG: undefined });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /^menu: Language \/ 语言\n/);
  assert.match(result.stdout, /已取消，未做任何修改。/);
});

test("the statusline is asked about before the review, which lists it only when chosen", async (t) => {
  for (const [answer, listed] of [
    [0, /~\/\.claude\/settings\.json \(marketplace auto-update, statusline\)\n/],
    [1, /~\/\.claude\/settings\.json \(marketplace auto-update\)\n/],
  ]) {
    const { home, run } = detachedInstaller(t, {
      menu: (title, def, write) => {
        write(`menu: ${title}\n`);
        return title.includes("statusline") ? answer : title.includes("Proceed") ? 1 : def;
      },
    });
    writeFileSync(join(home, "bin", "claude"), '#!/bin/sh\n[ "$1" != --version ] || echo "2.1.224 (Claude Code)"\n', { mode: 0o755 });

    const result = await run(["--harness", "claude", "--lang", "en", "--url", "http://127.0.0.1:9", "--api-key", ""]);

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const asked = result.stdout.indexOf("menu: Enable the OpenViking statusline?");
    assert.ok(asked !== -1 && asked < result.stdout.indexOf("] Review"), result.stdout);
    assert.match(result.stdout, listed);
    assert.match(result.stdout, /Cancelled; nothing was changed\./);
  }
});

test("a non-interactive run with no server says so and how to re-run", async (t) => {
  const { home, run } = detachedInstaller(t);
  const notice = /No server was given: the plugin is configured for http:\/\/127\.0\.0\.1:1933 without an API key\./;

  const result = await run(["--harness", "dsh", "--lang", "en", "--yes"]);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, notice);
  assert.ok(result.stdout.indexOf("Review") < result.stdout.search(notice));
  assert.match(result.stdout, /curl -fsSL https:\/\/openviking\.ai\/install \| bash -s -- --yes --harness dsh --url <server-url> --api-key <api-key>/);
  assert.match(result.stdout, /\[4\/4\] Validation/);
  assert.match(result.stdout, /DeepSeek Harness\n {4}Next: start a new dsh session: dsh --profile web\n {4}Updates: re-run this installer\n {4}Verify: node ~\/\.dsh\/profiles\/web\/node_modules\/@openviking\/dsh-memory-plugin\/scripts\/ov-memory-doctor\.mjs\n {4}Uninstall: dsh plugin --profile web rm @openviking\/dsh-memory-plugin/);
  assert.equal(JSON.parse(readFileSync(join(home, ".openviking", "ovcli.conf"), "utf8")).url, "http://127.0.0.1:1933");
  // The unreachable server is repeated at the end, then where the agent goes next.
  assert.match(result.stdout, /!! {2}Not done:\n {6}- Cannot reach http:\/\/127\.0\.0\.1:1933\. If the server is not running yet, start it before using the plugin\.\n==> Onboarding guide \(for your agent\): https:\/\/docs\.openviking\.ai\/agents\/en\/onboarding\.md\n==> Using another edition of the guide \(such as the team edition\)\? Follow the link in your prompt instead\.\n$/);

  // Once a server is configured, a re-run has nothing to warn about.
  const again = await run(["--harness", "dsh", "--lang", "en", "--yes"]);
  assert.equal(again.status, 0, `${again.stdout}\n${again.stderr}`);
  assert.doesNotMatch(again.stdout, notice);
});

test("what was asked for but not installed is listed again just before the onboarding link", async (t) => {
  const { home, run: runWithPath } = detachedInstaller(t);
  // pi is selected but not on PATH; dsh is. The directory node itself sits in
  // may hold a real pi, so node is reached through a directory of its own.
  const nodeBin = join(home, "node-bin");
  mkdirSync(nodeBin);
  symlinkSync(process.execPath, join(nodeBin, "node"));
  const run = (args) => runWithPath(args, { PATH: `${join(home, "bin")}:${nodeBin}:/usr/bin:/bin` });

  const result = await run(["--harness", "dsh,pi", "--lang", "en", "--yes"]);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const tail = result.stdout.slice(result.stdout.lastIndexOf("Not done:"));
  assert.match(tail, /^Not done:\n {6}- Cannot reach [^\n]+\n {6}- pi CLI not found; skipping pi extension install\.\n==> Onboarding guide \(for your agent\): \S+\n==> Using another edition of the guide[^\n]*\n$/);

  const zh = await run(["--harness", "dsh,pi", "--lang", "zh", "--yes"]);
  assert.equal(zh.status, 0, `${zh.stdout}\n${zh.stderr}`);
  assert.match(zh.stdout, /未完成：\n {6}- 无法连接[^\n]+\n {6}- 未找到 pi 命令，跳过 pi 扩展安装。\n==> 接入引导（给 Agent 看）： https:\/\/docs\.openviking\.net\/agents\/zh\/onboarding\.md\n==> 用的是另一版接入引导（例如团队版）？以提示词里给的链接为准。\n$/);
});

test("run from inside a dsh session, the plugin goes into that session's profile", async (t) => {
  const { dshLog, run } = detachedInstaller(t);

  const result = await run(["--harness", "dsh", "--lang", "en", "--yes"], { DSH_SHELL: "1", DSH_PROFILE: "tui" });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(readFileSync(dshLog, "utf8"), /^plugin --profile tui add /m);
  assert.match(result.stdout, /Next: start a new dsh session: dsh --profile tui\n/);

  // --dsh-profile still wins, and DSH_PROFILE alone (outside a dsh shell) is not a session.
  const chosen = await run(["--harness", "dsh", "--lang", "en", "--yes", "--dsh-profile", "headless"], { DSH_SHELL: "1", DSH_PROFILE: "tui" });
  assert.match(chosen.stdout, /Next: start a new dsh session: dsh --profile headless\n/);
  const outside = await run(["--harness", "dsh", "--lang", "en", "--yes"], { DSH_PROFILE: "tui" });
  assert.match(outside.stdout, /Next: start a new dsh session: dsh --profile web\n/);
});

// DeepSeek Harness Desktop's launcher inside a fake app bundle. It behaves
// like the real one for the calls the installer makes: every boot of the
// desktop profile, --dump-config included, is refused, and so is a plugin
// command before Desktop has created its profile.
const desktopLauncher = "DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh";
// The installer looks in /Applications before ~/Applications, so on a Mac with
// Desktop installed these tests would find (and run) the real app instead.
const realDesktop = process.platform === "darwin" && existsSync(join("/Applications", desktopLauncher))
  && "DeepSeek Harness Desktop is installed in /Applications";

function fakeDsHDesktop(dir, { home = dir, apps = join(home, "Applications"), initialized = true, failAdd = false } = {}) {
  const launcher = join(apps, desktopLauncher);
  const log = join(dir, "dsh-desktop.log");
  const profile = join(home, ".dsh", "profiles", "desktop");
  mkdirSync(join(launcher, ".."), { recursive: true });
  mkdirSync(profile, { recursive: true });
  if (initialized) {
    writeFileSync(join(profile, "package.json"), '{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app"]}}}\n');
  }
  writeFileSync(launcher, [
    "#!/bin/sh",
    `echo "$*" >> "${log}"`,
    'case " $* " in *" --dump-config "*) echo \'error: profile "desktop" is managed exclusively by the Electron application\' >&2; exit 1 ;; esac',
    '[ "$1" = plugin ] || { echo "error: profile \\"desktop\\" is managed exclusively by the Electron application" >&2; exit 1; }',
    'manifest="${DSH_HOME:-$HOME/.dsh}/profiles/desktop/package.json"',
    '[ -f "$manifest" ] || { echo "dsh: Error: Open DeepSeek Harness Desktop once to initialize its profile, then fully quit it before running dsh plugin --profile desktop." >&2; exit 1; }',
    'case "$4" in',
    failAdd
      ? '  add) echo "ERR_PNPM_FETCH_404 GET https://registry.example/@openviking%2fdsh-memory-plugin: Not Found - 404" >&2; exit 1 ;;'
      : '  add) echo \'{"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","@openviking/dsh-memory-plugin"]}},"dependencies":{"@openviking/dsh-memory-plugin":"^1.0.0"}}\' > "$manifest" ;;',
    '  ls) cat "$manifest" ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  return { launcher, log, profile };
}

function fakeUname(bin, os) {
  writeFileSync(join(bin, "uname"), `#!/bin/sh\ncase "$1" in -m) echo arm64 ;; *) echo ${os} ;; esac\n`, { mode: 0o755 });
}

// `running`: true or false for every call, or the number of calls that still
// find Desktop running.
function fakePgrep(bin, running) {
  const log = join(bin, "pgrep.log");
  writeFileSync(join(bin, "pgrep"), [
    "#!/bin/sh",
    `echo "$*" >> "${log}"`,
    typeof running === "number"
      ? `[ "$(wc -l < "${log}")" -le ${running} ]`
      : `exit ${running ? 0 : 1}`,
    "",
  ].join("\n"), { mode: 0o755 });
}

test("macOS detects DeepSeek Harness Desktop under ~/Applications and selects it", { skip: realDesktop }, async (t) => {
  const home = makeTempHome(t);
  const bin = join(home, "fake-bin");
  mkdirSync(bin);
  fakeDsHDesktop(home);

  // The core reads the OS from its platform, not from uname.
  const { ctx, platform } = coreContext(t, { os: "darwin", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, OPENVIKING_DSH_DESKTOP_CLI: undefined, DSH_HOME: undefined } });
  const state = detectedState(ctx);
  Object.assign(state.have, { cursor: false, trae: false, "trae-cn": false });
  await selectHarnesses(ctx, state, defaultOptions());
  const detected = `${Number(state.have.dsh)}:${Number(state.have["dsh-desktop"])}:${state.selected.join(",")}`;
  const cli = resolveDesktopCli(platform);
  finishPicked(state, preselection(ctx, state, { uninstall: false }));

  assert.deepEqual([detected, cli, `${binLabel(ctx.t, "dsh-desktop", "dsh-desktop")}|${state.selected.join(",")}`], [
    "0:1:dsh-desktop,cli",
    join(home, "Applications", desktopLauncher),
    "DeepSeek Harness Desktop|dsh-desktop,cli",
  ]);
});

test("a dsh on PATH that is Desktop's launcher is Desktop, not the npm CLI", { skip: realDesktop }, async (t) => {
  const home = makeTempHome(t);
  const bin = join(home, "fake-bin");
  mkdirSync(bin);
  // Outside ~/Applications, so only the PATH link finds it.
  const { launcher } = fakeDsHDesktop(home, { apps: join(home, "elsewhere") });
  symlinkSync(launcher, join(bin, "dsh"));

  const { ctx, platform, stdout } = coreContext(t, { os: "darwin", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, OPENVIKING_DSH_DESKTOP_CLI: undefined, DSH_HOME: undefined } });
  const state = detectedState(ctx);

  assert.equal(`${Number(state.have.dsh)}:${Number(state.have["dsh-desktop"])}:${resolveDesktopCli(platform)}`, `0:1:${join(bin, "dsh")}`);
  // Asked for the npm CLI, it says why that dsh is not used.
  const [sel] = buildSelections(ctx, { ...state, selected: ["dsh"] }, (spec) => resolveHarnessPaths(platform, spec));
  await hostModule(sel.spec).install(ctx, sel);
  assert.match(stdout(), /The dsh on PATH is the one inside DeepSeek Harness Desktop, not the npm dsh CLI/);
});

test("Linux never offers DeepSeek Harness Desktop", async (t) => {
  const home = makeTempHome(t);
  const bin = join(home, "fake-bin");
  mkdirSync(bin);
  fakeDsHDesktop(home);

  const { ctx, stderr } = coreContext(t, {
    os: "linux",
    env: {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      OPENVIKING_DSH_DESKTOP_CLI: join(home, "Applications", desktopLauncher),
      DSH_HOME: undefined,
    },
  });
  const state = detectedState(ctx);
  Object.assign(state.have, { cursor: false, trae: false, "trae-cn": false });
  await selectHarnesses(ctx, state, defaultOptions());
  const detected = `${Number(state.have["dsh-desktop"])}:${state.selected.join(",")}`;
  const rows = menuRows(state).filter((row) => row.kind !== "add").map((row) => `${row.kind}|${row.bin} `).join("");
  state.selected = ["dsh-desktop"];
  const rejected = `rejected:${await exitStatus(() => validateSelectedHarnesses(ctx, state, { uninstall: false }))}`;

  assert.equal(detected, "0:claude,codex,cli");
  assert.doesNotMatch(rows, /dsh-desktop/);
  assert.match(rows, /dsh\|dsh /);
  assert.equal(rejected, "rejected:2");
  assert.match(stderr(), /not available on Linux/);
});

test("--dsh-profile desktop routes the dsh harness to dsh-desktop", (t) => {
  const { ctx } = coreContext(t);
  const state = { selected: ["claude", "dsh", "dsh-desktop"], publicSelected: null, dshProfile: "" };
  selectDshProfile(ctx, state, { dshProfile: "desktop" });
  const routed = state.selected.join(",");
  state.selected = ["dsh"];
  selectDshProfile(ctx, state, { dshProfile: "headless" });

  assert.deepEqual([routed, `${state.selected.join(",")}:${state.dshProfile}`], ["claude,dsh-desktop", "dsh:headless"]);
});

// DSH_DESKTOP_QUIT_WAIT=1: Desktop gets a second to exit after the Enter.
const quickQuit = {
  ...HOST_MODULES,
  dsh: { ...HOST_MODULES.dsh, install: (ctx, sel) => HOST_MODULES.dsh.install(ctx, { ...sel, spec: { ...sel.spec, quitWaitSeconds: 1 } }) },
};

// The core reads the OS from its platform: these runs are macOS ones.
function desktopInstaller(t, options = {}, menu) {
  const flow = detachedInstaller(t, { menu, os: "darwin", hosts: quickQuit });
  const bin = join(flow.home, "bin");
  fakePgrep(bin, options.running ?? false);
  const desktop = fakeDsHDesktop(join(flow.home, ".."), { home: flow.home, ...options });
  const log = () => (existsSync(desktop.log) ? readFileSync(desktop.log, "utf8") : "");
  return { ...flow, ...desktop, bin, log };
}

test("dsh-desktop installs through Desktop's own launcher and never asks it to boot", { skip: realDesktop }, async (t) => {
  const { home, dshLog, launcher, log, bin, run } = desktopInstaller(t);

  // The npm dsh on PATH must not be handed Desktop's profile.
  const result = await run(["--harness", "dsh", "--dsh-profile", "desktop", "--lang", "en", "--yes", "--url", "http://127.0.0.1:9", "--api-key", ""]);

  const out = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, out);
  assert.equal(existsSync(dshLog), false);
  assert.match(result.stdout, /Selected harnesses: dsh-desktop\n/);
  assert.match(result.stdout, /\[3\/4\] DeepSeek Harness Desktop bundle/);
  assert.match(log(), /^plugin --profile desktop add @openviking\/dsh-memory-plugin@latest$/m);
  assert.match(log(), /^plugin --profile desktop ls$/m);
  assert.doesNotMatch(log(), /--dump-config/);
  // Only this user's app main process: its Host and this launcher run the
  // same executable with arguments.
  assert.equal(readFileSync(join(bin, "pgrep.log"), "utf8"),
    `-u ${process.getuid()} -f DeepSeek Harness\\.app/Contents/MacOS/DeepSeek Harness( -psn_[0-9_]+)?$\n`);
  assert.match(result.stdout, /Reopen DeepSeek Harness Desktop to load it\./);
  assert.match(result.stdout, /dsh-desktop: @openviking\/dsh-memory-plugin installed in DeepSeek Harness Desktop/);
  assert.match(result.stdout, /dsh-desktop: plugin enabled in the Desktop profile/);
  assert.doesNotMatch(out, /Validation reported issues/);
  const shown = launcher.replace(home, "~");
  assert.ok(result.stdout.includes(`"${shown}" plugin --profile desktop add @openviking/dsh-memory-plugin@latest`), result.stdout);
  assert.ok(result.stdout.includes(`Uninstall: with Desktop quit, "${launcher}" plugin --profile desktop rm @openviking/dsh-memory-plugin; or Plugins page`), result.stdout);
});

test("an uninitialized Desktop profile gets the Plugins-page steps instead of a failing add", { skip: realDesktop }, async (t) => {
  const { log, run } = desktopInstaller(t, { initialized: false });

  const result = await run(["--harness", "dsh-desktop", "--lang", "en", "--yes", "--url", "http://127.0.0.1:9", "--api-key", ""]);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.equal(log(), "");
  assert.match(result.stdout, /has not set up its profile yet: open it once, quit it with ⌘Q and re-run this installer/);
  assert.match(result.stdout, /Plugins → Add plugin → enter @openviking\/dsh-memory-plugin → Install, then turn it on if its switch is off/);
  assert.match(result.stdout, /DeepSeek Harness Desktop: nothing; the steps for its Plugins page are printed/);
});

test("a running Desktop is warned about with --yes and blocks the add when it is not quit", { skip: realDesktop }, async (t) => {
  const yes = desktopInstaller(t, { running: true });
  const result = await yes.run(["--harness", "dsh-desktop", "--lang", "en", "--yes", "--url", "http://127.0.0.1:9", "--api-key", ""]);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /DeepSeek Harness Desktop is running; installing anyway\. Quit it with ⌘Q/);
  assert.match(yes.log(), /^plugin --profile desktop add /m);

  // Interactive: asked to quit, still running after Enter, so nothing is added.
  const interactiveFlow = (title, def) => def;
  const asked = desktopInstaller(t, { running: true }, interactiveFlow);
  const interactive = await asked.run(["--harness", "dsh-desktop", "--lang", "en", "--url", "http://127.0.0.1:9", "--api-key", ""]);
  assert.equal(interactive.status, 0, `${interactive.stdout}\n${interactive.stderr}`);
  assert.match(interactive.stdout, /Quit it with ⌘Q, then press Enter:/);
  assert.match(interactive.stdout, /Waiting for DeepSeek Harness Desktop to exit/);
  assert.match(interactive.stdout, /still running; it was not changed/);
  assert.doesNotMatch(asked.log(), /\badd\b/);
  assert.match(interactive.stdout, /Next: open DeepSeek Harness Desktop: Plugins → Add plugin/);

  // Quitting shuts the Host down first, so Desktop may outlive the Enter by a
  // few seconds: the installer waits for it rather than giving up.
  const quitting = desktopInstaller(t, { running: 2 }, interactiveFlow);
  const waited = await quitting.run(["--harness", "dsh-desktop", "--lang", "en", "--url", "http://127.0.0.1:9", "--api-key", ""]);
  assert.equal(waited.status, 0, `${waited.stdout}\n${waited.stderr}`);
  assert.match(waited.stdout, /Waiting for DeepSeek Harness Desktop to exit/);
  assert.doesNotMatch(waited.stdout, /still running/);
  assert.match(quitting.log(), /^plugin --profile desktop add /m);
});

test("a failed Desktop add shows the launcher's own error", { skip: realDesktop }, async (t) => {
  const { launcher, run } = desktopInstaller(t, { failAdd: true });

  const result = await run(["--harness", "dsh-desktop", "--lang", "en", "--yes", "--url", "http://127.0.0.1:9", "--api-key", ""]);

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /dsh plugin add failed for DeepSeek Harness Desktop:\n {6}ERR_PNPM_FETCH_404/);
  assert.ok(result.stdout.includes(`run it manually: "${launcher}" plugin --profile desktop add @openviking/dsh-memory-plugin@latest`), result.stdout);
  assert.match(result.stdout, /Plugins → Add plugin → enter @openviking\/dsh-memory-plugin → Install/);
});

test("without Node.js, a Mac with Desktop is told how to install from its Plugins page", { skip: realDesktop }, (t) => {
  // install.sh itself answers this: there is no Node.js to run the core with.
  const { home, bin, log } = desktopInstaller(t);
  fakeUname(bin, "Darwin");
  const source = readFileSync(installer, "utf8");
  const script = join(home, "..", "install.sh");
  writeFileSync(script, source.replace('node="$(command -v node 2>/dev/null)"', 'node="$(false)"'));
  assert.notEqual(readFileSync(script, "utf8"), source);

  const result = spawnSync("bash", [script, "--harness", "dsh-desktop", "--lang", "en", "--yes"], {
    cwd: home,
    encoding: "utf8",
    env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, OPENVIKING_HOME: join(home, ".openviking") },
    timeout: 30_000,
  });

  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /node not found/);
  assert.match(result.stdout, /Plugins → Add plugin → enter @openviking\/dsh-memory-plugin → Install, then turn it on if its switch is off/);
  assert.match(result.stdout, /ovcli\.conf: \{"url": "<server-url>", "api_key": "<api-key>"\}/);
  assert.equal(log(), "");
});

test("the TUI menu lists every fixed harness once, ending with the CLI", (t) => {
  const { ctx } = coreContext(t);
  const state = { ...initialState(ctx, defaultOptions()), menuClaudeBins: [], menuCodexBins: [], dshDesktopOffered: false };

  // The last row adds another command; it is not a harness.
  const kinds = menuRows(state).filter((row) => row.kind !== "add").map((row) => row.kind);
  assert.deepEqual(kinds, [
    "opencode", "pi", "dsh", "cursor", "trae", "trae-cn", "zcode", "kimicode", "codebuddy", "qoder", "antigravity", "copilot", "cli",
  ]);
});


const managedProviders = [
  ["Volcengine", 0, "https://api.vikingdb.cn-beijing.volces.com/openviking"],
  ["BytePlus", 1, "https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking"],
];

for (const [provider, index, url] of managedProviders) {
  test(`${provider} uses its fixed URL and needs a key for that URL`, async (t) => {
    const { ctx, stdout, stderr } = coreContext(t, { menu: [1, index], input: "   \n-\nreplacement-key\n" });
    const wiz = await promptConnection(ctx, "https://previous.example/openviking", "old-key");
    assert.equal(stderr().match(/API key is required/g)?.length, 2);
    assert.equal(`connection:${wiz.url}|${wiz.key}`, `connection:${url}|replacement-key`);
    assert.doesNotMatch(stdout(), /Enter = keep|service URL:/i);
  });

  test(`${provider} can keep its own key but cancels on EOF`, async (t) => {
    for (const input of ["", "\n"]) {
      const { ctx, stdout, stderr } = coreContext(t, { menu: [1, index], input });
      let wiz = null;
      const status = await exitStatus(async () => { wiz = await promptConnection(ctx, `${url}/`, "saved-key"); });
      assert.equal(status, 0, stderr());
      if (input) assert.equal(`connection:${wiz.url}|${wiz.key}`, `connection:${url}|__OPENVIKING_KEEP__`);
      else {
        assert.match(stdout(), /Cancelled; nothing was changed/);
        assert.equal(wiz, null);
      }
    }
  });
}

test("Custom URL remains editable without reusing a key from another server", async (t) => {
  const { ctx, stdout } = coreContext(t, { menu: () => 2, input: "https://other.example/openviking\nreplacement-key\n" });
  const wiz = await promptConnection(ctx, SERVICE_URLS.byteplus, "old-byteplus-key");
  assert.match(`connection:${wiz.url}|${wiz.key}`, /connection:https:\/\/other.example\/openviking\|replacement-key/);
  assert.doesNotMatch(stdout(), /Enter = keep/);
});

test("managed provider defaults follow the installer language", async (t) => {
  for (const [language, expected] of [["en", "1"], ["zh", "0"]]) {
    let menuCount = 0;
    const { ctx, stdout } = coreContext(t, {
      lang: language,
      menu: (title, def, write) => {
        menuCount += 1;
        if (menuCount === 1) return 1;
        write(`provider-default:${def}\n`);
        return 0;
      },
      input: "volcengine-key\n",
    });
    await promptConnection(ctx, "", "");
    assert.match(stdout(), new RegExp(`provider-default:${expected}`));
  }
});

/** json_merge_ovcli FILE URL KEY ACCOUNT USER: the core's ovcli.conf write after the confirmation. */
async function jsonMergeOvcli(t, file, [url, key, account, user], env = {}) {
  const { ctx, stdout, stderr } = coreContext(t, { env: { OPENVIKING_CLI_CONFIG_FILE: file, ...env } });
  const text = ctx.readText(file);
  ctx.confirm();
  const status = await exitStatus(() => writeOvcli(ctx, {
    url, key, account, user, curUrl: readConfField(text, "url"), curKey: readConfField(text, "api_key"),
  }));
  return { status, stdout: stdout(), stderr: stderr() };
}

test("a changed installer URL clears inherited authentication but keeps client options", async (t) => {
  const file = join(makeTempHome(t), "ovcli.conf");
  writeFileSync(file, JSON.stringify({
    url: "https://previous.example/openviking", api_key: "old-key", root_api_key: "old-root",
    account_id: "old-account", user_id: "old-user", peer_id: "old-peer", extra_headers: { Authorization: "old-header" },
    gateway_token: "old-token", oidc_token: "old-oidc", timeout: 4,
    plugin: { enabled: true, apiKey: "old-shared", codex: { apiKey: "old-harness", accountId: "old-account", recallLimit: 3 } },
  }));
  const { ctx } = coreContext(t, {
    env: { OPENVIKING_CLI_CONFIG_FILE: file },
    options: { url: "https://byteplus.example/openviking", apiKey: "new-key" },
  });
  const conn = await gatherCredentials(ctx, ctx.options);
  assert.match(`resolved:${conn.key}:${conn.account}:${conn.user}`, /resolved:new-key::/);
  const result = await jsonMergeOvcli(t, file, [conn.url, conn.key, conn.account, conn.user]);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
    url: "https://byteplus.example/openviking", api_key: "new-key", timeout: 4,
    plugin: { enabled: true, codex: { recallLimit: 3 } },
  });
});


test("an unknown old URL does not bind its saved key to the default local endpoint", async (t) => {
  const file = join(makeTempHome(t), "ovcli.conf");
  writeFileSync(file, JSON.stringify({ api_key: "unknown-server-key" }));
  const { ctx } = coreContext(t, { env: { OPENVIKING_CLI_CONFIG_FILE: file }, options: { url: "http://127.0.0.1:1933" } });
  const conn = await gatherCredentials(ctx, ctx.options);
  assert.match(`<${conn.key}>`, /<>/);
});

test("an explicit installer key can be saved despite an unpaired environment key", async (t) => {
  for (const [variable, previous, envUrl, envBaseUrl] of [
    ["OPENVIKING_API_KEY", null],
    ["OPENVIKING_BEARER_TOKEN", { url: "https://previous.example/openviking", api_key: "previous-key" }],
    ["OPENVIKING_API_KEY", null, " \t ", "\n"],
    ["OPENVIKING_BEARER_TOKEN", { url: "https://previous.example/openviking", api_key: "previous-key" }, "\t"],
  ]) {
    const home = makeTempHome(t);
    const file = join(home, "ovcli.conf");
    if (previous) writeFileSync(file, JSON.stringify(previous));
    const result = await jsonMergeOvcli(t, file, ["https://byteplus.example/openviking", "replacement-key", "", ""], {
      HOME: home,
      OPENVIKING_CONFIG_FILE: undefined,
      OPENVIKING_URL: envUrl,
      OPENVIKING_BASE_URL: envBaseUrl,
      OPENVIKING_API_KEY: undefined,
      OPENVIKING_BEARER_TOKEN: undefined,
      [variable]: "environment-key",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /can override the saved API key/);
    assert.doesNotMatch(result.stderr, /environment-key|replacement-key/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      url: "https://byteplus.example/openviking", api_key: "replacement-key",
    });
  }
});

test("an unpaired environment key is not used to save a different endpoint without a new key", async (t) => {
  for (const env of [
    { OPENVIKING_API_KEY: "environment-key" },
    { OPENVIKING_API_KEY: "environment-key", OPENVIKING_URL: " \t " },
    { OPENVIKING_BEARER_TOKEN: "environment-key", OPENVIKING_BASE_URL: "\n" },
    { OPENVIKING_API_KEY: "environment-key", OPENVIKING_BEARER_TOKEN: " ", OPENVIKING_URL: " ", OPENVIKING_BASE_URL: "\t" },
  ]) {
    const home = makeTempHome(t);
    const file = join(home, "ovcli.conf");
    const previous = { url: "https://previous.example/openviking", api_key: "previous-key" };
    writeFileSync(file, JSON.stringify(previous));
    const result = await jsonMergeOvcli(t, file, ["https://byteplus.example/openviking", "", "", ""], {
      HOME: home,
      OPENVIKING_CONFIG_FILE: undefined,
      OPENVIKING_URL: undefined,
      OPENVIKING_BASE_URL: undefined,
      OPENVIKING_API_KEY: undefined,
      OPENVIKING_BEARER_TOKEN: undefined,
      ...env,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /could reuse a key from another server/);
    assert.doesNotMatch(result.stderr, /environment-key|previous-key/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), previous);
  }
});

test("blank environment values follow the client credential defaults", async (t) => {
  for (const env of [
    { OPENVIKING_API_KEY: " \t ", OPENVIKING_BEARER_TOKEN: "\n" },
    { OPENVIKING_API_KEY: "environment-key", OPENVIKING_URL: " ", OPENVIKING_BASE_URL: "https://previous.example/openviking" },
  ]) {
    const home = makeTempHome(t);
    const file = join(home, "ovcli.conf");
    const result = await jsonMergeOvcli(t, file, ["https://byteplus.example/openviking", "", "", ""], {
      HOME: home,
      OPENVIKING_CONFIG_FILE: undefined,
      OPENVIKING_URL: undefined,
      OPENVIKING_BASE_URL: undefined,
      OPENVIKING_API_KEY: undefined,
      OPENVIKING_BEARER_TOKEN: undefined,
      ...env,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /could reuse a key|can override the saved API key/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {
      url: "https://byteplus.example/openviking", api_key: "",
    });
  }
});

test("keeping a saved key with an implicit URL does not pin or probe a new endpoint", async (t) => {
  for (const legacyUrl of [undefined, "https://previous.example/openviking"]) {
    const home = makeTempHome(t);
    const file = join(home, "ovcli.conf");
    const legacy = join(home, "ov.conf");
    const previous = { api_key: "implicit-key", timeout: 4 };
    writeFileSync(file, JSON.stringify(previous));
    if (legacyUrl) writeFileSync(legacy, JSON.stringify({ server: { url: legacyUrl } }));
    const { ctx, stdout } = coreContext(t, {
      env: { HOME: home, OPENVIKING_HOME: home, OPENVIKING_CLI_CONFIG_FILE: file, OPENVIKING_CONFIG_FILE: legacy },
      menu: () => 0,
    });
    const conn = await gatherCredentials(ctx, ctx.options);
    await checkServer(ctx, conn, { get: () => { throw new Error("Unexpected probe"); } });
    ctx.confirm();
    writeOvcli(ctx, conn);
    assert.match(stdout(), /no explicit server URL/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), previous);
  }
});

test("a connection change with no new key cannot activate a key from a legacy server", async (t) => {
  const home = makeTempHome(t);
  const file = join(home, "ovcli.conf");
  const legacy = join(home, "ov.conf");
  const previous = { url: "https://previous.example/openviking" };
  writeFileSync(file, JSON.stringify(previous));
  writeFileSync(legacy, JSON.stringify({ server: { url: previous.url }, codex: { apiKey: "legacy-key" } }));
  const result = await jsonMergeOvcli(t, file, ["https://byteplus.example/openviking", "", "", ""], { OPENVIKING_CONFIG_FILE: legacy });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /could reuse a key from another server/);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), previous);
});

test("legacy endpoint normalization preserves the runtime credential boundary", async (t) => {
  for (const [server, expectedUrl, allowed] of [
    [{ port: 0 }, "http://127.0.0.1:0", false],
    [{ port: "0" }, "http://127.0.0.1:0", false],
    [{ port: null }, "http://127.0.0.1:0", false],
    [{ host: " 0.0.0.0 ", port: "1933.9" }, "http://127.0.0.1:1933", true],
    [{ host: "", port: "invalid" }, "http://127.0.0.1:1933", true],
    [{ url: " http://127.0.0.1:1933/ " }, "http://127.0.0.1:1933", true],
  ]) {
    const home = makeTempHome(t);
    const file = join(home, "ovcli.conf");
    const legacy = join(home, "ov.conf");
    const previous = { timeout: 4 };
    const legacyConfig = { server: { ...server, root_api_key: "legacy-root-key" } };
    const env = { HOME: home, OPENVIKING_CONFIG_FILE: legacy };
    writeFileSync(file, JSON.stringify(previous));
    writeFileSync(legacy, JSON.stringify(legacyConfig));
    const connection = resolveConnection("claude", {
      env, rootKeyFallback: true,
      files: { cliFile: previous, ovFile: legacyConfig, cliPath: file, ovPath: legacy },
    });
    assert.equal(connection.baseUrl, expectedUrl);
    assert.equal(connection.apiKey, "legacy-root-key");
    const result = await jsonMergeOvcli(t, file, ["http://127.0.0.1:1933", "", "", ""], {
      ...env,
      OPENVIKING_URL: undefined, OPENVIKING_BASE_URL: undefined,
      OPENVIKING_API_KEY: undefined, OPENVIKING_BEARER_TOKEN: undefined,
    });
    if (allowed) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(readFileSync(file, "utf8")).url, expectedUrl);
    } else {
      assert.notEqual(result.status, 0, JSON.stringify(server));
      assert.match(result.stderr, /could reuse a key from another server/);
      assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), previous);
    }
  }
});

test("legacy config path normalization cannot hide a key from the installer guard", async (t) => {
  for (const pathKind of ["absolute", "tilde", "blank"]) {
    const home = makeTempHome(t);
    const file = join(home, "ovcli.conf");
    const directory = join(home, ".openviking");
    const legacy = join(directory, "ov.conf");
    mkdirSync(directory);
    const previous = { timeout: 4 };
    writeFileSync(file, JSON.stringify(previous));
    writeFileSync(legacy, JSON.stringify({
      server: { url: "https://previous.example/openviking", root_api_key: "legacy-root-key" },
    }));
    const path = {
      absolute: ` ${legacy} `,
      tilde: " ~/.openviking/ov.conf ",
      blank: "   ",
    }[pathKind];
    const result = await jsonMergeOvcli(t, file, ["https://byteplus.example/openviking", "", "", ""], {
      HOME: home, OPENVIKING_CONFIG_FILE: path,
      OPENVIKING_URL: undefined, OPENVIKING_BASE_URL: undefined,
      OPENVIKING_API_KEY: undefined, OPENVIKING_BEARER_TOKEN: undefined,
    });
    assert.notEqual(result.status, 0, pathKind);
    assert.match(result.stderr, /could reuse a key from another server/);
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), previous);
    const runtimeEnv = preludeEnv({ HOME: home });
    for (const key of Object.keys(runtimeEnv)) {
      if (key.startsWith("OPENVIKING_")) delete runtimeEnv[key];
    }
    runtimeEnv.OPENVIKING_CONFIG_FILE = path;
    runtimeEnv.OPENVIKING_CLI_CONFIG_FILE = file;
    const runtime = spawnSync(process.execPath, ["--input-type=module", "--eval", `
import { resolveConnection } from ${JSON.stringify(new URL("../agent-hook-plugin/lib/credentials.mjs", import.meta.url).href)};
const connection = resolveConnection("agent-plugins", { rootKeyFallback: true });
console.log(JSON.stringify({ baseUrl: connection.baseUrl, hasExpectedKey: connection.apiKey === "legacy-root-key" }));
`], { env: runtimeEnv, encoding: "utf8", timeout: 10_000 });
    assert.equal(runtime.status, 0, runtime.stderr);
    assert.deepEqual(JSON.parse(runtime.stdout), {
      baseUrl: "https://previous.example/openviking", hasExpectedKey: true,
    });
  }
});
