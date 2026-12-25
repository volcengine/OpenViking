// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEERFLOW_BRIDGE_PATH,
  DEERFLOW_NOT_CONFIGURED,
  parseDeerflowModels,
  resolveDeerflowPython,
} from '../src/deerflow-runtime.mjs';
import { createDeerflowDriver } from '../src/runtime/drivers/deerflow.mjs';
import { SessionRuntime } from '../src/runtime/engine.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

const config = {
  deerflowBin: 'deerflow',
  deerflowPython: '/opt/deerflow/.venv/bin/python3',
  deerflowConfig: '',
  deerflowExtensionsConfig: '',
  deerflowSubagents: false,
  workspace: '/tmp/superagent-workspace',
  dataDir: '/tmp/superagent-data',
  connectors: [],
  actionSocketPath: '/tmp/superagent-data/actions.sock',
  actionMcpPath: '/release/packages/daemon/src/actions/mcp.mjs',
};

const HOST_EVENTS = [
  'modelWorking',
  'text',
  'thinking',
  'toolCalled',
  'toolEnded',
  'usage',
  'interactionDeclined',
  'settingsChanged',
  'openVikingLoaded',
  'contextCompacted', 'fatal',
];

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pending = (promise) => {
  promise.catch(() => {});
  return promise;
};

const PARAMS = { model: '', effort: '', systemPrompt: 'POLICY', authorityToken: 'token' };

// Model entries matching DeerFlowClient.list_models() output schema.
const MODELS = [
  {
    name: 'dola-seed-2.1-turbo',
    model: 'dola-seed-2.1-turbo-260628',
    display_name: 'Dola Seed 2.1 Turbo',
    supports_thinking: true,
    supports_reasoning_effort: true,
    reasoning: {
      thinking: 'enabled',
      effort: { values: ['minimal', 'low', 'medium', 'high'], default: 'medium', aliases: {} },
    },
  },
  {
    name: 'fast-plain',
    model: 'fast-plain-v1',
    display_name: 'Fast Plain',
    supports_thinking: false,
    supports_reasoning_effort: false,
    reasoning: { thinking: 'unsupported', effort: null },
  },
];

const ndjson = (message) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

function attachDriver(overrides = {}) {
  const seen = [];
  const host = Object.fromEntries(HOST_EVENTS.map((name) => [name, (value) => seen.push([name, value])]));
  const driver = createDeerflowDriver({
    config: { ...config, ...overrides },
    logger: quietLogger,
    host,
    timeouts: { startTimeoutMs: 1_000, controlTimeoutMs: 1_000 },
  });
  const written = [];
  driver.attach({ write: (text) => written.push(JSON.parse(text.trim())), trace: () => {} });
  const send = async (...messages) => {
    driver.receive(messages.map(ndjson).join(''));
    await settle();
  };
  const answered = new Set();
  const cli = {
    calls: (method) => written.filter((message) => message.method === method),
    reply: (id) => written.find((message) => message.id === id && message.method === undefined),
    next: async (method, result, error = null) => {
      await settle();
      const request = cli.calls(method).find((call) => !answered.has(call.id));
      assert.ok(request, `no ${method} call`);
      answered.add(request.id);
      await send(error ? { id: request.id, error } : { id: request.id, result });
      return request;
    },
    event: (type, data = {}, sessionId = 'df-ses-1') => ({
      method: 'deerflow.event',
      params: { sessionId, event: { type, data } },
    }),
    send,
  };
  const turn = {
    acknowledged: () => seen.push(['acknowledged']),
    ended: (outcome) => seen.push(['ended', outcome]),
  };
  const steer = (name) => ({
    taken: () => seen.push([`${name} taken`]),
    dropped: (error) => seen.push([`${name} dropped`, error.message]),
  });
  return { driver, cli, seen, turn, steer };
}

async function openSession() {
  const env = attachDriver();
  const connected = env.driver.connect();
  await env.cli.next('deerflow.initialize', {
    protocolVersion: 1,
    deerflowVersion: '2.3.0',
    configured: true,
    models: MODELS,
    defaultModel: 'dola-seed-2.1-turbo',
  });
  await connected;
  const opened = env.driver.open(PARAMS);
  await env.cli.next('deerflow.session.open', {
    sessionId: 'df-ses-1',
    model: 'dola-seed-2.1-turbo',
    effort: '',
    models: MODELS,
    defaultModel: 'dola-seed-2.1-turbo',
  });
  await opened;
  return env;
}

