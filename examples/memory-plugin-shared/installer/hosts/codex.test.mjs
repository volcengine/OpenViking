import assert from "node:assert/strict";
import test from "node:test";

import codex, { codexConfigEdit, ensureCodexConfigText } from "./codex.mjs";
import { WIN_HOME, selection, win32Ctx } from "./support.test.mjs";

const ID = "openviking-memory@openviking";
const GIT_URL = "https://docs.openviking.ai/dl/plugins/memory-plugins.git";
const APP_EXE = `${WIN_HOME}\\AppData\\Local\\OpenAI\\Codex\\bin\\26.1203.1\\codex.exe`;
const CODEX_HOME = `${WIN_HOME}\\.codex`;

// The bash installer appended a second header when the existing one carried a comment.
test("config.toml: a table header with a trailing comment is reused, not duplicated", () => {
  const existing = `[features] # mine\nfoo = true\n\n[plugins."${ID}"] # mine\nenabled = false\n`;
  assert.equal(ensureCodexConfigText(existing, ID), `[features] # mine\nfoo = true\n\nplugin_hooks = true\n[plugins."${ID}"] # mine\nenabled = true\n`);
});

// Codex on Windows may keep config.toml in CRLF; the added lines ended in LF.
test("config.toml: lines added to a CRLF file end in CRLF; an LF file keeps LF", () => {
  const crlf = '[marketplaces.x]\r\nsource_type = "local"\r\n\r\n[features]\r\nfoo = true\r\n';
  const edited = ensureCodexConfigText(crlf, ID);
  assert.equal(edited, `[marketplaces.x]\r\nsource_type = "local"\r\n\r\n[features]\r\nfoo = true\r\n\r\nplugin_hooks = true\r\n[plugins."${ID}"]\r\nenabled = true\r\n`);
  assert.doesNotMatch(edited, /[^\r]\n/u);
  assert.equal(ensureCodexConfigText(edited, ID), edited, "a re-run changes nothing");
  assert.doesNotMatch(ensureCodexConfigText(crlf.replaceAll("\r\n", "\n"), ID), /\r/u);
});

/** Every [table] header once, however it is spelled: TOML refuses a table defined twice. A test helper, not a parser. */
function assertNoTableTwice(text) {
  const names = text.split(/\r?\n/u).map((line) => /^\s*\[([^[\]]+)\]\s*(?:#.*)?$/u.exec(line)?.[1]).filter(Boolean)
    .map((name) => name.split(".").map((key) => key.trim().replace(/^(["'])(.*)\1$/u, "$2")).join("."));
  assert.equal(new Set(names).size, names.length, text);
}

// Each of these appended a second [features] or [plugins."..."] table, and Codex could no longer read its config.
test("config.toml: a spaced or single-quoted header is the same table; dotted keys and inline tables are left to the user", () => {
  const spaced = `[ features ]\nfoo = true\n\n[plugins.'${ID}']\nenabled = false\n`;
  const edited = ensureCodexConfigText(spaced, ID);
  assert.equal(edited, `[ features ]\nfoo = true\n\nplugin_hooks = true\n[plugins.'${ID}']\nenabled = true\n`);
  assertNoTableTwice(edited);

  for (const text of [
    `model = "o3"\nfeatures.web_search = true\n`,
    `features = { web_search = true }\n`,
    `[plugins]\n"${ID}" = { enabled = false }\n`,
  ]) {
    const result = codexConfigEdit(text, ID);
    assert.equal(result.text, text, "left unchanged");
    assert.ok(result.manual.length > 0, text);
    assert.ok(result.manual.every((line) => [`plugins."${ID}".enabled = true`, "features.plugin_hooks = true"].includes(line)), result.manual.join("\n"));
  }
  assert.deepEqual(codexConfigEdit("features.web_search = true\n", ID).manual, ["features.plugin_hooks = true"]);

  // Already set the user's way: nothing to add there, and no second table.
  const done = codexConfigEdit("features.plugin_hooks = true\n", ID);
  assert.deepEqual(done.manual, []);
  assert.equal(done.text, `features.plugin_hooks = true\n\n[plugins."${ID}"]\nenabled = true\n`);
  assertNoTableTwice(done.text);
  for (const text of ["", "[features] # mine\nfoo = true\n", `[marketplaces.x]\nsource_type = "local"\n[[profiles]]\nname = "a"\n`]) {
    assertNoTableTwice(ensureCodexConfigText(text, ID));
  }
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
      editText(file, edit, opts = {}) {
        const before = files.get(file);
        if (opts.backup && before !== undefined) files.set(`${file}.bak`, before);
        files.set(file, edit(before ?? null));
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
    const app = `& '${APP_EXE.replace(/'/gu, "''")}'`;
    assert.equal(next.uninstall, `${app} plugin remove ${ID}; ${app} plugin marketplace remove openviking`);
  }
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
  assert.match(files.get(`${CODEX_HOME}\\config.toml.bak`), /^\[marketplaces\.openviking-plugins-local\]\r\n/u, "the old config.toml stays as config.toml.bak");
  const toml = files.get(`${CODEX_HOME}\\config.toml`);
  assert.match(toml, /\[marketplaces\.openviking-plugins-local\]\r\nsource_type = "local"\r\n/u);
  assert.equal(ensureCodexConfigText(toml, ID), toml, "a re-run changes nothing");
});

test("win32 Codex app: a config.toml that defines [features] with dotted keys is left as it was, with the line to add", async () => {
  const before = 'model = "o3"\nfeatures.web_search = true\n';
  const run = codexApp({ files: new Map([[`${CODEX_HOME}\\config.toml`, before]]) });
  assert.deepEqual(await codex.install(run.ctx, run.sel), { status: "done" });
  assert.equal(run.files.get(`${CODEX_HOME}\\config.toml`), before);
  assert.equal(run.files.has(`${CODEX_HOME}\\config.toml.bak`), false);
  assert.equal(run.ctx.records.notDone.length, 1);
  assert.match(run.ctx.records.notDone[0], /already defines these settings' tables with dotted keys or an inline table, so it was left unchanged\. Add them yourself, next to the existing definition: features\.plugin_hooks = true$/u);
});
