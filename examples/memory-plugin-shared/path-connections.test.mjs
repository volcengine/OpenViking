import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildProxyConnection, resolveConnection } from "../agent-hook-plugin/lib/credentials.mjs";
import { buildPluginConfig } from "../agent-hook-plugin/lib/plugin-config.mjs";
import { credentialSources } from "../agent-hook-plugin/lib/doctor-core.mjs";
import { historySessionFor } from "../agent-hook-plugin/servers/mcp-proxy.mjs";
import { writeCredentialFiles } from "./testing/support.mjs";
import { rm } from "node:fs/promises";

async function fixture(run) {
  const files = await writeCredentialFiles("ov-path-connections-", { ovcli: {} });
  const work = join(files.dir, "work");
  const personal = join(files.dir, "personal");
  mkdirSync(work);
  mkdirSync(personal);
  const config = {
    url: "https://personal.invalid", api_key: "personal-key", account: "personal", user: "me",
    connections: [{ path: work, url: "https://work.invalid", api_key: "work-key", account: "work" }],
  };
  files.env.OPENVIKING_PENDING_DIR = join(files.dir, "pending");
  const write = () => writeFileSync(files.cliPath, JSON.stringify(config));
  write();
  try { await run({ ...files, work, personal, config, write }); }
  finally { await rm(files.dir, { recursive: true, force: true }); }
}

test("longest directory match overrides only supplied connection fields", async () => {
  await fixture(({ env, work, personal, config, write }) => {
    config.connections.push({ path: join(work, "client"), account: "client" });
    write();
    const get = (cwd) => resolveConnection("codex", { env, cwd });
    const nested = get(join(work, "client", "repo"));
    assert.equal(nested.account, "client");
    // Missing fields inherit from the top level, not another matching entry.
    assert.equal(nested.apiKey, "personal-key");
    assert.equal(nested.baseUrl, "https://personal.invalid");
    assert.equal(nested.user, "me");
    assert.equal(get(work).apiKey, "work-key");
    assert.equal(get(join(work, "repo")).account, "work");
    assert.equal(get(`${work}-other`).account, "personal");
    assert.equal(get(personal).account, "personal");
  });
});

test("home paths, path normalization, and Windows case are supported", async () => {
  await fixture(({ env, config, write }) => {
    config.connections = [{ path: "~/work/../work/", account: "work" }];
    write();
    const cwd = join(homedir(), "work", "repo");
    assert.equal(resolveConnection("codex", { env, cwd }).account, "work");
    if (process.platform === "win32") {
      assert.equal(resolveConnection("codex", { env, cwd: cwd.toUpperCase() }).account, "work");
    }
  });
});

test("environment and host overrides keep their precedence over path connections", async () => {
  await fixture(({ env, work }) => {
    const overrides = { ...env, OPENVIKING_API_KEY: "env-key", OPENVIKING_ACCOUNT: "env-account" };
    const get = (options = {}) => resolveConnection("codex", { cwd: work, env: overrides, ...options });
    assert.equal(get().apiKey, "env-key");
    assert.equal(get().account, "env-account");
    assert.equal(get().baseUrl, "https://work.invalid");
    assert.equal(get({ hostInput: { apiKey: "host-key", account: "host-account" } }).apiKey, "host-key");
    assert.equal(get({ hostInput: { account: "host-account" } }).account, "host-account");
    assert.equal(get({ env: { ...overrides, OPENVIKING_CREDENTIAL_SOURCE: "cli" } }).apiKey, "work-key");
    const environmentOnly = get({ env: { ...overrides, OPENVIKING_CREDENTIAL_SOURCE: "env" } });
    assert.equal(environmentOnly.apiKey, "env-key");
    assert.equal(environmentOnly.baseUrl, "http://127.0.0.1:1933");
    assert.equal(environmentOnly.connectionPath, "");
  });
});

test("each session pins its first selection across hooks, cwd changes and new entries", async () => {
  await fixture(({ env, work, personal, config, write }) => {
    const get = (cwd, sessionId, harness = "codex") => buildPluginConfig(harness, { env, cwd, sessionId });
    assert.equal(get(work, "work-session").account, "work");
    assert.equal(get(personal, "work-session").account, "work");
    assert.equal(get(personal, "personal-session").account, "personal");
    assert.equal(get(work, "personal-session").account, "personal");
    assert.equal(get(personal, "work-session", "claude-code").account, "personal");
    config.connections.push({ path: join(work, "repo"), account: "new-client" });
    config.connections[0].api_key = "rotated-work-key";
    write();
    assert.equal(get(join(work, "repo"), "work-session").account, "work");
    assert.equal(get(personal, "work-session").apiKey, "rotated-work-key");
    assert.equal(get(join(work, "repo"), "new-session").account, "new-client");
    const stateDir = join(env.OPENVIKING_HOME, "connection-state");
    for (const filename of readdirSync(stateDir)) {
      const raw = readFileSync(join(stateDir, filename), "utf8");
      assert.doesNotMatch(raw, /personal-key|work-key|rotated-work-key/);
    }
  });
});