describe('DeerFlow runtime helpers: Python resolution and model parsing', () => {
  it('resolves Python from explicit env, CLI shebang, or sibling binary', (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-deerflow-bin-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const venvBin = path.join(dir, 'venv', 'bin');
    fs.mkdirSync(venvBin, { recursive: true });
    const py = path.join(venvBin, 'python3');
    const cli = path.join(venvBin, 'deerflow');
    fs.writeFileSync(py, '#!/bin/sh\n', { mode: 0o755 });
    fs.writeFileSync(cli, `#!${py}\nfrom deerflow.tui.cli import main\n`, { mode: 0o755 });

    assert.equal(resolveDeerflowPython({ deerflowPython: py }, {}), py);
    assert.equal(resolveDeerflowPython({ deerflowBin: cli }, {}), py);
    assert.equal(resolveDeerflowPython({}, { PATH: venvBin }), py);
    assert.equal(resolveDeerflowPython({}, { PATH: path.join(dir, 'empty') }), '');
  });

  it('parses DeerFlow list_models() entries with reasoning effort contracts', () => {
    assert.deepEqual(parseDeerflowModels(MODELS, '', 'dola-seed-2.1-turbo'), [
      {
        id: 'dola-seed-2.1-turbo',
        displayName: 'Dola Seed 2.1 Turbo',
        resolvedModel: 'dola-seed-2.1-turbo-260628',
        isDefault: true,
        effortsKnown: true,
        efforts: ['minimal', 'low', 'medium', 'high'],
        defaultEffort: 'medium',
      },
      {
        id: 'fast-plain',
        displayName: 'Fast Plain',
        resolvedModel: 'fast-plain-v1',
        effortsKnown: true,
        efforts: [],
      },
    ]);
  });
});

