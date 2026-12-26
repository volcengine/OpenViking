import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import codex, { ensureCodexConfigText } from "./codex.mjs";
import { WIN_HOME, linuxCtx, selection, win32Ctx } from "./support.test.mjs";

const ID = "openviking-memory@openviking";
const GIT_URL = "https://docs.openviking.ai/dl/plugins/memory-plugins.git";
const APP_EXE = `${WIN_HOME}\\AppData\\Local\\OpenAI\\Codex\\bin\\26.1203.1\\codex.exe`;
const CODEX_HOME = `${WIN_HOME}\\.codex`;

// The bash installer appended a second header when the existing one carried a comment.
test("config.toml: a table header with a trailing comment is reused, not duplicated", () => {
  const existing = `[features] # mine\nfoo = true\n\n[plugins."${ID}"] # mine\nenabled = false\n`;
  assert.equal(ensureCodexConfigText(existing, ID), `[features] # mine\nfoo = true\n\nplugin_hooks = true\n[plugins."${ID}"] # mine\nenabled = true\n`);
});

/** A win32 Codex app (no git, no codex on PATH) whose file writes stay in `files`. */
function codexApp({ listed = "[]", files = new Map(), confirmed = true } = {}) {
  const older = `${WIN_HOME}\\AppData\\Local\\OpenAI\\Codex\\bin\\26.1101.0\\codex.exe`;
  const removed = [];
  const { ctx, calls } = win32Ctx({
    files: [APP_EXE, older], state: { codexGitUrl: GIT_URL }, confirmed,
    respond: ({ args }) => ({ stdout: args.includes("--json") ? listed : "" }),
    extra: {
      readText: (file) => files.get(file) ?? null,
      readJson: (file) => (files.has(file) ? JSON.parse(files.get(file)) : {}),
      // As ctx.editText: unchanged text writes nothing; a changed file is first copied to `.bak.<style>`.
      editText(file, edit, opts = {}) {
        const before = files.get(file) ?? null;
        const after = edit(before);
        if (after === before) return false;
        if (opts.backup && before !== null) files.set(`${file}.bak.${opts.backup}`, before);
        files.set(file, after);
        return true;
      },
      editJson(file, edit, opts = {}) {
        const before = files.get(file);
        if (opts.backup && before !== undefined) files.set(`${file}.bak`, before);
        const value = JSON.parse(before ?? "{}");
        files.set(file, `${JSON.stringify(edit(value) ?? value, null, 2)}\n`);
        return true;
      },
      remove: (target) => removed.push(target),
    },
  });
  const argv = () => ctx.records.calls.map((call) => call.argv.slice(1).join(" "));
  return { ctx, calls, files, removed, argv, sel: selection(ctx.platform, "codex", { bin: "codex" }) };
}

test("win32 Codex app without git: newest codex.exe, the bundle directory, the same directory however Windows spells it", async () => {
  const bundle = `${WIN_HOME}\\.openviking\\memory-plugin-marketplace`;
  for (const [source, same] of [[`\\\\?\\${bundle.toUpperCase().replaceAll("\\", "/")}/`, true], [`${WIN_HOME}\\.openviking\\other`, false]]) {
    const run = codexApp({ listed: JSON.stringify([{ name: "openviking", marketplaceSource: { source } }]) });
    assert.deepEqual(await codex.install(run.ctx, run.sel), { status: "done" });
    assert.ok(run.calls.every((call) => call.command === APP_EXE));
    assert.equal(run.argv().includes("plugin marketplace upgrade openviking"), same, source);
    assert.equal(run.argv().includes(`plugin marketplace add ${bundle}`), !same, source);
    assert.equal(run.files.get(`${CODEX_HOME}\\config.toml`), ensureCodexConfigText("", ID));
    const next = codex.nextSteps(run.ctx, run.sel);
    assert.equal(next.updates, "re-run this installer");
  }
});

test("win32 Codex app: a config.toml the install changes keeps a dated backup, a re-run that changes nothing writes none", async () => {
  const config = `${CODEX_HOME}\\config.toml`;
  const run = codexApp({ files: new Map([[config, "[features]\nfoo = true\n"]]) });
  assert.deepEqual(await codex.install(run.ctx, run.sel), { status: "done" });
  assert.equal(run.files.get(`${config}.bak.stamp`), "[features]\nfoo = true\n");
  run.files.delete(`${config}.bak.stamp`);
  assert.deepEqual(await codex.install(run.ctx, run.sel), { status: "done" });
  assert.equal(run.files.has(`${config}.bak.stamp`), false);
});

