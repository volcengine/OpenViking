// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { installedWorkerSkills, loadUsableWorkerProfiles, loadWorkerProfiles, validateWorkerProfiles, workerModelProblem } from '../src/worker-profiles.mjs';

const base = (over = {}) => ({ id: 'dev', description: 'Implement features', runtime: 'claude', ...over });

// Isolate both skill roots on Windows and POSIX.
function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-worker-profiles-'));
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const previous = process.env[key];
  process.env[key] = dir;
  t.after(() => {
    if (previous === undefined) delete process.env[key]; else process.env[key] = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

describe('worker profiles', () => {
  it('discovers only selectable skills and prefers .agents without leaking instructions', (t) => {
    const root = home(t);
    for (const source of ['.agents', '.codex']) {
      const directory = path.join(root, source, 'skills', 'review');
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'SKILL.md'), '---\r\ndescription: "From ' + source + '"\r\n---\r\nprivate body');
    }
    assert.deepEqual(installedWorkerSkills(), [{ name: 'review', description: 'From .agents', source: '.agents' }]);
  });

  it('supports inherited runtime and rejects invalid enabled flags', () => {
    assert.doesNotThrow(() => validateWorkerProfiles([base({ runtime: 'inherit', enabled: false })]));
    assert.throws(() => validateWorkerProfiles([base({ enabled: 'no' })]), /enabled/);
  });

  it('validates the shape of the list: at most 16 profiles, 32 KiB in all', () => {
    assert.deepEqual(validateWorkerProfiles([]), []);
    assert.throws(() => validateWorkerProfiles(Array.from({ length: 17 }, (_, i) => base({ id: `p${i}` }))), /at most 16 profiles/);
    assert.doesNotThrow(() => validateWorkerProfiles(Array.from({ length: 16 }, (_, i) => base({ id: `p${i}` }))));
    const big = Array.from({ length: 16 }, (_, i) => base({ id: `p${i}`, instructions: 'x'.repeat(3000) }));
    assert.throws(() => validateWorkerProfiles(big), /exceeds 32 KiB/);
  });

  it('allows one profile per id and only known fields', () => {
    assert.throws(() => validateWorkerProfiles([base(), base()]), /id is invalid or repeated/);
    for (const id of ['', 'bad id', '-x', 'a'.repeat(65), '中文']) {
      assert.throws(() => validateWorkerProfiles([base({ id })]), /id is invalid or repeated/, id);
    }
    assert.throws(() => validateWorkerProfiles([base({ instruction: 'typo' })]), /unknown field instruction/);
    assert.throws(() => validateWorkerProfiles([base({ description: 'two\nlines' })]), /description must be one line/);
    assert.throws(() => validateWorkerProfiles([base({ description: 'x'.repeat(241) })]), /description must be one line/);
  });

  it('needs a worker runtime and a model that runtime takes', () => {
    assert.throws(() => validateWorkerProfiles([base({ runtime: 'opencode' })]), /must name a worker runtime/);
    assert.throws(() => validateWorkerProfiles([base({ runtime: 'Claude' })]), /must name a worker runtime/);
    assert.throws(() => validateWorkerProfiles([base({ model: '--help' })]), /model is invalid for claude/);
    assert.throws(() => validateWorkerProfiles([base({ runtime: 'codex', model: 'opus' })]), /model is invalid for codex/);
    assert.doesNotThrow(() => validateWorkerProfiles([base({ model: 'opus' })]));
    assert.throws(() => validateWorkerProfiles([base({ effort: 'ultra' })]), /effort is invalid for claude/);
    assert.equal(workerModelProblem('opus', 'claude'), null);
    assert.match(workerModelProblem('opus', 'codex'), /"opus" is a claude model/);
  });

  it('takes role text inline or from one local file, never both', () => {
    assert.doesNotThrow(() => validateWorkerProfiles([base({ instructions: 'Reproduce first.' })]));
    assert.throws(() => validateWorkerProfiles([base({ instructions: '   ' })]), /instructions must be nonempty/);
    assert.throws(() => validateWorkerProfiles([base({ instructions: 'x'.repeat(4097) })]), /instructions must be nonempty/);
    assert.doesNotThrow(() => validateWorkerProfiles([base({ instructionsFile: '~/role.md' })]));
    assert.doesNotThrow(() => validateWorkerProfiles([base({ instructionsFile: '/etc/role.md' })]));
    assert.throws(() => validateWorkerProfiles([base({ instructionsFile: 'role.md' })]), /instructionsFile needs an absolute path/);
    assert.throws(() => validateWorkerProfiles([base({ instructionsFile: '~/role.md', instructions: 'x' })]), /cannot be combined/);
  });

  it('accepts up to 12 distinct skill names or SKILL.md paths', () => {
    assert.doesNotThrow(() => validateWorkerProfiles([base({ skills: ['sql-review', '~/team/metrics/SKILL.md'] })]));
    assert.throws(() => validateWorkerProfiles([base({ skills: ['a', 'a'] })]), /skills must list up to 12/);
    assert.throws(() => validateWorkerProfiles([base({ skills: ['../etc'] })]), /skills must list up to 12/);
    assert.throws(() => validateWorkerProfiles([base({ skills: Array.from({ length: 13 }, (_, i) => `s${i}`) })]), /skills must list up to 12/);
  });

  it('loads instructions from the file and resolves a skill name under either agent home', (t) => {
    const dir = home(t);
    const role = path.join(dir, 'role.md');
    fs.writeFileSync(role, '  Reproduce first.  ');
    const skill = path.join(dir, '.codex', 'skills', 'sql-review', 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, '# sql-review');
    const [loaded] = loadWorkerProfiles(JSON.stringify([base({ instructionsFile: role, skills: ['sql-review'] })]));
    assert.equal(loaded.instructions, 'Reproduce first.');
    assert.equal(loaded.instructionsFile, role);
    assert.deepEqual(loaded.skills, [skill], 'a skill name resolves under .agents or .codex');
  });

  it('prefers the .agents skill over the .codex one of the same name', (t) => {
    const dir = home(t);
    for (const root of ['.agents', '.codex']) {
      const skill = path.join(dir, root, 'skills', 'sql-review', 'SKILL.md');
      fs.mkdirSync(path.dirname(skill), { recursive: true });
      fs.writeFileSync(skill, root);
    }
    const [loaded] = loadWorkerProfiles(JSON.stringify([base({ skills: ['sql-review'] })]));
    assert.equal(loaded.skills[0], path.join(dir, '.agents', 'skills', 'sql-review', 'SKILL.md'));
  });

  it('refuses a missing or oversized instructions file and a missing skill', (t) => {
    const dir = home(t);
    assert.throws(() => loadWorkerProfiles(JSON.stringify([base({ instructionsFile: path.join(dir, 'missing.md') })])),
      /dev: missing instructions file .*missing\.md/);
    const big = path.join(dir, 'big.md');
    fs.writeFileSync(big, 'x'.repeat(16 * 1024 + 1));
    assert.throws(() => loadWorkerProfiles(JSON.stringify([base({ instructionsFile: big })])), /up to 16 KiB/);
    assert.throws(() => loadWorkerProfiles(JSON.stringify([base({ skills: ['missing-skill'] })])), /dev: missing skill missing-skill/);
    assert.throws(() => loadWorkerProfiles('not json'), /must be a JSON array/);
    assert.deepEqual(loadWorkerProfiles(''), []);
  });

  it('leaves out at daemon start a profile whose file cannot be read, and keeps the rest', (t) => {
    const dir = home(t);
    const skill = path.join(dir, '.agents', 'skills', 'sql-review', 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, 'Review SQL');
    const missing = path.join(dir, 'missing.md');
    const raw = JSON.stringify([
      base({ id: 'data', skills: ['sql-review'] }),
      base({ id: 'gone', skills: ['sql-review', 'missing-skill'] }),
      base({ id: 'role', instructionsFile: missing }),
    ]);
    const { profiles, unavailable } = loadUsableWorkerProfiles(raw);
    assert.deepEqual(profiles.map(({ id, skills }) => [id, skills]), [['data', [skill]]]);
    assert.deepEqual(unavailable, [
      { id: 'gone', reason: 'missing skill missing-skill' },
      { id: 'role', reason: `missing instructions file ${missing}` },
    ]);
    // The console checks a list before it saves it: there one file still
    // refuses the whole list. A malformed list stops the daemon as before.
    assert.throws(() => loadWorkerProfiles(raw), /gone: missing skill missing-skill/);
    assert.throws(() => loadUsableWorkerProfiles('not json'), /must be a JSON array/);
    assert.deepEqual(loadUsableWorkerProfiles(''), { profiles: [], unavailable: [] });
  });
});
