// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { onboardingPrompt, rolePresetText } from '../src/conversation-policy.mjs';
import { normalizeEvent } from '../src/event.mjs';
import { ONBOARDING_PROMPT_URI, ONBOARDING_PROMPT_VERSION, finishesIntroduction, introducesItself, isWelcomeEvent, onboardingPromptFile,
  readTodo, recordWelcome, removeIntroduction, seedOnboardingPrompt, welcomeEvent } from '../src/onboarding.mjs';

const SOUL = 'viking://~/SOUL.md';
const TODO = 'viking://~/resources/onboarding/todo.md';

function fakeOV(files = {}) {
  const writes = [];
  return { files, writes, async json(route, body) {
    if (body) {
      writes.push(body);
      files[body.uri] = body.content;
      return { result: {} };
    }
    const uri = new URL(route, 'http://ov').searchParams.get('uri');
    if (!(uri in files)) throw Object.assign(new Error('not found'), { httpStatus: 404 });
    return { result: files[uri], meta: { timestamp_version: 7 } };
  } };
}

it('ships a prompt whose version goes up with every change to it', () => {
  const [header] = onboardingPromptFile(onboardingPrompt()).split('\n');
  // Changed agent/onboarding.md? Raise ONBOARDING_PROMPT_VERSION and put the new line here.
  assert.equal(header, '<!-- ovsa-onboarding v1 cca73fba3dc3d85e -->');
  assert.doesNotMatch(onboardingPrompt(), /\{\{/);
  // The task notes it spells out fit task_create's limit.
  const notes = [...onboardingPrompt().matchAll(/as its note: "([^"]+)"/g)];
  assert.ok(notes.length && notes.every(([, note]) => note.length <= 400));
});

it('creates the prompt, updates an unedited older copy and leaves every other one alone', async () => {
  const text = 'new text';
  const seed = (content) => {
    const ov = fakeOV(content === undefined ? {} : { [ONBOARDING_PROMPT_URI]: content });
    return seedOnboardingPrompt(ov, text).then((outcome) => ({ outcome, writes: ov.writes }));
  };
  const created = await seed();
  assert.equal(created.outcome, 'created');
  assert.equal(created.writes[0].mode, 'create');
  assert.equal(created.writes[0].content, onboardingPromptFile(text));
  const updated = await seed(onboardingPromptFile('old text', ONBOARDING_PROMPT_VERSION - 1));
  assert.equal(updated.outcome, 'updated');
  assert.deepEqual([updated.writes[0].mode, updated.writes[0].expected_timestamp_version], ['replace', 7]);
  for (const [content, outcome] of [
    [onboardingPromptFile(text), 'current'],
    [onboardingPromptFile('from a newer release', ONBOARDING_PROMPT_VERSION + 1), 'current'],
    [onboardingPromptFile('old text', 0).replace('old', 'my own'), 'edited'],
    ['my own prompt', 'edited'], ['', 'edited'],
  ]) assert.deepEqual(await seed(content), { outcome, writes: [] });
  await assert.rejects(seedOnboardingPrompt({ json: async () => { throw new Error('down'); } }, text), /down/);
});

it('knows when the introduction is over', () => {
  for (const [input, expected] of [
    [{ uri: TODO, content: '- [x] Welcome\n- 筹备一场读书会' }, true],
    [{ uri: 'viking://user/me/resources/onboarding/todo.md', content: '- [X] Skipped' }, true],
    [{ uri: TODO, content: '- [x] Project\n- [ ] Brief' }, false],
    [{ uri: TODO, content: 'nothing yet' }, false],
    [{ uri: TODO, content: '- [x] Welcome', mode: 'append' }, false],
    [{ uri: 'viking://~/resources/todo.md', content: '- [x] Welcome' }, false],
  ]) assert.equal(finishesIntroduction(input), expected, JSON.stringify(input));
});

it('takes only the marked section out of a soul in OpenViking, and leaves a local file alone', async (t) => {
  const own = '# 我的设定\n\n说话短一点。  \n\n';
  const block = /<!-- onboarding:start -->[\s\S]*?<!-- onboarding:end -->\n/.exec(rolePresetText('colleague'))[0];
  const ov = fakeOV({ [SOUL]: `${own}${block}\n## 其他\n` });
  assert.equal(await removeIntroduction(ov, SOUL), true);
  assert.equal(ov.files[SOUL], `${own}## 其他\n`);
  assert.equal(ov.writes[0].expected_timestamp_version, 7);
  assert.equal(await removeIntroduction(ov, SOUL), false);
  assert.equal(await removeIntroduction(fakeOV(), SOUL), false);
  assert.equal(ov.writes.length, 1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onboarding-soul-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'SOUL.md');
  fs.writeFileSync(file, own + block);
  assert.equal(await removeIntroduction(null, file), false);
  assert.equal(fs.readFileSync(file, 'utf8'), own + block);
});

it('asks for the welcome once, in the language of the setup, and records it in that language', async () => {
  const event = welcomeEvent('en', 2, 5);
  assert.deepEqual([event.id, welcomeEvent('zh').id], ['onboarding:welcome:2', 'onboarding:welcome:1']);
  assert.match(event.content.text, /MUST read viking:\/\/~\/resources\/onboarding\/prompt\.md.*done in English/);
  assert.equal(normalizeEvent(event).kind, 'welcome.due');
  assert.equal(isWelcomeEvent({ connector_instance: 'onboarding', kind: 'welcome.due' }), true);
  assert.equal(isWelcomeEvent({ connector_instance: 'timer', kind: 'reminder.due' }), false);
  for (const role of ['colleague', 'qa']) assert.equal(introducesItself(rolePresetText(role)), true);
  assert.equal(introducesItself('my own soul'), false);
  for (const [language, title] of [['zh', '进阶用法'], ['en', 'Advanced examples']]) {
    const ov = fakeOV();
    assert.equal(await readTodo(ov), null);
    await recordWelcome(ov, language);
    assert.match(ov.files[TODO], new RegExp(`^## ${title}$`, 'm'));
    // The welcome alone is not the end: a first task is.
    assert.equal(finishesIntroduction({ uri: TODO, content: ov.files[TODO] }), false);
    assert.equal(finishesIntroduction({ uri: TODO, content: ov.files[TODO].replace('- [ ]', '- [x]') }), true);
  }
});