describe('DeerFlow driver: handshake, sessions, models and settings', () => {
  it('connects to protocol >= 1, rejects unconfigured DeerFlow as kind auth, and reports OV leaks', async () => {
    const ok = attachDriver();
    const c1 = ok.driver.connect();
    await ok.cli.next('deerflow.initialize', {
      protocolVersion: 1,
      deerflowVersion: '2.3.0',
      configured: true,
      models: MODELS,
      defaultModel: 'dola-seed-2.1-turbo',
      openVikingLeaks: ['mcp:openviking'],
    });
    assert.deepEqual(await c1, { version: 'deerflow 2.3.0 (protocol 1)', steer: true });
    assert.deepEqual(ok.seen, [['openVikingLoaded', ['mcp:openviking']]]);

    const unconfigured = attachDriver();
    const c2 = pending(unconfigured.driver.connect());
    await unconfigured.cli.next('deerflow.initialize', {
      protocolVersion: 1,
      deerflowVersion: '2.3.0',
      configured: false,
      models: [],
    });
    await assert.rejects(c2, { kind: 'auth', code: DEERFLOW_NOT_CONFIGURED });

    const missingCfg = attachDriver();
    const c3 = pending(missingCfg.driver.connect());
    await missingCfg.cli.next('deerflow.initialize', null, {
      code: -32001,
      message: 'DeerFlow config.yaml not found',
    });
    await assert.rejects(c3, { kind: 'auth', code: DEERFLOW_NOT_CONFIGURED });
  });

  it('opens an unattended session, resumes empty vs non-empty transcripts, and rejects unknown models', async () => {
    const { driver, cli } = attachDriver();
    const c = driver.connect();
    await cli.next('deerflow.initialize', {
      protocolVersion: 1, deerflowVersion: '2.3.0', configured: true, models: MODELS, defaultModel: 'dola-seed-2.1-turbo',
    });
    await c;

    const opened = driver.open({ ...PARAMS, model: 'dola-seed-2.1-turbo', effort: 'high' });
    const req = await cli.next('deerflow.session.open', {
      sessionId: 'df-ses-1',
      model: 'dola-seed-2.1-turbo',
      effort: 'high',
      models: MODELS,
      defaultModel: 'dola-seed-2.1-turbo',
    });
    assert.deepEqual(req.params, { systemPrompt: 'POLICY', model: 'dola-seed-2.1-turbo', effort: 'high' });
    const session = await opened;
    assert.equal(session.sessionId, 'df-ses-1');
    assert.equal(session.model, 'dola-seed-2.1-turbo');
    assert.equal(session.effort, 'high');
    assert.equal(session.models.length, 2);

    await assert.rejects(driver.open({ ...PARAMS, model: 'nonexistent-model' }), { code: 'MODEL_UNAVAILABLE' });

    const resumedNonEmpty = driver.resume('df-ses-1', PARAMS);
    await cli.next('deerflow.session.resume', {
      sessionId: 'df-ses-1', model: 'dola-seed-2.1-turbo', effort: '', models: MODELS, empty: false,
    });
    assert.equal((await resumedNonEmpty).empty, false);

    const resumedEmpty = driver.resume('df-ses-2', PARAMS);
    await cli.next('deerflow.session.resume', {
      sessionId: 'df-ses-2', model: 'dola-seed-2.1-turbo', effort: '', models: MODELS, empty: true,
    });
    assert.equal((await resumedEmpty).empty, true);

    // Opening on an effortless model retries without effort and marks it effortless.
    const openedPlain = driver.open({ ...PARAMS, model: 'fast-plain', effort: 'low' });
    await cli.next('deerflow.session.open', null, {
      code: -32602,
      message: 'Model fast-plain does not support reasoning effort',
    });
    const retryOpenReq = await cli.next('deerflow.session.open', {
      sessionId: 'df-ses-3', model: 'fast-plain', effort: '', models: MODELS, defaultModel: 'dola-seed-2.1-turbo',
    });
    assert.equal(retryOpenReq.params.effort, '');
    const plainSession = await openedPlain;
    assert.equal(plainSession.effort, '');
    assert.deepEqual(plainSession.models.find((m) => m.id === 'fast-plain').efforts, []);
  });

  it('validates models on applySettings and marks models effortless on UNSUPPORTED_REASONING_EFFORT', async () => {
    const { driver, cli } = await openSession();

    const missing = pending(driver.applySettings({ model: 'missing-model', effort: '' }));
    await cli.next('deerflow.models.list', { models: MODELS, defaultModel: 'dola-seed-2.1-turbo' });
    await assert.rejects(missing, { code: 'MODEL_UNAVAILABLE' });
    assert.equal(cli.calls('deerflow.session.update').length, 0);

    const unsupportedEffort = driver.applySettings({ model: 'fast-plain', effort: 'high' });
    await cli.next('deerflow.session.update', null, {
      code: -32602,
      message: 'Model fast-plain does not support reasoning effort',
    });
    await cli.next('deerflow.session.update', {
      model: 'fast-plain', effort: '', models: MODELS, defaultModel: 'dola-seed-2.1-turbo',
    });
    const updated = await unsupportedEffort;
    assert.equal(updated.model, 'fast-plain');
    assert.equal(updated.effort, '');
    const fastPlain = updated.models.find((m) => m.id === 'fast-plain');
    assert.deepEqual({ effortsKnown: fastPlain.effortsKnown, efforts: fastPlain.efforts }, { effortsKnown: true, efforts: [] });
  });

  it('launches with isolated config.yaml and personal_agent stdio MCP server', (t) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-deerflow-launch-'));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const sourceCfg = path.join(tmp, 'source-config.yaml');
    const wsDir = path.join(tmp, 'ws');
    fs.mkdirSync(wsDir, { recursive: true });
    fs.writeFileSync(
      sourceCfg,
      'models:\n  - name: m1\nmemory:\n  enabled: true\n  manager_class: openviking\nsandbox:\n  use: deerflow.sandbox.local:LocalSandboxProvider\n',
    );
    const dir = path.join(tmp, 'proc');
    const { driver } = attachDriver({ deerflowConfig: sourceCfg, workspace: wsDir, dataDir: path.join(tmp, 'data') });
    const spec = driver.launch({ dir, resume: null, ...PARAMS });

    assert.equal(spec.command, '/opt/deerflow/.venv/bin/python3');
    assert.equal(path.basename(spec.args[0]), 'deerflow-bridge.py');
    const isolatedYaml = fs.readFileSync(spec.env.DEER_FLOW_CONFIG_PATH, 'utf8');
    assert.match(isolatedYaml, /enabled: false/);
    assert.match(isolatedYaml, /container_path: "\/mnt\/superagent-workspace"/);
    assert.match(isolatedYaml, /container_path: "\/mnt\/superagent-media"/);
    assert.doesNotMatch(isolatedYaml, /manager_class:\s*openviking/);
    assert.equal(fs.existsSync(spec.env.OV_SUPERAGENT_DEERFLOW_MEDIA_DIR), true);
    const isolatedExt = JSON.parse(fs.readFileSync(spec.env.DEER_FLOW_EXTENSIONS_CONFIG_PATH, 'utf8'));
    assert.equal(isolatedExt.mcpServers.personal_agent.type, 'stdio');
    assert.equal(isolatedExt.mcpServers.personal_agent.tool_name_prefix, false);
    assert.deepEqual(isolatedExt.mcpServers.personal_agent.args.slice(-2), ['--authority', 'token']);
    assert.equal(spec.env.OV_SUPERAGENT_DEERFLOW_MEDIA_DIR, path.join(tmp, 'data', 'tmp', 'media'));
  });

  it('bridge resolves recursion_limit, maps GraphRecursionError, and rewrites media paths', (t) => {
    const py = spawnSync('python3', ['--version'], { encoding: 'utf8' });
    if (py.status !== 0) {
      t.skip('python3 not available on PATH');
      return;
    }
    const script = [
      'import importlib.util, json, os, sys, tempfile',
      'from pathlib import Path',
      'from types import SimpleNamespace',
      'spec = importlib.util.spec_from_file_location("dfb", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules["dfb"] = mod',
      'spec.loader.exec_module(mod)',
      'uncapped = SimpleNamespace(_app_config=SimpleNamespace(max_recursion_limit=None))',
      'capped = SimpleNamespace(_app_config=SimpleNamespace(max_recursion_limit=600))',
      'assert mod._resolve_recursion_limit(uncapped, {}) == 1000',
      'assert mod._resolve_recursion_limit(uncapped, {"OV_SUPERAGENT_DEERFLOW_RECURSION_LIMIT": "1500"}) == 1500',
      'assert mod._resolve_recursion_limit(capped, {"OV_SUPERAGENT_DEERFLOW_RECURSION_LIMIT": "1500"}) == 600',
      'class GraphRecursionError(Exception): pass',
      'assert mod._extract_failure(GraphRecursionError("Recursion limit of 100 reached")) == {"code": "RECURSION_LIMIT"}',
      'with tempfile.TemporaryDirectory() as tmp:',
      '    media_dir = os.path.join(tmp, "media")',
      '    os.makedirs(media_dir)',
      '    inside = os.path.join(media_dir, "a.txt")',
      '    Path(inside).write_text("inside")',
      '    outside = os.path.join(tmp, "other.txt")',
      '    Path(outside).write_text("outside")',
      '    payload = json.dumps({"media": [{"path": inside}, {"path": outside}]})',
      '    out = json.loads(mod._rewrite_media_payload_text(payload, media_dir))',
      '    assert out["media"][0]["path"] == "/mnt/superagent-media/a.txt"',
      '    assert out["media"][1]["path"].startswith("/mnt/superagent-media/_staged/")',
      '    staged = Path(media_dir, "_staged", out["media"][1]["path"].split("/")[-1])',
      '    assert staged.read_text() == "outside"',
      '    plain = f"Attachments saved locally:\\n- file a.txt (6 bytes, text/plain): {inside}\\n- file other.txt (7 bytes, text/plain): {outside}"',
      '    rewritten_plain = mod._rewrite_media_payload_text(plain, media_dir)',
      '    assert "/mnt/superagent-media/a.txt" in rewritten_plain',
      '    assert "/mnt/superagent-media/_staged/" in rewritten_plain',
      '    assert outside not in rewritten_plain',
      '    ws_dir = os.path.join(tmp, "ws")',
      '    os.makedirs(ws_dir)',
      '    cmd = mod._translate_virtual_mounts_in_command("cat /mnt/superagent-media/a.txt && ls /mnt/superagent-workspace", ws_dir, media_dir)',
      '    assert os.path.realpath(media_dir) + "/a.txt" in cmd',
      '    assert os.path.realpath(ws_dir) in cmd',
      'assert mod._extract_tool_outcome("bash", SimpleNamespace(content="ok", status="success"), 0) == (False, 0)',
      'assert mod._extract_tool_outcome("bash", SimpleNamespace(content="Exit code 7\\nboom", status="success"), 7) == (True, 7)',
      'assert mod._extract_tool_outcome("bash", SimpleNamespace(content="Exit code 2\\nfail", status="success"), None) == (True, 2)',
      'assert mod._extract_tool_outcome("bash", SimpleNamespace(content="err", status="error", additional_kwargs={"deerflow_tool_meta": {"status": "error", "exit_code": 127}}), None) == (True, 127)',
      'sys.stderr.write("BRIDGE_HELPERS_OK\\n")',
    ].join('\n');
    const res = spawnSync('python3', ['-c', script, DEERFLOW_BRIDGE_PATH], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /BRIDGE_HELPERS_OK/);
  });

  // Runs Python lines with the bridge loaded as `mod`, a workspace `ws`, a media
  // directory `media` holding a.png, and secret.txt next to them.
  const runBridge = (t, lines, env = {}) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deerflow-bridge-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'ws'));
    fs.mkdirSync(path.join(root, 'media'));
    fs.writeFileSync(path.join(root, 'media', 'a.png'), 'image bytes');
    fs.writeFileSync(path.join(root, 'secret.txt'), 'host secret');
    const script = [
      'import importlib.util, os, subprocess, sys',
      'from pathlib import Path',
      'spec = importlib.util.spec_from_file_location("dfb", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'sys.modules["dfb"] = mod',
      'spec.loader.exec_module(mod)',
      'root = sys.argv[2]',
      'ws, media = os.path.join(root, "ws"), os.path.join(root, "media")',
      'def run(command):',
      '    argv, env = mod._bash_launch(command, ws, media)',
      '    done = subprocess.run(argv, env=env, cwd=ws, capture_output=True, text=True)',
      '    return done.returncode, (done.stdout + done.stderr).strip()',
      ...lines,
      'sys.stderr.write("BRIDGE_OK\\n")',
    ].join('\n');
    const res = spawnSync('python3', ['-B', '-c', script, DEERFLOW_BRIDGE_PATH, root], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, HOME: root, DF_MODEL_API_KEY: 'model-key', ...env },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stderr, /BRIDGE_OK/);
  };
  const python = spawnSync('python3', ['--version']).status === 0;
  const bwrap = python && spawnSync('bwrap', ['--unshare-all', '--ro-bind', '/', '/', 'true']).status === 0;

  it('only signals a changed summary within a turn, without forwarding the summary', { skip: !python }, (t) => {
    runBridge(t, [
      'from types import SimpleNamespace',
      'events = []',
      'bridge = SimpleNamespace(rpc=SimpleNamespace(emit_event=lambda *args: events.append(args)))',
      'turn = mod._TurnState("session", "message")',
      'for summary in ["restored", "restored", "new summary", "new summary"]:',
      '    event = SimpleNamespace(type="values", data={"summary_text": summary})',
      '    mod.DeerFlowBridge._forward_stream_event(bridge, turn, event)',
      'assert events == [("context.compacted", "session")], events',
    ]);
  });

  it('bridge copies only real attachments into the thread workspace for view_image', { skip: !python }, (t) => {
    runBridge(t, [
      'thread = {"workspace_path": os.path.join(root, "thread")}',
      'stage = lambda p, data=thread: mod._stage_image_for_view(p, media, data)',
      'want = "/mnt/user-data/workspace/.superagent-media/a.png"',
      'assert stage("/mnt/superagent-media/a.png") == want',
      'assert stage(os.path.join(media, "a.png")) == want',
      'assert Path(root, "thread/.superagent-media/a.png").read_text() == "image bytes"',
      'os.symlink(os.path.join(root, "secret.txt"), os.path.join(media, "link.png"))',
      'assert stage("/mnt/superagent-media/link.png") is None',
      'assert stage("/mnt/superagent-media/../secret.txt") is None',
      'assert stage("/mnt/superagent-media/missing.png") is None',
      'assert stage("/mnt/user-data/uploads/b.png") is None',
      'assert stage("/mnt/superagent-media/a.png", None) is None',
      'assert stage("/mnt/superagent-media//a.png") == want',
      // Attachments without an extension, or with the wrong one.
      'def staged_name(name, head):',
      '    Path(media, name).write_bytes(head + b"\\0" * 16)',
      '    path = stage("/mnt/superagent-media/" + name)',
      '    assert Path(root, "thread/.superagent-media", os.path.basename(path)).read_bytes() == Path(media, name).read_bytes()',
      '    return os.path.basename(path)',
      'png, jpg = b"\\x89PNG\\r\\n\\x1a\\n", b"\\xff\\xd8\\xff\\xe0"',
      'assert staged_name("9f86d081", png) == "9f86d081.png"',
      'assert staged_name("9f86d082", jpg) == "9f86d082.jpg"',
      'assert staged_name("9f86d083", b"RIFF\\0\\0\\0\\0WEBP") == "9f86d083.webp"',
      'assert staged_name("9f86d084", b"GIF89a") == "9f86d084.gif"',
      'assert staged_name("photo.JPEG", jpg) == "photo.JPEG"',
      'assert staged_name("wrong.jpg", png) == "wrong.jpg.png"',
      'assert staged_name("notes", b"plain text") == "notes"',
    ]);
  });

  it('bridge runs sandboxed bash with only the workspace and attachments of the host', { skip: !bwrap }, (t) => {
    runBridge(t, [
      'assert run("echo hi > out.txt && cat /mnt/superagent-workspace/out.txt") == (0, "hi")',
      'assert Path(ws, "out.txt").read_text() == "hi\\n"',
      'assert run("pwd; echo $HOME") == (0, f"{ws}\\n{ws}")',
      'assert run("cat /mnt/superagent-media/a.png") == (0, "image bytes")',
      'assert run(f"cat {media}/a.png") == (0, "image bytes")',
      'assert run("echo x > /mnt/superagent-media/a.png")[0] != 0',
      'assert Path(media, "a.png").read_text() == "image bytes"',
      'assert run(f"cat {root}/secret.txt")[0] != 0',
      'assert run("cat ../secret.txt")[0] != 0',
      'assert "model-key" not in run("env; cat /proc/*/environ")[1]',
      'assert int(run("ls /proc | grep -c \'^[0-9]\'")[1]) < 10',
      'assert run("exit 7") == (7, "")',
      'os.symlink(media, os.path.join(root, "media-link"))',
      'media = os.path.join(root, "media-link")',
      'assert run(f"cat {media}/a.png") == (0, "image bytes")',
    ], { DF_BASH_SANDBOX: '1' });
  });

  it('bridge stages images only for a sandbox that sees the thread workspace', { skip: !python }, (t) => {
    runBridge(t, [
      'from types import ModuleType, SimpleNamespace',
      'provider = SimpleNamespace()',
      'fake = ModuleType("deerflow.sandbox.sandbox_provider")',
      'fake.get_sandbox_provider = lambda: provider',
      'sys.modules.update({"deerflow": ModuleType("deerflow"), "deerflow.sandbox": ModuleType("deerflow.sandbox"), fake.__name__: fake})',
      'assert mod._sandbox_sees_thread_workspace() is False',
      'provider.uses_thread_data_mounts = False',
      'assert mod._sandbox_sees_thread_workspace() is False',
      'provider.uses_thread_data_mounts = True',
      'assert mod._sandbox_sees_thread_workspace() is True',
    ]);
  });

  it('bridge runs bash directly by default, and never without a sandbox that was asked for', { skip: !python }, (t) => {
    const python3 = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' }).stdout.trim();
    const refused = (reason) => [
      'try:',
      '    run("true")',
      'except mod._BashSandboxUnavailable as error:',
      `    assert ${JSON.stringify(reason)} in str(error) and "DF_BASH_SANDBOX" in str(error), error`,
      'else:',
      '    raise AssertionError("bash ran without a sandbox")',
    ];
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'deerflow-bin-'));
    t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
    fs.symlinkSync(python3, path.join(bin, 'python3'));
    const sandboxed = { DF_BASH_SANDBOX: '1' };
    runBridge(t, [`os.environ["PATH"] = ${JSON.stringify(bin)}`, ...refused('not installed')], sandboxed);
    fs.writeFileSync(path.join(bin, 'bwrap'), '#!/bin/sh\necho "setting up uid map: Permission denied" >&2\nexit 1\n', { mode: 0o755 });
    runBridge(t, [`os.environ["PATH"] = ${JSON.stringify(bin)}`, ...refused('Permission denied')], sandboxed);
    runBridge(t, [`os.environ["PATH"] = ${JSON.stringify(bin)}`, ...refused('Permission denied')], { DF_BASH_SANDBOX: 'true' });
    for (const env of [{}, { DF_BASH_SANDBOX: '' }, { DF_BASH_SANDBOX: '0' }]) {
      runBridge(t, [
        `os.environ["PATH"] = ${JSON.stringify(bin)} + ":/usr/bin:/bin"`,
        'assert run(f"cat {root}/secret.txt") == (0, "host secret")',
        'assert run("echo $DF_MODEL_API_KEY") == (0, "model-key")',
      ], env);
    }
  });
});

