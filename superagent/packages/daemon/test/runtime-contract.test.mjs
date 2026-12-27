// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { createRuntimeFactories } from '../src/runtime-factory.mjs';
import { RUNTIME_IDS } from '../src/runtime-catalog.mjs';
import { RUNTIME_METHODS, RUNTIME_PROPERTIES } from '../src/runtime/contract.mjs';
import { Store } from '../src/store.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// 'string|null' accepts a string or null; 'object' never accepts null.
function hasType(value, type) {
  return type.split('|').some((name) => (name === 'null' ? value === null : value !== null && typeof value === name));
}

describe('runtime contract', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-contract-'));
  const store = new Store(path.join(directory, 'state.sqlite3'), quietLogger);
  const config = {
    workspace: directory, dataDir: directory, profile: 'test-profile', connectors: ['lark'],
    actionSocketPath: path.join(directory, 'actions.sock'), sendTimeoutMs: 5_000, maxReplyChars: 1_000,
  };
  const factories = createRuntimeFactories(config, store, quietLogger);
  after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  for (const id of RUNTIME_IDS) {
    it(`${id}: the factory's object has every member, with its type, before start`, () => {
      const cognition = store.initializeCognition(id, `${id}-token`);
      const runtime = factories[id]({
        authorityToken: cognition.authorityToken, cognitionEpoch: cognition.epoch,
        onTurnSucceeded() {}, onTurnFailed() {}, onTurnAbandoned() {}, onAvailable() {},
      });
      assert.equal(runtime.runtime, id);
      for (const [name, type] of Object.entries(RUNTIME_PROPERTIES)) {
        assert.ok(hasType(runtime[name], type), `${id}.${name} is ${type}, got ${JSON.stringify(runtime[name])}`);
      }
      for (const name of RUNTIME_METHODS) {
        assert.equal(typeof runtime[name], 'function', `${id}.${name}() exists`);
      }
    });
  }
});
