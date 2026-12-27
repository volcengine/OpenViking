// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { LEASE_MS, tryDeployLock } from '../src/deploy-lock.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-lock-'));

test('a live lock blocks a second deploy and is released once', async () => {
  const dir = tmp();
  const unlock = tryDeployLock(dir);
  assert.ok(unlock);
  assert.equal(tryDeployLock(dir), null);
  await unlock();
  const next = tryDeployLock(dir);
  assert.ok(next);
  await unlock(); // a second release must not remove the new holder's lock
  assert.ok(fs.existsSync(path.join(dir, 'deploy.lock')));
  await next();
});

test('a lock untouched past the 5 minute lease is taken over', async () => {
  const dir = tmp();
  const lock = path.join(dir, 'deploy.lock');
  fs.mkdirSync(lock);
  const old = new Date(Date.now() - LEASE_MS - 1000);
  fs.utimesSync(lock, old, old);
  const unlock = tryDeployLock(dir);
  assert.ok(unlock);
  assert.deepEqual(fs.readdirSync(dir), ['deploy.lock']);
  await unlock();
});

test('a stray file where the lock goes is taken over once it is past the lease', async () => {
  const dir = tmp();
  const lock = path.join(dir, 'deploy.lock');
  fs.writeFileSync(lock, '');
  assert.equal(tryDeployLock(dir), null, 'a fresh one is somebody\'s');
  const old = new Date(Date.now() - LEASE_MS - 1000);
  fs.utimesSync(lock, old, old);
  const unlock = tryDeployLock(dir);
  assert.ok(unlock);
  assert.ok(fs.statSync(lock).isDirectory());
  assert.deepEqual(fs.readdirSync(dir), ['deploy.lock']);
  await unlock();
});
