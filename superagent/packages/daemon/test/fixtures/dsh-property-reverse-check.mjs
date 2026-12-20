// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Reverse-check driver for the DSH property suite. It copies the daemon test
// tree (with the real product source) into a scratch directory, applies one
// old-behaviour mutation at a time, and runs the matching property file there.
// A mutation that makes the property red is the evidence that the property is
// pinned to the fix rather than to a renamed regression.
//
// Run: node test/fixtures/dsh-property-reverse-check.mjs [--only <id>] [--json]
// The scratch tree is removed afterwards; nothing in the worktree is modified.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const daemonDir = path.resolve(here, '..', '..');
const superagentDir = path.resolve(daemonDir, '..', '..');

const MUTATIONS = [
  {
    id: 'bind-rollback',
    fix: '4af797f9f',
    bug: 'a failed open/resume leaves its bind reserved, so a retry always answers "already bound"',
    file: 'src/dsh-client.mjs',
    find: 'if (bound || (bindAttempted && error?.rpcTimeout === true)) await this._abandon(error);',
    replace: '',
    test: 'dsh-property-core.test.mjs',
    property: 'bind rollback',
  },
  {
    id: 'ledger-owner-cas',
    fix: '459c4f0c8',
    bug: 'a stale turn can publish/clear over the current owner row (no owner compare-and-set)',
    file: 'src/store.mjs',
    find: `        session_ready = ?, synced_through_seq = ?, updated_at_ms = ?
      WHERE scope_key = ? AND owner = ?`,
    replace: `        session_ready = ?, synced_through_seq = ?, updated_at_ms = ?
      WHERE scope_key = ? AND owner = owner`,
    test: 'dsh-property-core.test.mjs',
    property: 'ledger owner compare-and-set',
  },
  {
    id: 'authority-refresh',
    fix: '1b75bde2c',
    bug: 'a reused worker session keeps the previous turn authority, revoked on the next turn',
    file: 'src/dsh-worker.mjs',
    find: '        await lease.setAuthority(authority);',
    replace: '',
    test: 'dsh-property-core.test.mjs',
    property: 'authority refresh per turn',
  },
  {
    id: 'missing-session',
    fix: '459c4f0c8 / d1aad6864',
    bug: 'a vanished session is an ordinary failure: checkpoint not cleared, no sessionLost result',
    file: 'src/dsh-worker.mjs',
    find: `      if (wanted && isDshSessionLost(error)) {
        this.book.clearTask(claim);`,
    replace: `      if (wanted && isDshSessionLost(error)) {
        this.book.releaseTaskClaim(claim);`,
    test: 'dsh-property-core.test.mjs',
    property: 'missing session sessionLost',
  },
  {
    id: 'pre-ledger-checkpoint',
    fix: 'c289a297b',
    bug: 'an empty ledger row shadows a pre-ledger task projection (crash-window resume target)',
    file: 'src/dsh-worker.mjs',
    find: 'const wanted = record ? record.sessionId ?? null : task.native_session ?? null;',
    replace: 'const wanted = (record?.sessionId ?? null) || (task.native_session ?? null);',
    test: 'dsh-property-ledger.test.mjs',
    property: 'pre-ledger checkpoint across failures',
  },
  {
    id: 'transient-clears-checkpoint',
    fix: 'd1aad6864',
    bug: 'a passing resume/open failure permanently clears the published checkpoint',
    file: 'src/dsh-worker.mjs',
    find: `      this.book.releaseTaskClaim(claim);
      throw error;`,
    replace: `      this.book.clearTask(claim);
      throw error;`,
    test: 'dsh-property-ledger.test.mjs',
    property: 'pre-ledger checkpoint across failures',
  },
  {
    id: 'router-boot-reown',
    fix: 'e9a25bb3a',
    bug: 'after a restart the new generation cannot publish the router row it inherited',
    file: 'src/store.mjs',
    find: '      this._claimRouter(Store.routerSessionOwner(runtime, authorityToken, current.epoch));',
    replace: '',
    test: 'dsh-property-ledger.test.mjs',
    property: 'router boot re-own and downgrade reconcile',
  },
  {
    id: 'truncation-engine',
    fix: '5fc7aa323',
    bug: 'a cut-short turn is not marked truncated on the runtime outcome or activity row',
    file: 'src/runtime/engine.mjs',
    find: 'this._reportTurn(itemsOf(prompts), failure, { truncated: !failure && truncated });',
    replace: 'this._reportTurn(itemsOf(prompts), failure, {});',
    test: 'dsh-property-turn.test.mjs',
    property: 'engine truncation propagation',
  },
  {
    id: 'truncation-task-report',
    fix: 'b745777aa / 5ad134f33',
    bug: 'a failed turn is marked truncated on its task report',
    file: 'src/tasks.mjs',
    find: 'const truncated = !result.error && result.truncated ? 1 : 0;',
    replace: 'const truncated = result.truncated ? 1 : 0;',
    test: 'dsh-property-turn.test.mjs',
    property: 'task truncation propagation',
  },
  {
    id: 'version-gate-exact',
    fix: '3fefbd64e',
    bug: 'the version gate accepts only the exact tested release and rejects newer DSH builds',
    file: 'src/dsh-contract.mjs',
    find: '  if (compareDshVersions(version, DSH_MINIMUM) < 0) {',
    replace: '  if (!DSH_TESTED.includes(version.raw)) {',
    test: 'dsh-property-version.test.mjs',
    property: 'version gate',
  },
  {
    id: 'env-personal-agent',
    fix: '1cc50bed4',
    bug: 'PERSONAL_AGENT_* authority and task inputs leak into the DSH process environment',
    file: 'src/dsh-runtime.mjs',
    find: 'for (const key of Object.keys(safeEnv)) if (/^(?:DSH_|PERSONAL_AGENT_)/i.test(key)) delete safeEnv[key];',
    replace: 'for (const key of Object.keys(safeEnv)) if (/^DSH_/i.test(key)) delete safeEnv[key];',
    test: 'dsh-property-version.test.mjs',
    property: 'private DSH environment',
  },
  {
    id: 'worker-cwd',
    fix: 'd89b2d0ee',
    bug: 'a worker session stays in the shared process cwd instead of the task workdir',
    file: 'src/dsh-plugin/index.mjs',
    find: '    await workingDirectory.set(agent, rec.spec.cwd);',
    replace: '',
    test: 'dsh-property-plugin.test.mjs',
    property: 'worker cwd',
  },
  {
    id: 'resume-preset',
    fix: '1904b1777',
    bug: 'a resume with no stored preset is repaired by selecting a preset instead of refused',
    file: 'src/dsh-plugin/index.mjs',
    find: `      if (recorded == null) {
        throw new Error(\`OVSA: session \${agent.id} has no stored preset; open it fresh instead of resuming\`);
      }`,
    replace: `      if (recorded == null) {
        await ctx.agentPresets.select(agent, expected);
        rec.agent = agent;
        await decorate(agent, rec, { readOnly: false, budget: rec.budget });
        return;
      }`,
    test: 'dsh-property-plugin.test.mjs',
    property: 'resume preset refusal',
  },
  {
    id: 'tool-budget',
    fix: 'c2c6dc30b',
    bug: 'the MCP tool timeoutMs is dropped when the plugin registers tools, so DSH cannot enforce a budget',
    file: 'src/dsh-plugin/index.mjs',
    find: '        ...(tool.timeoutMs === undefined ? {} : { timeoutMs: tool.timeoutMs }),',
    replace: '',
    test: 'dsh-property-plugin.test.mjs',
    property: 'authority and tool budget',
  },
  {
    id: 'worker-concurrency-default',
    fix: 'fe4229372 / 5cbb0441d',
    bug: 'the default concurrency cap (6/16) gates the scheduler instead of leaving it in control',
    file: 'src/dsh-worker.mjs',
    find: '  if (!Number.isInteger(wanted) || wanted <= 0) return Number.POSITIVE_INFINITY;',
    replace: '  if (!Number.isInteger(wanted) || wanted <= 0) return 6;',
    test: 'dsh-property-worker.test.mjs',
    property: 'worker concurrency and queue',
  },
  {
    id: 'settings-endpoint-reuse',
    fix: '4af797f9f',
    bug: 'the settings endpoint is rebuilt on every ensure, closing a live endpoint the CLI is using',
    file: 'src/dsh-settings-api.mjs',
    find: '    if (current && !current.closed && current.client === client) return current;',
    replace: '    if (false) return current;',
    test: 'dsh-property-settings.test.mjs',
    property: 'settings endpoint lifetime',
  },
  {
    id: 'sessionid-filter',
    fix: '0cdd057ab',
    bug: 'another session\'s frames (text, usage, turn/end) leak into the attached root turn',
    file: 'src/runtime/drivers/dsh.mjs',
    find: '    if (frame.params?.sessionId !== attached.sessionId) return;',
    replace: '',
    test: 'dsh-property-driver.test.mjs',
    property: 'sessionId filter',
  },
  {
    id: 'lease-deadline',
    fix: '387e5cc1e',
    bug: 'the lease transport drops the request deadline, so a long model step looks like a lost connection',
    file: 'src/runtime/drivers/dsh.mjs',
    find: `    lease.request(frame.method, frame.params ?? {}, timeoutMs)
      .then(result => this._emit(`,
    replace: `    lease.request(frame.method, frame.params ?? {})
      .then(result => this._emit(`,
    test: 'dsh-property-driver.test.mjs',
    property: 'deadline through the lease transport',
  },
  {
    id: 'restart-once',
    fix: '9e7dc3875',
    bug: 'an unexpected DSH loss restarts the client on every loss instead of once',
    file: 'src/daemon.mjs',
    find: '        if (this.dshRestarts >= 1) {',
    replace: '        if (false) {',
    test: 'dsh-property-restart.test.mjs',
    property: 'connection lost restart once',
  },
  {
    id: 'managed-versioned-fallback',
    fix: '69919ea9e',
    bug: 'a stale fixed install hides a matching versioned install, so the upgrade is stranded',
    file: '../../managed-dsh.cjs',
    find: `      const versioned = path.join(root, version);
      if (!fs.existsSync(path.join(versioned, 'node_modules'))) throw error;
      return installedDshBin(versioned, version);`,
    replace: '      throw error;',
    test: 'dsh-property-managed.test.mjs',
    property: 'managed dsh resolution',
  },
];

