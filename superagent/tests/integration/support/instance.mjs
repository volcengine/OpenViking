// One isolated Core: bootstrap, lifecycle and the raw observation channels
// (probe ledger, the Core's HTTP surface, the Core's log). The Core is a child
// process started the way pm2 starts it (node packages/daemon/src/main.mjs
// plus a manifest), with a manifest, data directory, workspace and OpenViking
// of its own. Nothing here imports product code.

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startOvStandin } from './ov-standin.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
// The checkout the suite lives in; run.mjs --superagent puts another one under test.
export const superagentDir = path.resolve(here, '..', '..', '..');
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Where the stand-in keeps the owner's soul: viking://~/SOUL.md of its user, probe.
export const SOUL_URI = 'viking://user/probe/SOUL.md';

// What a Core and its harness may inherit from whoever runs the suite. The
// runner is often started from inside another SuperAgent runtime, whose
// environment carries that instance's action socket, OpenViking identity and
// IM profile: a test turn must never be able to reach those.
const ENV_ALLOW = [
  'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'TZ',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  // Where a harness keeps its login when that is not the default under HOME.
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'PI_CODING_AGENT_DIR', 'TRAE_HOME',
  // Provider keys a harness needs to reach its model (deployment-config.cjs, DAEMON_SECRET_ENV_FIELDS).
  'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY',
  'GEMINI_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'DEEPSEEK_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY',
  'XAI_API_KEY', 'ARK_API_KEY',
  // Headless sign-ins that keep no key in a config file.
  'COPILOT_GITHUB_TOKEN', 'FACTORY_API_KEY',
];
// A harness whose sign-in needs a variable that is not listed above names it in
// SA_IT_PASS_ENV (comma-separated; run.mjs --pass-env), so a new runtime needs
// no edit here.
const passEnv = () => (process.env.SA_IT_PASS_ENV ?? '').split(',').map((name) => name.trim()).filter(Boolean);

// A runtime's first model and effort come from OV_SUPERAGENT_<ID>_MODEL and
// OV_SUPERAGENT_<ID>_EFFORT (config.mjs). The effort is written only where the
// catalog declares it selectable. A key the product does not read for a
// runtime is ignored (codex and traex take their CLI's default model), so
// nothing here names a runtime.
const settingKey = (runtime, field) => `OV_SUPERAGENT_${runtime.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_${field}`;
const effortSetting = (runtime, effort, effortControl) => (
  effort && effortControl === 'selectable' ? { [settingKey(runtime, 'EFFORT')]: effort } : {});

