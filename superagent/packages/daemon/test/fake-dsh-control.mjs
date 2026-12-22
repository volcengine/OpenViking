#!/usr/bin/env node
// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A fake `dsh` for the short-lived control process: the bridge settings,
// credentials and catalogue surface the CLI's `dsh model` commands and the
// daemon's DshControlClient speak. State lives in `FAKE_DSH_STATE` (as on the
// real process, every invocation is a new process, so it is a file); every
// frame is appended to `calls.jsonl` so a test can assert what crossed the
// wire.
//
// The modes are the failure shapes the two suites need; a mode is selected by
// `FAKE_DSH_MODE` and only one runs per process:
//
//   normal                    commit settings and credentials
//   silent                    accept frames and never answer
//   old-bridge                advertise the previous bridge v4 surface (no protocol) so the client must refuse it
//   no-config                 advertise bridge v5 with only one method (no settings/credentials) so the client must refuse it
//   unreadable                settings/describe answers SETTINGS_INVALID
//   describe-refused          settings/describe answers SETTINGS_NOT_CONFIGURABLE
//   no-entry                  describe returns `descriptor: null`; mutate is refused
//   no-entry-mutate           mutate is refused (describe still answers)
//   no-entry-on-corrupt       `no-entry` only while the document lacks llm-pi-ai
//   no-entry-first-probe      `no-entry` on the first probe only
//   no-longer-configurable    mutate refused by message only (no data.code)
//   overridden                mutate refused as a home-patch overlay
//   overridden-code           the same, as SETTINGS_OVERRIDDEN
//   not-configurable-code     mutate refused as SETTINGS_NOT_CONFIGURABLE
//   conflict-once             first mutate conflicts by message
//   conflict-once-code        first mutate conflicts as SETTINGS_CONFLICT
//   conflict-always           every mutate conflicts
//   conflict-after-competitor a real second CLI writes, the first mutate conflicts
//   exit-on-mutate            the process dies on the first mutate
//   mutate-refused            mutate refused as SETTINGS_NOT_CONFIGURABLE
//   mutate-uncertain          the mutate is applied and the answer never sent
//   credential-refused        credentials/set refused for FAKE_DSH_REFUSE_REF
//   unknown-credential        the catalogue reports `known: false`
//
// Environment:
//   FAKE_DSH_STATE           required; directory holding state.json/calls.jsonl
//   FAKE_DSH_MODE            see above (default normal)
//   FAKE_DSH_REFUSE_REF      prefix of the credential reference to refuse
//   DSH_HOME                 where the fake writes `.credentials.yaml`
//   DSH_PERMISSION_MODE      recorded in the start event
//   DSH_TELEMETRY_DISABLED   recorded in the start event
//
// This fixture only covers the control surface. The native session half (bind,
// create, prompt, release) is `fake-dsh.mjs`; the two are separate processes
// because the product starts them for different jobs.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const stateDir = process.env.FAKE_DSH_STATE;
if (!stateDir) { process.stderr.write('fake dsh: FAKE_DSH_STATE is not set\n'); process.exit(2); }
const statePath = path.join(stateDir, 'state.json');
const callsPath = path.join(stateDir, 'calls.jsonl');
const markerPath = path.join(stateDir, 'conflicted');
const competitorMarker = path.join(stateDir, 'competitor-ran');
const mode = process.env.FAKE_DSH_MODE || 'normal';

const METHODS = [
  'session/steer', 'session/cancel', 'session/wait',
  'superagent/llm/models', 'superagent/llm/model/info', 'superagent/session/model/select',
  'ovsa/session/bind', 'ovsa/session/abandon', 'ovsa/session/authority', 'ovsa/session/release',
  'superagent/settings/describe', 'superagent/settings/mutate',
  'superagent/credentials/set', 'superagent/credentials/unset',
];
const PROTOCOL = Object.freeze({ name: 'ovsa-session', version: 1 });

