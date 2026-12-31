import assert from 'node:assert/strict';
import test from 'node:test';
import { ok, recordingFetch } from './helpers/module-dom.mjs';
import {
  initHitlI18n,
  card,
  chooseDirectory,
  click,
  directoryFetch,
  input,
  mountHitl,
  settle,
  submit,
} from './helpers/console-hitl.mjs';

test('a selected destination missing at submit time needs a writable parent and is sent without creating it', async () => {
  await initHitlI18n('en');
  const parent = 'viking://resources/output';
  const destination = `${parent}/team`;
  let writable = false;
  const fetch = recordingFetch(({ path, uri }) => {
    if (path.endsWith('/fs/ls')) return ok([{ uri: destination, isDir: true }]);
    return uri === parent
      ? ok({ uri, isDir: true, access: writable ? 'manage' : 'read' })
      : new Response(null, { status: 404 });
  });
  const view = await mountHitl([card('compile_target', 'Target')], {
    fetch,
    locale: 'en-US',
  });
  try {
    await view.start();
    await chooseDirectory(view, destination);
    await submit(view);
    await settle();
    assert.match(view.container.textContent, /not writable/);
    assert.equal(view.requests.length, 1);
    writable = true;
    await submit(view);
    await settle();
    assert.equal(fetch.countOf('/api/v1/fs/mkdir'), 0);
    assert.equal(
      JSON.parse(view.requests[1].text).answers[0].value,
      destination,
    );
  } finally {
    await view.unmount();
  }
});

test('the save picker creates and selects a child after rechecking its parent', async () => {
  await initHitlI18n('en', {
    console_hitl_create_directory_exists: 'Duplicate folder fixture',
  });
  const readOnly = 'viking://resources/read-only';
  const parent = 'viking://resources/output';
  const destination = `${parent}/team-wiki`;
  let writable = true;
  let created = false;
  const fetch = recordingFetch(({ path, uri, body }) => {
    if (path.endsWith('/fs/ls'))
      return created
        ? new Response(null, { status: 503 })
        : ok([readOnly, parent].map((uri) => ({ uri, isDir: true })));
    if (path.endsWith('/fs/mkdir')) {
      if (body.uri === `${parent}/existing`)
        return new Response(null, { status: 409 });
      created = true;
      return ok(null);
    }
    return ok({
      uri,
      isDir: true,
      access: uri === readOnly || !writable ? 'read' : 'manage',
    });
  });
  const view = await mountHitl([card('compile_target', 'Target')], {
    fetch,
    locale: 'en-US',
  });
  try {
    await view.start();
    const picker = await chooseDirectory(view, readOnly, false);
    const openCreate = picker.querySelector(
      '.ov-context-picker__footer-start button',
    );
    assert.equal(openCreate.textContent, '＋New subdirectory');
    assert.equal(openCreate.disabled, true);
    await click(picker.querySelector(`[data-file-tree-row-id="${parent}"]`));
    await settle();
    assert.equal(openCreate.disabled, false);
    await click(openCreate);
    const form = document.querySelector(
      '.ov-viking-bot__create-directory form',
    );
    const name = form.querySelector('[name=directory-name]');
    const create = form.querySelector('button[type=submit]');
    assert.match(
      form.textContent,
      /Parent directory: viking:\/\/resources\/output/,
    );

    await input(name, 'nested/name');
    await click(create);
    assert.match(form.textContent, /Enter one directory name/);
    assert.equal(fetch.countOf('/api/v1/fs/mkdir'), 0);

    writable = false;
    await input(name, 'team-wiki');
    await click(create);
    await settle();
    assert.match(form.textContent, /This directory is read-only/);
    assert.equal(fetch.countOf('/api/v1/fs/mkdir'), 0);

    writable = true;
    await input(name, 'existing');
    await click(create);
    await settle();
    assert.match(form.textContent, /Duplicate folder fixture/);
    await input(name, 'team-wiki');
    await click(create);
    await settle();
    assert.equal(
      document.querySelector('.ov-viking-bot__create-directory'),
      null,
    );
    const returnedPicker = document.querySelector('.ov-context-picker');
    assert.ok(returnedPicker);
    await click(
      returnedPicker.querySelector(
        '.ov-context-picker__actions button:last-child',
      ),
    );
    assert.equal(document.querySelector('.ov-context-picker'), null);
    assert.equal(
      view.container.querySelector('.ov-viking-bot__compile-target button')
        .textContent,
      `Save to ${destination}`,
    );
    assert.equal(fetch.countOf('/api/v1/fs/mkdir'), 2);
    assert.deepEqual(
      fetch.calls.findLast(({ path }) => path.endsWith('/fs/mkdir')).body,
      { uri: destination },
    );
    assert.equal(view.requests.length, 1);
    await submit(view);
    await settle();
    assert.equal(
      JSON.parse(view.requests[1].text).answers[0].value,
      destination,
    );
  } finally {
    await view.unmount();
  }
});

test('an unreadable sole Skill remains empty and can be cancelled', async () => {
  await initHitlI18n('zh');
  const skill = 'viking://system/skills/daily-report/SKILL.md';
  const view = await mountHitl(
    [
      card('compile_skill', 'Skill', {
        candidates: [{ uri: skill, label: '日报' }],
      }),
      card('compile_output_type', 'Output', {
        options: [
          { value: 'wiki', label: 'Wiki' },
          { value: 'markdown', label: '日报' },
        ],
      }),
    ],
    {
      fetch: directoryFetch([], (uri) => ({
        uri,
        isDir: false,
        access: 'denied',
      })),
    },
  );
  try {
    await view.start();
    assert.doesNotMatch(
      view.container.querySelector('.ov-viking-bot__compile-selector-path')
        .textContent,
      /^viking:\/\//,
    );
    assert.equal(
      view.container.querySelector('button[type=submit]').disabled,
      true,
    );
    await click(
      view.container.querySelector('.ov-viking-bot__interaction-close'),
    );
    assert.equal(view.props.interaction, undefined);
    assert.equal(view.requests.length, 1);
  } finally {
    await view.unmount();
  }
});