function allowedEnv(source) {
  const extra = passEnv();
  const env = Object.fromEntries(Object.entries(source)
    .filter(([key]) => ENV_ALLOW.includes(key) || extra.includes(key) || key.startsWith('LC_')));
  env.PATH = [path.dirname(process.execPath), source.PATH ?? '/usr/local/bin:/usr/bin:/bin'].join(path.delimiter);
  return env;
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

// Every process as { pid, ppid, born, args }: from ps(1), the same on Linux
// and macOS, or from CIM on Windows, which has no ps. `born` tells a process
// from a later one that reuses its pid.
function processList() {
  if (process.platform === 'win32') {
    const script = 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.CreationDate.Ticks)`t$($_.CommandLine)" }';
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    return out.split(/\r?\n/).map((line) => line.split('\t')).filter((cols) => cols.length >= 4 && /^\d+$/.test(cols[0]))
      .map(([pid, ppid, born, ...args]) => ({ pid: Number(pid), ppid: Number(ppid), born, args: args.join('\t') }));
  }
  // lstart is a fixed 24 characters ("Fri Dec  5 15:04:46 2026") ahead of args.
  const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,lstart=,args='], { encoding: 'utf8' });
  const list = [];
  for (const line of out.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s?(.*)$/.exec(line);
    if (match) list.push({ pid: Number(match[1]), ppid: Number(match[2]), born: match[3], args: match[4] });
  }
  return list;
}

// pid -> { ppid, born }.
function processTable() {
  return new Map(processList().map(({ pid, ppid, born }) => [pid, { ppid, born }]));
}

function descendants(rootPid) {
  const table = processTable();
  const found = [];
  const queue = [rootPid];
  while (queue.length) {
    const parent = queue.shift();
    for (const [pid, info] of table) {
      if (info.ppid === parent) { found.push({ pid, born: info.born }); queue.push(pid); }
    }
  }
  return found;
}

// Kill what is left of a tree this instance started, and nothing else.
async function reap(tree, graceMs) {
  const alive = () => { const table = processTable(); return tree.filter(({ pid, born }) => table.get(pid)?.born === born); };
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && alive().length) await sleep(100);
  const left = alive();
  for (const { pid } of left) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  return left.map(({ pid }) => pid);
}

const lines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);

export async function createInstance({
  runtime, model = '', effort = '',
  effortControl = '',             // the catalog's capabilities.effortControl of `runtime`
  scheduler = 'legacy',
  prompt = '',                    // the operator's rules for the probe IM (externalConnectors[].prompt)
  soul = '',                      // the owner's soul, viking://~/SOUL.md in the stand-in ('' = the instance has none)
  env: manifestEnv = {},          // extra OV_SUPERAGENT_* settings for the manifest
  coreEnv: extraCoreEnv = {},     // extra variables for the Core's own process, which its harness inherits
  fallbackRuntime = runtime,      // where automatic model fallback goes; the runtime itself turns it off
  switchTarget = null,            // { id, model, effort, effortControl } of the runtime S11C switches to
  productDir = superagentDir,     // the superagent/ checkout whose Core is started
  trace = false,                  // the Core appends every runtime protocol frame to files.trace
} = {}) {
  // Short on purpose: <root>/data/actions.sock must fit a unix socket path
  // (about 104 bytes on macOS, where os.tmpdir() alone is half of that).
  const root = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'sa-it-'));
  const dirs = { root, data: path.join(root, 'data'), workspace: path.join(root, 'workspace'), ctl: path.join(root, 'ctl'), logs: path.join(root, 'logs') };
  for (const dir of [dirs.workspace, dirs.ctl, dirs.logs]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const files = {
    manifest: path.join(root, 'config.json'),
    ov: path.join(root, 'ov.json'),
    prompt: path.join(root, 'probe-prompt.md'),
    noImCli: path.join(root, 'no-im-cli.sh'),
    out: path.join(dirs.logs, 'core.out.ndjson'),
    err: path.join(dirs.logs, 'core.err.log'),
    trace: path.join(dirs.logs, 'runtime-trace.ndjson'),
    commands: path.join(dirs.ctl, 'commands.ndjson'),
    ledger: path.join(dirs.ctl, 'ledger.ndjson'),
  };

  const ov = await startOvStandin({ user: 'probe', logFile: path.join(dirs.logs, 'ov-requests.ndjson') });
  fs.writeFileSync(files.ov, JSON.stringify({ url: ov.url, user: 'probe' }), { mode: 0o600 });
  if (soul) ov.state.files.set(SOUL_URI, soul);
  // No real IM command-line tool is reachable from the agent's shell.
  fs.writeFileSync(files.noImCli, '#!/bin/sh\necho "IM command-line tools are disabled in this test instance" >&2\nexit 64\n', { mode: 0o700 });
  if (prompt) fs.writeFileSync(files.prompt, prompt);
  for (const file of [files.commands, files.ledger]) fs.writeFileSync(file, '', { flag: 'a' });

  let port = await freePort();
  const manifest = {
    version: 1,
    defaultInstance: 'sa-it',
    env: {
      OV_SUPERAGENT_LOG_LEVEL: 'info',
      LARK_CLI_BIN: files.noImCli,
      ...effortSetting(runtime, effort, effortControl),
      ...manifestEnv,
      // config.mjs reads a switch target's model and effort from these, where the runtime has them.
      ...(switchTarget?.model ? { [settingKey(switchTarget.id, 'MODEL')]: switchTarget.model } : {}),
      ...(switchTarget ? effortSetting(switchTarget.id, switchTarget.effort, switchTarget.effortControl) : {}),
    },
    agents: [{
      id: 'sa-it',
      displayName: 'Vega',
      channel: 'probe',
      connectors: ['probe'],
      externalConnectors: [{
        id: 'probe', command: process.execPath, args: [path.join(here, 'probe.mjs'), dirs.ctl],
        ...(prompt ? { prompt: files.prompt } : {}),
      }],
      port,
      dataDir: dirs.data,
      workspace: dirs.workspace,
      ovConfig: files.ov,
      model: `${runtime}:${model}`,
      scheduler,
      // Automatic fallback goes to the runtime under test itself, i.e. it is
      // off, unless a case asked for a real one (F1C).
      fallbackRuntime,
    }],
  };
  fs.writeFileSync(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });

  const coreEnv = {
    ...allowedEnv(process.env),
    NODE_ENV: 'production',
    OV_SUPERAGENT_CONFIG: files.manifest,
    // Absent on purpose: without it the Core reads ~/.ov-superagent/secrets.env.
    OV_SUPERAGENT_SECRETS_FILE: path.join(root, 'secrets.env'),
    OV_SUPERAGENT_HOST: '127.0.0.1',
    OV_SUPERAGENT_HTTP_ENABLED: 'true',
    SLACK_CLI_BIN: files.noImCli,   // not a manifest field
    // 1: a model often stops answering a bot by itself after two replies
    // (core.md asks it to), so P10 meets the fuse on the second bot line. Not a manifest field.
    OV_SUPERAGENT_BOT_REPLY_FUSE: '1',
    // Also in the Core's own environment: a runtime may read its effort only there.
    ...effortSetting(runtime, effort, effortControl),
    // A product without the frame trace ignores it. Not a manifest field.
    ...(trace ? { OV_SUPERAGENT_RUNTIME_TRACE: files.trace } : {}),
    // Last, so a case can set what the harness reads: where its config home
    // is, where its model gateway is (support/host-ov.mjs, support/fault.mjs).
    ...extraCoreEnv,
  };

  let child = null;
  let generation = 0;
  let activityCursor = 0;
  let logOffset = 0;
  let messageSeq = 0;
  const run = Date.now().toString(36).slice(-4);   // keeps message ids apart between instances

  const instance = {
    root, dirs, files, ov,
    get port() { return port; },
    get pid() { return child?.pid ?? null; },
    get generation() { return generation; },

    // The port was free when it was picked, and the Core listens on it a
    // second or more later: another process may have been given it meanwhile.
    // Such a start is tried again on a new port, twice at most.
    async start(options = {}) {
      for (let attempt = 1; ; attempt += 1) {
        try { return await instance.startOnce(options); } catch (error) {
          if (attempt === 3 || !/EADDRINUSE/.test(error.message)) throw error;
          port = await freePort();
          manifest.agents[0].port = port;
          fs.writeFileSync(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
        }
      }
    },

    async startOnce({ timeoutMs = 90_000 } = {}) {
      if (child) throw new Error('core is already running');
      generation += 1;
      const out = fs.openSync(files.out, 'a');
      const err = fs.openSync(files.err, 'a');
      const startedAt = Date.now();
      child = spawn(process.execPath, [path.join(productDir, 'packages', 'daemon', 'src', 'main.mjs')], {
        cwd: path.join(productDir, 'packages', 'daemon'),
        env: coreEnv,
        stdio: ['ignore', out, err, 'ipc'],   // main.mjs sends 'ready' over IPC once the daemon is up
      });
      fs.closeSync(out);
      fs.closeSync(err);
      const current = child;
      current.exited = new Promise((resolve) => current.once('exit', (code, signal) => {
        if (child === current) child = null;
        resolve({ code, signal });
      }));
      const ready = new Promise((resolve) => current.on('message', (message) => { if (message === 'ready') resolve('ready'); }));
      const outcome = await Promise.race([ready, current.exited, sleep(timeoutMs).then(() => 'timeout')]);
      if (outcome === 'ready') return { pid: current.pid, readyMs: Date.now() - startedAt };
      if (outcome === 'timeout') await instance.kill();
      throw new Error(`core did not become ready (${outcome === 'timeout' ? 'timeout' : `exit ${outcome.code ?? outcome.signal}`}): ${instance.startFailure()}`);
    },

    // Why the last start failed, in the Core's own words.
    startFailure() {
      // Errors are JSON lines on stderr, next to Node's own warnings.
      const said = lines(files.err).filter((line) => !/ExperimentalWarning|--trace-warnings/.test(line));
      try {
        const { message, error } = JSON.parse(said.at(-1));
        return `${message}: ${String(error?.message ?? error ?? '').split('\n')[0]}`;
      } catch {
        return said.slice(-3).join(' | ');
      }
    },

    // SIGTERM: the Core drains a running turn, stops the runtime and the
    // Connectors, and exits 0 on its own.
    async stop({ timeoutMs = 30_000 } = {}) {
      if (!child) return null;
      const current = child;
      const tree = descendants(current.pid);
      current.kill('SIGTERM');
      const outcome = await Promise.race([current.exited, sleep(timeoutMs).then(() => null)]);
      if (!outcome) { await instance.kill(); throw new Error('core did not stop on SIGTERM'); }
      return { ...outcome, leftovers: await reap(tree, 2_000) };
    },

    // SIGKILL: the Core's children are session leaders of their own, so they
    // are found before the kill and reaped after it.
    async kill() {
      if (!child) return null;
      const current = child;
      const tree = descendants(current.pid);
      current.kill('SIGKILL');
      await current.exited;
      return { orphans: await reap(tree, 3_000) };
    },

    // SIGKILL the harness: the Core's child that is not the probe Connector,
    // with its own subtree (a CLI wrapper's binary, its MCP sidecar), as a
    // crash would take them. CASES.md open question 6.
    async killHarness() {
      const probeFile = path.join(here, 'probe.mjs');
      const found = [];
      for (const { pid, ppid, args } of processList()) {
        if (ppid === child?.pid && !args.includes(probeFile)) found.push({ pid, command: args });
      }
      if (found.length !== 1) throw new Error(`expected one harness process among the Core's children, found ${JSON.stringify(found)}`);
      const [harness] = found;
      const tree = [harness.pid, ...descendants(harness.pid).map((item) => item.pid)];
      for (const pid of tree) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      return { pid: harness.pid, command: harness.command.slice(0, 160), subtree: tree.length };
    },

    // --- runner -> probe Connector ------------------------------------------
    probe(command) { fs.appendFileSync(files.commands, `${JSON.stringify(command)}\n`); },

    // One chat message as a Connector reports it.
    say(text, {
      chat = 'dm-owner', type = 'p2p', from = 'u-owner', fromName = 'Owner', actorType = 'user',
      thread = null, parent = null, mentions = [], attachments = undefined,
    } = {}) {
      messageSeq += 1;
      const id = `m-${run}-${messageSeq}`;
      instance.probe({ op: 'emit', event: {
        id: `e-${id}`, kind: 'message.created',
        subject: { type: 'conversation', id: chat },
        actor: { type: actorType, id: from, name: fromName },
        content: { text, ...(attachments ? { attachments } : {}) },
        conversation: { id: chat, type, thread_id: thread },
        message: { id, type: 'text', parent_id: parent, mentions },
        reply_route: { action: 'message.reply', input: { message_id: id } },
      } });
      return { id, eventId: `e-${id}`, conversation: chat, thread, text, sentAt: Date.now() };
    },

    // --- observation ----------------------------------------------------------
    // 1. What the Connector was asked to do, and what it answered.
    ledger() { return lines(files.ledger).map((line) => JSON.parse(line)); },

    // 2. The Core's own surface (http-api.mjs): /ready and /api/activity.
    async http(route) {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, { signal: AbortSignal.timeout(3_000) });
      return { status: response.status, body: await response.json() };
    },
    // Activities recorded since the last call, oldest first.
    async newActivities() {
      const fresh = [];
      for (;;) {
        const { body } = await instance.http(`/api/activity?after=${activityCursor}&limit=100`);
        const page = [...body.activities].sort((a, b) => a.id - b.id);
        fresh.push(...page);
        if (page.length) activityCursor = page.at(-1).id;
        if (!body.hasNewer) return fresh;
      }
    },

    // 3. The Core's log: JSON lines on stdout.
    logs() {
      return lines(files.out).map((line) => { try { return JSON.parse(line); } catch { return { message: line }; } });
    },
    newLogs() {
      const text = fs.readFileSync(files.out, 'utf8').slice(logOffset);
      const end = text.lastIndexOf('\n');
      if (end < 0) return [];
      logOffset += end + 1;
      return text.slice(0, end).split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return { message: line }; } });
    },

    async dispose({ keep = false } = {}) {
      if (child) await instance.stop().catch(() => instance.kill());
      await ov.close();
      if (!keep) fs.rmSync(root, { recursive: true, force: true });
    },
  };
  return instance;
}