function load() {
  try { return JSON.parse(fs.readFileSync(statePath, 'utf8')); }
  catch { return { revision: 0, providers: {}, credentials: {}, notReady: 0 }; }
}
function save(state) { fs.writeFileSync(statePath, JSON.stringify(state) + '\n'); }
function record(entry) { fs.appendFileSync(callsPath, JSON.stringify(entry) + '\n'); }
function send(frame) { process.stdout.write(JSON.stringify(frame) + '\n'); }
function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function setPath(root, keys, value) {
  let node = root;
  for (const key of keys.slice(0, -1)) {
    if (!node[key] || typeof node[key] !== 'object' || Array.isArray(node[key])) node[key] = {};
    node = node[key];
  }
  node[keys[keys.length - 1]] = value;
}
function unsetPath(root, keys) {
  let node = root;
  for (const key of keys.slice(0, -1)) node = node && node[key];
  if (node && typeof node === 'object') delete node[keys[keys.length - 1]];
}
function applyOps(state, ops = []) {
  for (const op of ops) {
    const keys = Array.isArray(op.path) ? op.path.slice(1) : [];
    if (op.op === 'set') setPath(state.providers, keys, op.value);
    else if (op.op === 'unset') unsetPath(state.providers, keys);
  }
  state.revision += 1;
}

record({ event: 'start', pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(),
  home: process.env.DSH_HOME || '', permission: process.env.DSH_PERMISSION_MODE || '',
  telemetry: process.env.DSH_TELEMETRY_DISABLED || '' });

const document = path.join(process.env.DSH_HOME || '', 'profiles', 'sdk-preset', 'cordis.patch.yml');
function documentUsable() {
  try { return fs.readFileSync(document, 'utf8').includes('llm-pi-ai'); } catch { return true; }
}
// A document that IS readable but whose llm-pi-ai entry the service reports as
// missing on the first probe only: that is the state repair rewrites from, and
// the rewrite must make the second probe succeed.
const firstProbeMarker = path.join(stateDir, 'first-probe-done');
function firstProbeUnreadable() {
  if (fs.existsSync(firstProbeMarker)) return false;
  fs.writeFileSync(firstProbeMarker, '1');
  return true;
}

// The real credentials service persists into <DSH_HOME>/.credentials.yaml, and
// the import reads that document so it never overwrites a value nothing
// resolves. The fake mirrors it, so what it stores is what the CLI can see.
const credentialsFile = path.join(process.env.DSH_HOME || '', '.credentials.yaml');
function writeCredentialDocument(state) {
  if (!process.env.DSH_HOME) return;
  fs.mkdirSync(path.dirname(credentialsFile), { recursive: true, mode: 0o700 });
  const rows = Object.entries(state.credentials || {}).map(([ref, value]) => '  ' + ref + ': ' + value);
  fs.writeFileSync(credentialsFile, 'version: 1\nrefs:\n' + rows.map((row) => row + '\n').join(''), { mode: 0o600 });
}

// A real second CLI process writing through the same settings service, used to
// make a conflict real: it commits a route and a credential while the import
// sits between its read and its mutate. The child speaks this same fake, in the
// plain mode, so its writes land.
//
// The environment comes from a file the test wrote: this process runs as the
// DSH child, whose environment the daemon has already sanitized (OV_SUPERAGENT_CONFIG and
// DSH_BIN are stripped there), so re-deriving them here would run a different
// instance — or a real dsh.
function runCompetitor() {
  if (fs.existsSync(competitorMarker)) return null;
  fs.writeFileSync(competitorMarker, '1');
  const plan = JSON.parse(fs.readFileSync(path.join(stateDir, 'competitor-plan.json'), 'utf8'));
  const env = { ...process.env, ...plan.env, FAKE_DSH_MODE: 'normal' };
  const run = (args, input) => spawnSync(process.execPath, [plan.cli, 'dsh', 'model', ...args], {
    env, input, encoding: 'utf8', timeout: 120_000,
  });
  fs.writeFileSync(plan.models, JSON.stringify({ providers: {
    [plan.route]: {
      api: 'openai-completions', baseUrl: 'http://extra.test/v1', apiKey: 'sk-COMPETITOR', models: [{ id: 'm-under' }],
    },
  } }));
  const imported = run(['import', plan.models]);
  fs.writeFileSync(path.join(stateDir, 'competitor.json'), JSON.stringify({
    addStatus: imported.status, addOut: imported.stdout + imported.stderr,
    keyStatus: imported.status, keyOut: imported.stdout + imported.stderr,
    stateAfter: (() => { try { return fs.readFileSync(statePath, 'utf8'); } catch { return ''; } })(),
  }) + '\n');
  return imported.status === 0;
}