describe('DeerFlow driver: turn streaming, steering, cancellation and errors', () => {
  it('routes the bridge compaction signal for the active session only', async () => {
    const { driver, cli, seen, turn } = await openSession();
    driver.prompt('hello', turn);
    const [call] = cli.calls('deerflow.turn.send');
    await cli.next('deerflow.turn.send', { accepted: true, messageId: call.params.messageId, disposition: 'started' });
    await cli.send(cli.event('context.compacted', {}, 'other'), cli.event('context.compacted'));
    assert.deepEqual(seen.filter(([name]) => name === 'contextCompacted'), [['contextCompacted', undefined]]);
  });

  it('streams deltas, thinking, tool calls, usage, and settles mid-turn steers in strict order', async () => {
    const { driver, cli, seen, turn, steer } = await openSession();
    driver.prompt('analyze this repo', turn);
    const [startCall] = cli.calls('deerflow.turn.send');
    assert.equal(startCall.params.mode, 'start');
    assert.equal(driver.canSteer(), true);

    await cli.next('deerflow.turn.send', { accepted: true, messageId: startCall.params.messageId, disposition: 'started' });
    await cli.send(
      cli.event('turn.acknowledged', { messageId: startCall.params.messageId }),
      cli.event('model.working', { working: true }),
      cli.event('assistant.thinking', { text: 'checking files' }),
      cli.event('tool.started', { toolCallId: 'tc-1', name: 'read_file', input: { path: 'README.md' } }),
      cli.event('tool.ended', { toolCallId: 'tc-1', name: 'read_file', failed: false, output: 'ok' }),
      cli.event('tool.started', { toolCallId: 'tc-2', name: 'bash', input: { command: 'false' } }),
      cli.event('tool.ended', { toolCallId: 'tc-2', name: 'bash', failed: false, exitCode: 7, output: 'Exit code 7' }),
    );

    // Send two steers mid-turn: s1 gets consumed by before_model, s2 arrives too late and is dropped before turn.ended.
    driver.steer('also check tests', steer('s1'));
    driver.steer('one more thing', steer('s2'));
    await settle();
    const steerCalls = cli.calls('deerflow.turn.send').filter((c) => c.params.mode === 'steer');
    assert.equal(steerCalls.length, 2);
    await cli.next('deerflow.turn.send', { accepted: true, messageId: steerCalls[0].params.messageId, disposition: 'queued' });
    await cli.next('deerflow.turn.send', { accepted: true, messageId: steerCalls[1].params.messageId, disposition: 'queued' });

    await cli.send(
      cli.event('steer.taken', { messageId: steerCalls[0].params.messageId }),
      cli.event('assistant.delta', { messageId: 'a1', delta: 'Done.' }),
      cli.event('turn.usage', { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 180, reasoningTokens: 50 }),
      cli.event('turn.ended', { ok: true }),
    );

    const eventNames = seen.map(([name]) => name);
    assert.ok(eventNames.includes('acknowledged'));
    assert.ok(eventNames.includes('thinking'));
    assert.ok(eventNames.includes('toolCalled'));
    assert.ok(eventNames.includes('toolEnded'));
    const failedTool = seen.find(([name, ev]) => name === 'toolEnded' && ev.id === 'tc-2');
    assert.deepEqual(failedTool?.[1], { id: 'tc-2', failed: true, output: 'Exit code 7', exitCode: 7 });
    assert.ok(eventNames.includes('s1 taken'));
    assert.ok(eventNames.includes('s2 dropped'));
    assert.ok(eventNames.indexOf('s2 dropped') < eventNames.indexOf('ended'));
    assert.deepEqual(seen.find(([name]) => name === 'usage'), [
      'usage',
      { inputTokens: 1200, cachedInputTokens: 400, outputTokens: 180, reasoningTokens: 50 },
    ]);
    assert.deepEqual(seen.at(-1), ['ended', { error: null, refused: false }]);
  });

  it('handles prompt refusal, provider failure metadata, cancel, and declines server requests', async () => {
    const { driver, cli, seen, turn } = await openSession();
    // Reverse request from bridge is declined in unattended mode.
    await cli.send({ id: 'srv-1', method: 'deerflow.ask_user', params: {} });
    assert.equal(cli.reply('srv-1').error.code, -32601);
    assert.deepEqual(seen, [['interactionDeclined', 'deerflow.ask_user']]);

    // Refused opening prompt.
    driver.prompt('hi', turn);
    await cli.next('deerflow.turn.send', null, { code: -32000, message: 'A turn is already in progress' });
    assert.equal(seen.at(-1)[1].refused, true);

    // Provider 429 failure metadata propagates on turn.ended.
    driver.prompt('retry', turn);
    await cli.next('deerflow.turn.send', { accepted: true, disposition: 'started' });
    await cli.send(cli.event('turn.ended', {
      ok: false,
      error: 'HTTP 429 Too Many Requests',
      failure: { status: 429, code: 'RATE_LIMIT_EXCEEDED' },
    }));
    const endOutcome = seen.at(-1)[1];
    assert.equal(endOutcome.refused, false);
    assert.deepEqual(endOutcome.error.failure, { status: 429, code: 'RATE_LIMIT_EXCEEDED' });

    // Cancel disables steering and ends turn cleanly.
    driver.prompt('long task', turn);
    await cli.next('deerflow.turn.send', { accepted: true, disposition: 'started' });
    const cancelling = driver.cancel();
    assert.equal(driver.canSteer(), false);
    await cli.next('deerflow.turn.cancel', { cancelled: true });
    await cancelling;
    await cli.send(cli.event('turn.ended', { ok: false, cancelled: true }));
    assert.deepEqual(seen.at(-1), ['ended', { error: null, refused: false }]);
  });
});

