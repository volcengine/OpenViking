import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { act, createElement as h } from 'react';
import { createPortal } from 'react-dom';
import { mount, ok, settle, setTextarea } from './helpers/module-dom.mjs';

const { Console, OpenVikingProvider, createOvClient, presentCard } =
  await import(
    pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-overlays.js'))
  );
const { initI18n } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);
const fetch = async () => ok([]);
const interaction = {
  requestKey: 'name',
  request: { kind: 'text', question: 'Wiki name', multiline: false },
};
const frame = (mode, conversation) =>
  h(
    OpenVikingProvider,
    { fetch },
    h(Console, {
      mode,
      conversation: {
        messages: [],
        slots: { composer: false },
        ...conversation,
      },
    }),
  );
const click = async (node) =>
  act(async () => {
    assert.ok(node);
    node.focus();
    node.click();
  });

function BodyPortal() {
  return createPortal(
    h('input', { 'aria-label': 'Portaled clarification' }),
    document.body,
  );
}

test('the command panel mounts on its first visit and keeps its draft when hidden', async () => {
  const host = await mount(frame('conversation', {}));
  try {
    const panel = host.container.querySelector('[id$="-command"]');
    assert.ok(panel);
    assert.equal(panel.querySelector('textarea'), null);

    await host.render(frame('command', {}));
    const input = panel.querySelector('textarea');
    assert.ok(input);
    await setTextarea(input, 'ls viking://resources');

    await host.render(frame('conversation', {}));
    assert.equal(panel.hidden, true);
    assert.equal(panel.querySelector('textarea'), input);

    await host.render(frame('command', {}));
    assert.equal(input.value, 'ls viking://resources');
  } finally {
    await host.unmount();
  }
});

test('a controlled Console removes a host body portal while conversation is inactive', async () => {
  const conversation = { interaction, slots: { interaction: h(BodyPortal) } };
  const host = await mount(frame('conversation', conversation));
  try {
    assert.ok(document.querySelector('[aria-label="Portaled clarification"]'));
    await host.render(frame('command', conversation));
    assert.equal(
      document.querySelector('[aria-label="Portaled clarification"]'),
      null,
    );
    const terminal = host.container.querySelector('textarea');
    await act(async () => terminal.focus());
    await settle();
    assert.equal(document.activeElement === terminal, true);
    await host.render(frame('conversation', conversation));
    assert.ok(document.querySelector('[aria-label="Portaled clarification"]'));
  } finally {
    await host.unmount();
  }
});

test('inactive Skill upload releases its focus and body lock while its inline answer is retained', async () => {
  await initI18n('en');
  const initialOverflow = document.body.style.overflow;
  const client = createOvClient({ fetch });
  const skill = {
    ...presentCard(
      {
        id: 'skill',
        cardType: 'compile_skill',
        title: 'Skill',
        payload: { suggested_value: 'viking://agent/skills/wiki/SKILL.md' },
        request: {
          kind: 'choice',
          options: [
            {
              value: 'viking://agent/skills/wiki/SKILL.md',
              label: 'Wiki Skill',
            },
            {
              value: 'viking://agent/skills/report/SKILL.md',
              label: 'Report Skill',
            },
          ],
        },
      },
      'en-US',
      { client },
      [],
      [],
      [],
    ),
    requestKey: 'skill',
  };
  const conversation = { interaction: skill };
  const host = await mount(frame('conversation', conversation));
  const named = (scope, text) =>
    [...document.querySelectorAll(`${scope} button`)].find(
      (button) => button.textContent === text,
    );
  try {
    const selected = host.container.querySelector(
      '.ov-viking-bot__compile-skill .ov-viking-bot__compile-selector',
    );
    assert.match(selected.textContent, /viking:\/\/agent\/\.\.\.\/SKILL.md/);
    await click(host.container.querySelector('[aria-haspopup="dialog"]'));
    await settle();
    await click(named('.ov-context-picker', 'Add Skill'));
    assert.ok(document.querySelector('.ov-viking-bot__compile-skill-upload'));
    assert.equal(document.body.style.overflow, 'hidden');
    await host.render(frame('command', conversation));
    assert.equal(
      document.querySelector('.ov-viking-bot__compile-skill-upload'),
      null,
    );
    assert.equal(document.body.style.overflow, initialOverflow);
    const terminal = host.container.querySelector('textarea');
    await act(async () => terminal.focus());
    await settle();
    assert.equal(document.activeElement === terminal, true);
    assert.equal(
      host.container.querySelector(
        '.ov-viking-bot__compile-skill .ov-viking-bot__compile-selector',
      ) === selected,
      true,
    );
    assert.match(selected.textContent, /viking:\/\/agent\/\.\.\.\/SKILL.md/);
  } finally {
    await host.unmount();
  }
});
