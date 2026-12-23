import assert from 'node:assert/strict';

import test from 'node:test';

import { act, createElement as h } from 'react';

import { mount, settle } from './helpers/module-dom.mjs';

import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { VikingBotInteraction } from '@openviking/react/components/viking-bot/interaction';
const { confirmationInteraction } = await import(
  pathToFileURL(
    join(process.env.OV_UI_TEST_HOOKS, 'confirmation-interaction.js'),
  )
);
export const confirmationI18n = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);
function VikingBotConfirmation(props) {
  return h(VikingBotInteraction, confirmationInteraction(props));
}

import { notificationContent } from './helpers/feedback-dom.mjs';

const click = (node) => act(async () => node.click());

const submit = (view) =>
  act(async () => {
    view.container
      .querySelector('form')
      .dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true }),
      );
  });

const rows = [
  {
    label: 'Source',
    value:
      'viking://resources/research/meeting-notes\nviking://resources/research/references',
  },
  { label: 'Skill', value: 'viking://skills/llm-wiki' },
  { label: 'Output', value: 'viking://resources/research-wiki' },
  { label: 'Update', value: 'Daily 10:30 (Asia/Shanghai)' },
  { label: 'Additional instructions', value: 'Keep source citations' },
];

export {
  VikingBotConfirmation,
  act,
  assert,
  click,
  h,
  mount,
  notificationContent,
  rows,
  settle,
  submit,
  test,
};