// ---- [contract] SessionRuntime engine tests with a real spawned fake bridge --

const FAKE_BRIDGE = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
let sessionId = null;
let model = 'model-a';
let effort = '';
let activeTimer = null;
let activeSteers = [];
let hasTranscript = false;
const models = [
  { name: 'model-a', display_name: 'Model A', reasoning: { effort: { values: ['low', 'high'], default: 'low' } } },
  { name: 'model-b', display_name: 'Model B', reasoning: { effort: null } },
];
const write = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
const emit = (type, data = {}) => write({ method: 'deerflow.event', params: { sessionId, event: { type, data } } });

rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  const { id, method, params = {} } = msg;
  if (method === 'deerflow.initialize') {
    return write({ id, result: { protocolVersion: 1, deerflowVersion: '2.3.0-test', configured: true, models, defaultModel: 'model-a' } });
  }
  if (method === 'deerflow.session.open') {
    sessionId = 'df-live-1';
    if (params.model) model = params.model;
    effort = params.effort || '';
    return write({ id, result: { sessionId, model, effort, models, defaultModel: 'model-a' } });
  }
  if (method === 'deerflow.session.resume') {
    if (params.sessionId !== 'df-live-1') return write({ id, error: { code: -32002, message: 'Session not found' } });
    sessionId = params.sessionId;
    return write({ id, result: { sessionId, model, effort, models, defaultModel: 'model-a', empty: !hasTranscript } });
  }
  if (method === 'deerflow.models.list') {
    return write({ id, result: { models, defaultModel: 'model-a' } });
  }
  if (method === 'deerflow.session.update') {
    if (params.model) model = params.model;
    effort = params.effort || '';
    return write({ id, result: { model, effort, models, defaultModel: 'model-a' } });
  }
  if (method === 'deerflow.turn.send') {
    if (params.mode === 'steer') {
      if (!activeTimer) return write({ id, error: { code: -32000, message: 'No active turn' } });
      activeSteers.push(params.messageId);
      write({ id, result: { accepted: true, messageId: params.messageId, disposition: 'queued' } });
      if (!params.prompt.includes('DROP_STEER')) {
        setTimeout(() => {
          const idx = activeSteers.indexOf(params.messageId);
          if (idx >= 0) {
            activeSteers.splice(idx, 1);
            emit('steer.taken', { messageId: params.messageId });
          }
        }, 15);
      }
      return;
    }
    hasTranscript = true;
    write({ id, result: { accepted: true, messageId: params.messageId, disposition: 'started' } });
    emit('turn.acknowledged', { messageId: params.messageId });
    emit('model.working', { working: true });
    const delay = params.prompt.includes('SLOW') ? 250 : 40;
    activeTimer = setTimeout(() => {
      activeTimer = null;
      for (const sid of activeSteers.splice(0)) emit('steer.dropped', { messageId: sid, reason: 'ended before steer read' });
      emit('assistant.delta', { messageId: 'm1', delta: 'reply:' + model + ':' + effort });
      emit('turn.usage', { inputTokens: 100, cachedInputTokens: 0, outputTokens: 20, reasoningTokens: 0 });
      emit('turn.ended', { ok: true });
    }, delay);
    return;
  }
  if (method === 'deerflow.turn.cancel') {
    if (activeTimer) { clearTimeout(activeTimer); activeTimer = null; }
    for (const sid of activeSteers.splice(0)) emit('steer.dropped', { messageId: sid, reason: 'cancelled' });
    write({ id, result: { cancelled: true } });
    emit('turn.ended', { ok: false, cancelled: true });
  }
});
`;

function fakeStore() {
  const settings = new Map();
  const store = {
    cognition: { runtime: 'deerflow', epoch: 1, authorityToken: 'auth-tok' },
    published: {
      sessionId: null, policyHash: null, runtime: null, epoch: 0, syncedThroughSeq: 0, sessionReady: false,
    },
    activities: [],
    context: null,
    getGlobalSession: () => store.published,
    publishOwnedSession({ sessionId, policyHash, acceptedThroughSeq, sessionReady, runtime, epoch }) {
      store.published = { sessionId, policyHash, runtime, epoch, syncedThroughSeq: acceptedThroughSeq, sessionReady };
      return true;
    },
    advanceOwnedSessionAcceptance({ sessionId, acceptedThroughSeq }) {
      if (sessionId !== store.published.sessionId) return false;
      store.published.syncedThroughSeq = Math.max(store.published.syncedThroughSeq, acceptedThroughSeq);
      return true;
    },
    markOwnedSessionUnresumable({ sessionId }) {
      if (sessionId !== store.published.sessionId) return false;
      store.published.sessionReady = false;
      return true;
    },
    getSetting: (k) => settings.get(k) ?? null,
    setSetting: (k, v) => settings.set(k, v),
    recordActivity: (activity) => store.activities.push(activity),
    cognitionJournalBeforeInbound: (seq) => (seq === null ? 0 : seq - 1),
    cognitionJournalSeqForInbound: (seq) => seq,
    recentCognitionJournal: () => [],
  };
  return store;
}

function makeContractRuntime(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-deerflow-contract-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const fakeScript = path.join(dir, 'fake-bridge.cjs');
  fs.writeFileSync(fakeScript, FAKE_BRIDGE);
  const events = { succeeded: [], failed: [], abandoned: [], available: 0 };

  const runtime = new SessionRuntime(
    {
      ...config,
      workspace: dir,
      dataDir: path.join(dir, 'data'),
      deerflowPython: process.execPath,
    },
    fakeStore(),
    quietLogger,
    {
      authorityToken: 'auth-tok',
      cognitionEpoch: 1,
      startTimeoutMs: 5_000,
      startStabilityMs: 10,
      controlTimeoutMs: 2_000,
      onTurnSucceeded: (info) => events.succeeded.push(info),
      onTurnFailed: (info) => events.failed.push(info),
      onTurnAbandoned: (info) => events.abandoned.push(info),
      onAvailable: () => { events.available += 1; },
      ...overrides,
    },
    (driverOpts) => {
      const base = createDeerflowDriver(driverOpts);
      return {
        ...base,
        preflight: async () => {},
        launch: (params) => {
          const launched = base.launch(params);
          return { ...launched, command: process.execPath, args: [fakeScript] };
        },
      };
    },
  );
  t.after(() => runtime.stop());
  return { runtime, events };
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('timed out waiting for condition');
}

describe('[contract] DeerFlow runtime on shared SessionRuntime engine', () => {
  it('[contract] starts, runs turns, steers mid-turn, and requeues dropped steers into the next turn', async (t) => {
    const { runtime, events } = makeContractRuntime(t);
    await runtime.start();
    assert.equal(runtime.state.connected, true);
    assert.equal(runtime.threadId, 'df-live-1');
    assert.equal((await runtime.listModels()).length, 2);

    const r1 = runtime.submit([{ text: 'SLOW first', seq: 1 }]);
    assert.equal(r1.accepted, true);
    await waitFor(() => runtime.turnInProgress);
    const r2 = runtime.submit([{ text: 'steered second', seq: 2 }]);
    assert.equal(r2.accepted, true);
    await waitFor(() => runtime.hasTurnInput(2));

    // A steer the bridge drops is requeued automatically by the engine into a follow-up turn.
    runtime.submit([{ text: 'DROP_STEER third', seq: 3 }]);
    await waitFor(() => events.succeeded.length >= 2);
    assert.deepEqual(events.succeeded[0].inboundSeqs, [1, 2]);
    assert.deepEqual(events.succeeded[1].inboundSeqs, [3]);
  });

  it('[contract] supports cancelTurn, interruptTurn, deferred applySettings, and idempotent stop', async (t) => {
    const { runtime, events } = makeContractRuntime(t);
    await runtime.start();

    // Deferred applySettings does not disturb the running turn.
    runtime.submit([{ text: 'SLOW turn one', seq: 10 }]);
    await waitFor(() => runtime.turnInProgress);
    runtime.applySettings({ model: 'model-b', effort: '' });
    assert.equal(runtime.cancelTurn(), true);
    await waitFor(() => events.failed.length === 1);
    assert.deepEqual(events.failed[0].inboundSeqs, [10]);
    assert.equal(runtime.threadId, 'df-live-1');

    // Next turn picks up model-b automatically via the settings gate.
    runtime.submit([{ text: 'after cancel', seq: 11 }]);
    await waitFor(() => events.succeeded.length === 1);
    assert.equal(runtime.resolvedModel, 'model-b');

    // interruptTurn abandons the live turn and returns unstarted inputs cleanly.
    runtime.submit([{ text: 'SLOW to abandon', seq: 12 }]);
    await waitFor(() => runtime.turnInProgress);
    await runtime.interruptTurn();
    assert.ok(events.abandoned.some((info) => info.inboundSeqs.includes(12)));

    // stop() is idempotent and emits nothing afterwards.
    await runtime.stop();
    await runtime.stop();
    assert.equal(runtime.state.connected, false);
    assert.equal(runtime.submit([{ text: 'after stop', seq: 13 }]).accepted, false);
  });
});