function copyTree(source, target) {
  fs.cpSync(source, target, {
    recursive: true,
    filter: (entry) => path.basename(entry) !== 'node_modules',
  });
  fs.symlinkSync(path.join(superagentDir, 'node_modules'), path.join(target, 'node_modules'), 'dir');
}

function runTest(root, testFile, timeoutMs = 120_000) {
  const result = spawnSync(process.execPath, ['--test', `test/${testFile}`], {
    cwd: path.join(root, 'packages', 'daemon'),
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, NODE_OPTIONS: '' },
  });
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return { status: result.status, output, error: result.error, signal: result.signal };
}

function firstCounterexample(output) {
  const lines = output.split('\n');
  const index = lines.findIndex((line) => line.includes('Error: property "'));
  if (index < 0) return output.trim().split('\n').slice(-6).join('\n');
  return lines.slice(index, index + 5).join('\n').trim();
}

function main() {
  const args = process.argv.slice(2);
  const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : null;
  const asJson = args.includes('--json');
  const selected = only ? MUTATIONS.filter((mutation) => mutation.id === only) : MUTATIONS;

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-reverse-'));
  const root = path.join(scratch, 'superagent');
  const report = [];
  let baselineChecked = null;
  try {
    copyTree(superagentDir, root);
    // The scratch tree must be green before any mutation: a red result is then
    // attributable to the mutation, not to the copy.
    for (const testFile of [...new Set(selected.map((mutation) => mutation.test))]) {
      const baseline = runTest(root, testFile);
      if (baseline.status !== 0) {
        throw new Error(`baseline ${testFile} is not green in the scratch tree (status=${baseline.status}, signal=${baseline.signal}, error=${baseline.error}, bytes=${baseline.output.length}, root=${root}):\n${baseline.output.slice(-4000)}`);
      }
    }
    baselineChecked = [...new Set(selected.map((mutation) => mutation.test))];

    for (const mutation of selected) {
      const file = path.join(root, 'packages', 'daemon', mutation.file);
      const original = fs.readFileSync(file, 'utf8');
      if (!original.includes(mutation.find)) {
        report.push({ ...mutation, applied: false, red: false, reason: 'mutation target not found' });
        continue;
      }
      fs.writeFileSync(file, original.replace(mutation.find, mutation.replace));
      let run;
      try {
        run = runTest(root, mutation.test);
      } finally {
        fs.writeFileSync(file, original);
      }
      const red = run.status !== 0 && /property "[^"]+" failed/.test(run.output);
      report.push({
        id: mutation.id,
        fix: mutation.fix,
        bug: mutation.bug,
        file: mutation.file,
        test: mutation.test,
        property: mutation.property,
        applied: true,
        red,
        counterexample: red ? firstCounterexample(run.output) : null,
      });
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  if (asJson) {
    console.log(JSON.stringify({ baselineChecked, mutations: report }, null, 2));
  } else {
    console.log(`baseline green: ${baselineChecked.join(', ')}`);
    for (const entry of report) {
      console.log(`\n## ${entry.id} (${entry.fix})`);
      console.log(`bug: ${entry.bug}`);
      console.log(`test: ${entry.test} — property "${entry.property}"`);
      if (!entry.applied) { console.log(`NOT APPLIED: ${entry.reason}`); continue; }
      console.log(`result: ${entry.red ? 'RED (expected)' : 'GREEN (unexpected)'}`);
      if (entry.counterexample) console.log(entry.counterexample);
    }
    const red = report.filter((entry) => entry.red).length;
    console.log(`\nsummary: ${red}/${report.length} mutations turned the property red`);
    if (red !== report.length) process.exitCode = 1;
  }
}

main();