test("removing a selected entry fails instead of sending the session to the default tenant", async () => {
  await fixture(({ env, work, personal, config, write }) => {
    resolveConnection("codex", { env, cwd: work, sessionId: "pinned" });
    config.connections = [{ path: personal, account: "other" }];
    write();
    assert.throws(() => resolveConnection("codex", { env, cwd: personal, sessionId: "pinned" }), /removed/);
    config.connections = [];
    write();
    assert.throws(() => resolveConnection("codex", { env, cwd: personal, sessionId: "pinned" }), /removed/);
  });
});

test("editing a pinned route cannot switch an active session's server or identity", async () => {
  await fixture(({ env, work, config, write }) => {
    resolveConnection("codex", { env, cwd: work, sessionId: "pinned" });
    config.connections[0].account = "different-account";
    write();
    assert.throws(() => resolveConnection("codex", { env, cwd: work, sessionId: "pinned" }), /identity changed/);
    assert.equal(resolveConnection("codex", { env, cwd: work, sessionId: "new" }).account, "different-account");
  });
});

test("relative or malformed entries are rejected without exposing credential values", async () => {
  await fixture(({ env, work, config, write }) => {
    for (const entry of [{ path: "relative", api_key: "private-value" }, { path: work, api_key: 42 }, null]) {
      config.connections = [entry];
      write();
      assert.throws(() => resolveConnection("codex", { env, cwd: work }), (error) => {
        assert.doesNotMatch(error.message, /private-value/);
        return /connections/.test(error.message);
      });
    }
    config.connections = [{ path: work }, { path: join(work, ".") }];
    write();
    assert.throws(() => resolveConnection("codex", { env, cwd: work }), /unique/);
  });
});

test("workspace files cannot supply connection entries, and a proxy uses its supplied launch directory", async () => {
  await fixture(({ env, work, personal }) => {
    mkdirSync(join(work, ".openviking"));
    writeFileSync(join(work, ".openviking", "config.json"), JSON.stringify({
      version: 1, connections: [{ path: work, api_key: "repo-key", account: "repo-account" }],
    }));
    assert.equal(buildPluginConfig("codex", { env, cwd: work }).account, "work");
    assert.equal(buildProxyConnection("agent-plugins", { env, cwd: work }).apiKey, "work-key");
    assert.equal(buildProxyConnection("agent-plugins", { env, cwd: personal }).apiKey, "personal-key");
  });
});

test("doctor identifies the selected entry without exposing its key", async () => {
  await fixture(({ env, work, config, cliPath }) => {
    const cfg = buildPluginConfig("codex", { env, cwd: work });
    const sources = credentialSources(cfg, { ok: true, path: cliPath, data: config }, { ok: false, path: "" });
    assert.match(sources.apiKey, /connections\[/);
    assert.match(sources.account, /connections\[/);
    assert.doesNotMatch(JSON.stringify(sources), /work-key|personal-key/);
  });
});

test("implicit MCP history uses a bound session only on the outgoing connection", async () => {
  await fixture(({ env, work, personal }) => {
    const host = { id: "codex", sessionPrefix: "codex-", mcpSession: (meta) => meta.sessionId };
    const fill = historySessionFor(host, env);
    const workScope = resolveConnection("codex", { env, cwd: work, sessionId: "work" }).connectionScope;
    const personalScope = resolveConnection("codex", { env, cwd: personal, sessionId: "personal" }).connectionScope;
    assert.equal(fill({ _meta: { sessionId: "work" } }, { connectionScope: workScope }), "codex-work");
    assert.equal(fill({ _meta: { sessionId: "work" } }, { connectionScope: personalScope }), "");
    assert.equal(fill({ _meta: { sessionId: "unbound" } }, { connectionScope: personalScope }), "");
  });
});

test("changing a key that supplies the tenant requires a new session", async () => {
  await fixture(({ env, work, config, write }) => {
    const options = { env: { ...env, OPENVIKING_AUTH_MODE: "api_key" }, cwd: work, sessionId: "key-tenant" };
    resolveConnection("codex", options);
    config.connections[0].api_key = "another-tenant-key";
    write();
    assert.throws(() => resolveConnection("codex", options), /identity changed/);
  });
});

test("a trusted binding written on the original branch resumes on its recorded tenant", async () => {
  await fixture(({ env, work, personal, cliPath }) => {
    const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
    const dir = join(env.OPENVIKING_HOME, "connection-state");
    mkdirSync(dir, { recursive: true });
    const sessionId = "existing";
    writeFileSync(join(dir, `${digest(["codex", cliPath, sessionId])}.json`), JSON.stringify({
      version: 1,
      path: process.platform === "win32" ? work.toLowerCase() : work,
      route: digest(["https://work.invalid", "work", "me"]),
    }));
    assert.equal(resolveConnection("codex", { env, cwd: personal, sessionId }).account, "work");
    assert.equal(resolveConnection("codex", { env, cwd: personal, sessionId }).connectionCwd,
      process.platform === "win32" ? work.toLowerCase() : work);
  });
});
