// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { profileRuntimeChoice, profileValues, workerDefaultsChange, workerEfforts, workerSettingsChange } from '../console/worker-profiles.js';

const defaults = {
  router: { runtime: 'codex', model: 'router-model', effort: 'high' },
  runtime: '', revision: 'before', fallback: 'off', slots: 6, reservedSlots: 0, taskChoice: 'off',
  overrides: { codex: { model: '', effort: 'medium' }, pi: { model: 'other-model', effort: '' } },
};

test('only an existing legacy profile may keep its inherited runtime', () => {
  const inherited = { runtime: 'inherit' };
  assert.equal(profileRuntimeChoice({}, null), '');
  assert.equal(profileRuntimeChoice(inherited, null), '');
  assert.equal(profileRuntimeChoice(inherited, inherited), 'inherit');
  assert.equal(profileRuntimeChoice({ runtime: 'pi' }, null), 'pi');
});

test('worker efforts use case-insensitive catalog ids and only unambiguous provider aliases', () => {
  const def = { efforts: ['low', 'high'] };
  const catalog = [{ id: 'a/small', efforts: ['low'] }];
  assert.deepEqual(workerEfforts(def, catalog, 'A/SMALL'), ['low']);
  assert.deepEqual(workerEfforts(def, catalog, 'small'), ['low']);
  assert.deepEqual(workerEfforts(def, [...catalog, { id: 'b/small' }], 'small'), def.efforts);
});

test('following a non-worker Router does not borrow model overrides', () => {
  const change = workerDefaultsChange({ ...defaults, router: { runtime: 'copilot' } }, { runtime: '' });
  assert.equal(change.model, '');
  assert.equal(change.effort, '');
});

test('inline Worker model changes preserve revision, inherited runtime and advanced settings', () => {
  assert.deepEqual(workerDefaultsChange(defaults, { model: 'router-model' }), {
    expected: 'before', runtime: '', model: 'router-model', effort: 'medium',
    fallback: 'off', taskChoice: 'off', slots: 6, reservedSlots: 0,
  });
  assert.equal(workerDefaultsChange(defaults, { effort: '' }).model, '');
  assert.equal(workerDefaultsChange(defaults, { effort: '' }).effort, '');
});

test('changing effort uses the selected Worker runtime and allows resetting its model', () => {
  const state = { ...defaults, runtime: 'pi', slots: null };
  assert.equal(workerDefaultsChange(state, { effort: 'low' }).model, 'other-model');
  assert.deepEqual(workerDefaultsChange(state, { effort: 'low', model: '' }), {
    expected: 'before', runtime: 'pi', model: '', effort: 'low',
    fallback: 'off', taskChoice: 'off', slots: null, reservedSlots: 0,
  });
  assert.equal(state.overrides.pi.model, 'other-model');
});

test('Worker effort choices respect model restrictions and retain runtime choices for custom ids', () => {
  const def = { efforts: ['low', 'medium', 'high'] };
  const catalog = [{ id: 'limited', efforts: ['low', 'high', 'ultra'] }, { id: 'any', efforts: [] }];
  assert.deepEqual(workerEfforts(def, catalog, 'limited'), ['low', 'high']);
  assert.deepEqual(workerEfforts(def, catalog, 'any'), def.efforts);
  assert.deepEqual(workerEfforts(def, catalog, 'custom'), def.efforts);
  assert.deepEqual(workerEfforts({}, catalog, 'any'), []);
});

test('switching Worker runtime restores the target overrides and preserves the old runtime', () => {
  const next = workerDefaultsChange(defaults, { runtime: 'pi' });
  assert.deepEqual(next, { expected: 'before', runtime: 'pi', model: 'other-model', effort: '',
    fallback: 'off', taskChoice: 'off', slots: 6, reservedSlots: 0 });
  const pinned = { ...defaults, runtime: 'pi' };
  const follow = workerDefaultsChange(pinned, { runtime: '' });
  assert.equal(follow.runtime, '');
  assert.equal(follow.model, '');
  assert.equal(follow.effort, 'medium');
  assert.equal(workerDefaultsChange(defaults, { runtime: 'codex' }).runtime, 'codex');
  assert.equal(pinned.overrides.pi.model, 'other-model');
});

test('inherited model labels never show a runtime id as the model or borrow a different runtime default', () => {
  const router = { runtime: 'pi', model: 'pi', resolvedModel: 'vendor/example' };
  const inherited = { runtime: 'inherit' };
  assert.equal(profileValues(inherited, 'pi', {}, router).model, 'vendor/example');
  assert.equal(profileValues(inherited, 'pi', {}, { ...router, resolvedModel: '' }).model, '');
  assert.equal(profileValues(inherited, 'codex', {}, router).model, '');
  assert.equal(profileValues(inherited, 'pi', {}, { ...router, model: 'explicit' }).model, 'explicit');
});

test('profile summary resolves each field against its own Worker runtime before following Router', () => {
  const { router, overrides } = defaults;
  assert.deepEqual(profileValues({ runtime: 'inherit' }, 'pi', overrides, router),
    { runtime: 'pi', model: 'other-model', effort: '' });
  assert.deepEqual(profileValues({ runtime: 'codex' }, 'pi', overrides, router),
    { runtime: 'codex', model: 'router-model', effort: 'medium' });
  assert.deepEqual(profileValues({ runtime: 'inherit', model: 'own', effort: 'low' }, 'codex', overrides, router),
    { runtime: 'codex', model: 'own', effort: 'low' });
  assert.deepEqual(profileValues({ runtime: 'claude' }, 'pi', overrides, router),
    { runtime: 'claude', model: '', effort: '' });
});

test('only a quota edit on a capable daemon uses the partial Worker update', () => {
  const state = { ...defaults, supportsSlotUpdate: true };
  const draft = { ...workerDefaultsChange(state, {}), slots: null, reset: false };
  assert.deepEqual(workerSettingsChange(state, draft), { expected: 'before', slots: null, reservedSlots: 0 });
  assert.deepEqual(workerSettingsChange(state, { ...draft, reservedSlots: null }),
    { expected: 'before', slots: null, reservedSlots: null });
  assert.equal(workerSettingsChange(defaults, draft), draft);
  for (const change of [{ model: 'new' }, { effort: '' }, { runtime: 'pi' }, { reset: true },
    { fallback: '' }, { taskChoice: 'on' }, { slots: state.slots }]) {
    const mixed = { ...draft, ...change };
    assert.equal(workerSettingsChange(state, mixed), mixed);
  }
});