test("win32 over an OpenViking Helper install: its marketplace and hooks go, foreign hooks and CRLF tables stay", async () => {
  const helper = { type: "command", command: 'node "C:/Users/Jane Doe/.openviking/openviking-repo/examples/codex-memory-plugin/scripts/auto-recall.mjs"' };
  const foreign = { matcher: "Bash", hooks: [{ type: "command", command: "my-guard" }] };
  const helperHooks = { hooks: { UserPromptSubmit: [{ hooks: [helper] }], Stop: [foreign] } };
  const files = new Map([
    [`${CODEX_HOME}\\config.toml`, '[marketplaces.openviking-plugins-local]\r\nsource_type = "local"\r\n\r\n[plugins."openviking-memory@openviking-plugins-local"]\r\nenabled = true\r\n'],
    [`${CODEX_HOME}\\hooks.json`, JSON.stringify(helperHooks)],
  ]);
  const run = codexApp({ files, confirmed: false });
  await codex.plan(run.ctx, run.sel);
  assert.deepEqual(run.ctx.records.plan[1].paths, [`${CODEX_HOME}\\hooks.json`]);
  run.ctx.confirm();
  assert.deepEqual(await codex.install(run.ctx, run.sel), { status: "done" });
  assert.deepEqual(run.argv().slice(0, 3), [
    "plugin remove openviking-memory@openviking-plugins-local",
    "plugin uninstall openviking-memory@openviking-plugins-local",
    "plugin marketplace remove openviking-plugins-local",
  ]);
  assert.deepEqual(run.removed, [`${CODEX_HOME}\\openviking-plugins-local-marketplace`, `${CODEX_HOME}\\plugins\\cache\\openviking-plugins-local`]);
  assert.deepEqual(JSON.parse(files.get(`${CODEX_HOME}\\hooks.json`)), { hooks: { Stop: [foreign] } });
  assert.deepEqual(JSON.parse(files.get(`${CODEX_HOME}\\hooks.json.bak`)), helperHooks);
  const toml = files.get(`${CODEX_HOME}\\config.toml`);
  assert.match(toml, /\[marketplaces\.openviking-plugins-local\]\r\nsource_type = "local"\r\n/u);
  assert.equal(ensureCodexConfigText(toml, ID), toml, "a re-run changes nothing");
});

test("validate: codex lists only our marketplace, trae-cli has no --marketplace", async () => {
  const { ctx } = codexApp();
  for (const [bin, expected] of [["codex", "plugin list --marketplace openviking"], ["trae-cli", "plugin list"]]) {
    const seen = [];
    const runCli = async (_bin, args) => { seen.push(args.join(" ")); return { status: 0, stdout: `${ID}  installed, enabled\n` }; };
    const result = await codex.validate({ ...ctx, hasCli: () => true, runCli }, selection(ctx.platform, "codex", { bin }));
    assert.deepEqual(seen, [expected]);
    assert.deepEqual(result, { level: "ok", agentFatal: false, problems: [] });
  }
});

const PLUGIN_TABLES = `[marketplaces.openviking]\nsource_type = "git"\n\n[plugins."${ID}"]\nenabled = true\n`;
// What Codex itself records once the user trusts a hook; it outlives the plugin.
const TRUST = `[features]\nplugin_hooks = true\n\n[hooks.state."${ID}:hosts/codex/hooks.json:stop:0:0"]\ntrusted_hash = "sha256:aa"\n`;

test("uninstall: codex is asked for both removals; the hook trust records it keeps are not an installed plugin", async () => {
  const config = `${CODEX_HOME}\\config.toml`;
  const run = codexApp({ files: new Map([[config, `${TRUST}\n${PLUGIN_TABLES}`]]) });
  const { runCli } = run.ctx;
  assert.equal(await codex.installed(run.ctx, run.sel), true);
  const app = `& '${APP_EXE.replace(/'/gu, "''")}'`;
  assert.deepEqual(await codex.uninstall(run.ctx, run.sel), {
    status: "failed", manual: `${app} plugin remove ${ID}; ${app} plugin marketplace remove openviking`,
  });
  run.ctx.runCli = async (bin, args, opts) => {
    if (args[1] === "marketplace") run.files.set(config, TRUST);
    return runCli(bin, args, opts);
  };
  assert.deepEqual(await codex.uninstall(run.ctx, run.sel), { status: "done" });
  assert.ok(run.argv().includes(`plugin remove ${ID}`) && run.argv().includes("plugin marketplace remove openviking"));
  assert.equal(run.files.get(config), TRUST);
  assert.equal(await codex.installed(run.ctx, run.sel), false);
  assert.deepEqual(await codex.uninstall(run.ctx, run.sel), { status: "skipped" });
});

test("uninstall: TraeCode CLI loses its plugin and the hooks of an earlier installer; without the CLI only the hooks",
  { skip: process.platform === "win32" && "the POSIX branch over a Windows file system" }, async (t) => {
    for (const hasCli of [true, false]) {
      const { ctx, home } = linuxCtx(t);
      const toml = path.join(home, ".trae", "traecli.toml");
      const integration = ctx.paths.integration("trae-cli");
      fs.mkdirSync(path.dirname(toml), { recursive: true });
      fs.mkdirSync(integration, { recursive: true });
      const own = `[profiles.mine] # own\nmodel = "m"\n\n[[skills.config]]\npath = "p"\n`;
      fs.writeFileSync(toml, `model = "x"\n\n[mcp_servers."openviking-memory"]\ncommand = "node"\n\n${own}\n${PLUGIN_TABLES}`);
      ctx.hasCli = () => hasCli;
      ctx.runCli = async (bin, args) => {
        if (args.join(" ") === `plugin uninstall ${ID}`) fs.writeFileSync(toml, fs.readFileSync(toml, "utf8").replace(PLUGIN_TABLES, ""));
        return { status: 0, stdout: "", stderr: "" };
      };
      const sel = selection(ctx.platform, "codex", { bin: "trae-cli", publicId: "trae-cli" });
      await codex.planUninstall(ctx, sel);
      const commands = [`trae-cli plugin uninstall ${ID}`, "trae-cli plugin marketplace remove openviking"];
      assert.deepEqual(ctx.records.plan.map((entry) => [entry.paths, entry.commands]), [[[toml], []], [[integration], commands]]);
      assert.deepEqual(await codex.uninstall(ctx, sel), hasCli ? { status: "done" } : { status: "failed", manual: commands.join(" && ") });
      assert.equal(fs.readFileSync(toml, "utf8"), `model = "x"\n\n${own}${hasCli ? "" : `\n${PLUGIN_TABLES}`}`);
      assert.equal(fs.existsSync(integration), false);
    }
  });
