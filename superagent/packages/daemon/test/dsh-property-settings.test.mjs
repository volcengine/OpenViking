// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Property tests for the daemon's DSH settings endpoint (SPEC §10 D7): it lives
// as long as the daemon, is reused while its client lives, is replaced when the
// client is replaced, and a concurrent ensure starts exactly one server.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DSH_SETTINGS_ENDPOINT_FILE, DSH_SETTINGS_ENDPOINT_VERSION,
  DshSettingsClient, ensureDshSettingsApi, readDshSettingsEndpoint, startDshSettingsApi,
} from '../src/dsh-settings-api.mjs';
import { DSH_BRIDGE_ID, DSH_BRIDGE_VERSION } from '../src/dsh-contract.mjs';
import { DSH_PROTOCOL } from '../src/dsh-runtime.mjs';
import { DSH_BRIDGE_CLI_METHODS } from '../src/dsh-runtime.mjs';
import { checkProperty, dropOne } from './fixtures/dsh-property-gen.mjs';

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

function endpointFixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-property-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let sequence = 0;
  return {
    root,
    dataDir: () => {
      sequence += 1;
      return path.join(root, `data-${sequence}`);
    },
  };
}

function fakeClient() {
  const requests = [];
  return {
    requests,
    running: true,
    async request(method, params) {
      requests.push({ method, params });
      if (method === 'superagent/hello') {
        return {
          bridge: DSH_BRIDGE_ID, version: DSH_BRIDGE_VERSION,
          protocol: DSH_PROTOCOL,
          methods: [...DSH_BRIDGE_CLI_METHODS],
        };
      }
      return {};
    },
  };
}

test('property: the endpoint is reused per client and replaced with the client', async (t) => {
  const { dataDir } = endpointFixture(t);
  await checkProperty({
    name: 'settings endpoint lifetime',
    seed: 0x5e770000,
    runs: 24,
    gen: (rng) => {
      const steps = [];
      const length = rng.int(1, 8);
      for (let i = 0; i < length; i += 1) {
        steps.push(rng.pick(['ensureSame', 'ensureOther', 'ensureSame', 'ensureCurrent', 'lose']));
      }
      return { steps };
    },
    shrink: (input) => dropOne(input.steps).map((steps) => ({ steps })),
    async check({ steps }) {
      const dir = dataDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const clients = [];
      let current = null;
      let handle = null;
      // Every endpoint this case starts is closed, including one an assertion
      // rejects before it is adopted.
      const open = new Set();
      const track = (value) => { if (value) open.add(value); return value; };
      try {
        for (let index = 0; index < steps.length; index += 1) {
          const step = steps[index];
          if (step === 'ensureCurrent') {
            if (!current) { current = fakeClient(); clients.push(current); }
            handle = track(await ensureDshSettingsApi({ current: handle, client: current, config: { dataDir: dir }, logger: quiet }));
            assert.equal(handle.client, current);
            continue;
          }
          if (step === 'ensureSame') {
            if (!current) { current = fakeClient(); clients.push(current); }
            const before = handle;
            handle = track(await ensureDshSettingsApi({ current: handle, client: current, config: { dataDir: dir }, logger: quiet }));
            if (before) {
              assert.equal(handle, before, 'the same live client keeps its endpoint');
              assert.equal(handle.closed, false);
            } else {
              assert.equal(handle.client, current);
            }
            continue;
          }
          if (step === 'ensureOther') {
            const previous = handle;
            current = fakeClient();
            clients.push(current);
            handle = track(await ensureDshSettingsApi({ current: handle, client: current, config: { dataDir: dir }, logger: quiet }));
            assert.equal(handle.client, current, 'a replaced client gets an endpoint of its own');
            if (previous) {
              assert.equal(previous.closed, true, 'the replaced client endpoint is closed');
              assert.notEqual(handle, previous);
            }
            continue;
          }
          // lose: the DSH connection drops; the endpoint must survive it.
          if (!handle) continue;
          const before = handle;
          const client = handle.client;
          // The real client reports a lost process; the endpoint handler reads
          // the client when a request arrives. Nothing in the endpoint closes.
          client.running = false;
          const endpoint = readDshSettingsEndpoint({ dataDir: dir });
          assert.ok(endpoint, 'the endpoint stays published while DSH is down');
          assert.equal(handle.closed, false);
          assert.equal(handle, before);
          client.running = true;
        }
        // After any sequence, the published endpoint names the live server.
        if (handle) {
          const endpoint = readDshSettingsEndpoint({ dataDir: dir });
          assert.ok(endpoint, 'a live endpoint is discoverable');
          assert.equal(endpoint.port, handle.port);
          assert.equal(endpoint.token, handle.token);
          assert.equal(endpoint.pid, process.pid);
          // The CLI reaches it through the same loopback surface.
          const cli = await DshSettingsClient.connect({ dataDir: dir });
          assert.ok(cli, 'the CLI finds the daemon endpoint');
          const hello = await cli.hello();
          assert.equal(hello.bridge, DSH_BRIDGE_ID);
          assert.equal(hello.version, DSH_BRIDGE_VERSION);
        }
      } finally {
        for (const item of open) await item.close().catch(() => {});
      }
    },
  });
});

test('property: concurrent ensures start one server and a dead endpoint is absent', async (t) => {
  const { dataDir } = endpointFixture(t);
  await checkProperty({
    name: 'settings endpoint concurrency and discovery',
    seed: 0xc0c00000,
    runs: 12,
    gen: (rng) => ({ parallel: rng.int(2, 5), token: rng.string('abcdef', 4, 8) }),
    shrink: (input) => [{ ...input, parallel: 2 }],
    async check({ parallel, token }) {
      const dir = dataDir();
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      let starts = 0;
      const started = [];
      const start = async (options) => {
        starts += 1;
        const handle = await startDshSettingsApi({ ...options, logger: quiet });
        started.push(handle);
        return handle;
      };
      try {
        const client = fakeClient();
        const handles = await Promise.all(Array.from({ length: parallel }, () => ensureDshSettingsApi({
          current: null, client, config: { dataDir: dir }, logger: quiet, start,
        })));
        assert.equal(starts, 1, 'concurrent ensures start exactly one server');
        for (const handle of handles) assert.equal(handle, handles[0]);
        assert.equal(handles[0].closed, false);
        const endpoint = readDshSettingsEndpoint({ dataDir: dir });
        assert.ok(endpoint);

        // A leftover document that names a dead pid or a malformed payload
        // counts as absent: the CLI must not try to reach it.
        const file = path.join(dir, DSH_SETTINGS_ENDPOINT_FILE);
        const valid = JSON.parse(fs.readFileSync(file, 'utf8'));
        assert.equal(valid.version, DSH_SETTINGS_ENDPOINT_VERSION);
        const cases = [
          { ...valid, pid: 999_999_999 },
          { ...valid, version: 2 },
          { ...valid, port: 0 },
          { ...valid, port: 70_000 },
          { ...valid, token: token },
          { ...valid, token: 'not-hex' },
          { ...valid, token: undefined },
          { ...valid, pid: undefined },
        ];
        for (const candidate of cases) {
          fs.writeFileSync(file, JSON.stringify(candidate));
          assert.equal(readDshSettingsEndpoint({ dataDir: dir }), null,
            `a leftover document is absent: ${JSON.stringify(candidate).slice(0, 80)}`);
        }
        fs.writeFileSync(file, 'not json');
        assert.equal(readDshSettingsEndpoint({ dataDir: dir }), null);
      } finally {
        for (const handle of started) await handle.close().catch(() => {});
      }
    },
  });
});