function handle(frame) {
  record({ method: frame.method, params: frame.params === undefined ? null : frame.params });
  const state = load();
  if (mode === 'silent') return;
  if (frame.method === 'shutdown') { respond(frame.id, {}); process.exit(0); }
  if (state.notReady > 0 && frame.method !== 'superagent/hello' && frame.method !== 'shutdown') {
    state.notReady -= 1;
    save(state);
    fail(frame.id, -32002, 'settings is not ready');
    return;
  }
  switch (frame.method) {
    case 'superagent/hello':
      respond(frame.id, mode === 'old-bridge'
        // The previous release's surface: bridge v4, no OVSA protocol.
        ? { bridge: 'superagent-dsh-bridge', version: 4, methods: METHODS.filter(method => method !== 'session/wait') }
        : mode === 'no-config'
          // A v5 handshake that lacks the settings/credentials methods.
          ? { bridge: 'superagent-dsh-bridge', version: 5, protocol: PROTOCOL, methods: ['superagent/llm/models'] }
          : { bridge: 'superagent-dsh-bridge', version: 5, protocol: PROTOCOL, methods: METHODS });
      return;
    case 'superagent/settings/describe': {
      // A malformed document: the settings service cannot read it and says so
      // through its closed wire taxonomy instead of answering with a descriptor.
      if (mode === 'unreadable' && !documentUsable()) {
        send({ jsonrpc: '2.0', id: frame.id, error: {
          code: -32603,
          message: 'llm-pi-ai is not readable: the profile patch is malformed',
          data: { code: 'SETTINGS_INVALID' },
        } });
        return;
      }
      if (mode === 'describe-refused') {
        send({ jsonrpc: '2.0', id: frame.id, error: {
          code: -32603,
          message: 'the llm-pi-ai entry is not configurable',
          data: { code: 'SETTINGS_NOT_CONFIGURABLE' },
        } });
        return;
      }
      respond(frame.id, { ns: 'llm-pi-ai',
        descriptor: mode === 'no-entry' || (mode === 'no-entry-on-corrupt' && !documentUsable())
          || (mode === 'no-entry-first-probe' && firstProbeUnreadable()) ? null : {
        ns: 'llm-pi-ai', autoGenerate: false, applies: 'live', schema: {},
        revision: state.revision,
        value: { providers: state.providers || {} },
        user: { providers: state.userProviders || {} },
        secrets: [],
      } });
      return;
    }
    case 'superagent/settings/mutate': {
      if (mode === 'mutate-refused') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'the llm-pi-ai entry is not configurable',
          data: { code: 'SETTINGS_NOT_CONFIGURABLE' } } });
        return;
      }
      if (mode === 'mutate-uncertain') {
        // The frame reached the service and was applied, but the answer never
        // arrives: from the CLI's side the commit is unknowable.
        applyOps(state, frame.params && frame.params.ops);
        save(state);
        process.exit(0);
      }
      if (mode === 'conflict-after-competitor') {
        // The competitor writes exactly once, so the retry faces a clean service:
        // what it does with the new state is the behaviour under test.
        if (runCompetitor() !== null) {
          send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603,
            message: 'Configuration entry is no longer available',
            data: { code: 'SETTINGS_CONFLICT' } } });
          return;
        }
      }
      if (mode === 'overridden') {
        fail(frame.id, -32603, 'Configuration for "llm-pi-ai" is overridden by a home patch or command-line overlay');
        return;
      }
      if (mode === 'no-entry' || mode === 'no-entry-mutate') {
        fail(frame.id, -32603, 'No configurable plugin entry "llm-pi-ai"');
        return;
      }
      // An older bridge frame with no data.code: only the message carries the
      // class, which is exactly what the CLI's text fallback must classify.
      if (mode === 'no-longer-configurable') {
        fail(frame.id, -32603, 'Plugin entry "llm-pi-ai" is no longer configurable');
        return;
      }
      if (mode === 'conflict-always') {
        fail(frame.id, -32603, 'Configuration entry is no longer available');
        return;
      }
      if (mode === 'overridden-code') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'refused', data: { code: 'SETTINGS_OVERRIDDEN' } } });
        return;
      }
      if (mode === 'not-configurable-code') {
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'refused', data: { code: 'SETTINGS_NOT_CONFIGURABLE' } } });
        return;
      }
      if (mode === 'conflict-once-code' && !fs.existsSync(markerPath)) {
        fs.writeFileSync(markerPath, '1');
        send({ jsonrpc: '2.0', id: frame.id, error: { code: -32603, message: 'refused', data: { code: 'SETTINGS_CONFLICT' } } });
        return;
      }
      if (mode === 'conflict-once' && !fs.existsSync(markerPath)) {
        fs.writeFileSync(markerPath, '1');
        fail(frame.id, -32603, 'Configuration entry is no longer available');
        return;
      }
      if (mode === 'exit-on-mutate') { process.stderr.write('fake dsh: cannot mutate\n'); process.exit(9); }
      const expected = frame.params ? frame.params.expectedRevision : undefined;
      if (typeof expected === 'number' && expected !== state.revision) {
        fail(frame.id, -32603, 'settings namespace "llm-pi-ai" changed since it was read (expected revision '
          + expected + ', now ' + state.revision + ')');
        return;
      }
      applyOps(state, frame.params && frame.params.ops);
      save(state);
      respond(frame.id, { ok: true });
      return;
    }
    case 'superagent/credentials/set':
      // A credential the service refuses, to prove a failure names what did
      // and did not land instead of aborting on an unnamed half-write.
      // Matched as a prefix: the migration stages every value under a
      // temporary reference, and a service refusing a value refuses it
      // whichever name it is written under.
      if (mode === 'credential-refused' && frame.params.ref.startsWith(process.env.FAKE_DSH_REFUSE_REF)) {
        fail(frame.id, -32603, 'credentials service refused ' + frame.params.ref);
        return;
      }
      state.credentials[frame.params.ref] = frame.params.value;
      save(state);
      writeCredentialDocument(state);
      respond(frame.id, { ok: true });
      return;
    case 'superagent/credentials/unset':
      delete state.credentials[frame.params.ref];
      save(state);
      writeCredentialDocument(state);
      respond(frame.id, { ok: true });
      return;
    case 'superagent/llm/models': {
      const providers = Object.entries(state.providers || {}).map(([route, profile]) => {
        const ref = profile && typeof profile.apiKeyEnv === 'string' ? profile.apiKeyEnv : null;
        const present = ref ? Object.hasOwn(state.credentials, ref) : null;
        const declared = Array.isArray(profile && profile.models) ? profile.models : [];
        return {
          provider: route,
          name: (profile && profile.displayName) || route,
          models: ref && !present ? [] : declared.map((model) => ({
            id: model.id,
            name: model.name || model.id,
            inputModalities: Array.isArray(model.input) ? model.input : ['text'],
          })),
          error: null,
          credential: ref ? { ref, present, ...(mode === 'unknown-credential' ? { known: false } : {}) } : null,
        };
      });
      respond(frame.id, { providers });
      return;
    }
    default:
      fail(frame.id, -32601, 'method not found: ' + frame.method);
  }
}

let buffer = '';
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (let index; (index = buffer.indexOf('\n')) >= 0;) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    let frame;
    try { frame = JSON.parse(line); } catch { continue; }
    handle(frame);
  }
});
process.stdin.on('end', () => process.exit(0));
