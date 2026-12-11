import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { renderMarkup } from './helpers/csr-render.mjs';
import {
  DirectoryTour,
  getOpenVikingDirectoryTourSteps,
  openVikingDirectoryTourSteps,
} from '@openviking/react/components/directory-tour';

test('preset preserves six semantic targets and follows the shared language', async () => {
  await initI18n();
  assert.deepEqual(
    openVikingDirectoryTourSteps.map((step) => step.target),
    [
      'userMemories',
      'userSessions',
      'userResources',
      'sharedResources',
      'userExperiences',
      'userPeers',
    ],
  );
  assert.equal(
    new Set(openVikingDirectoryTourSteps.map((step) => step.id)).size,
    6,
  );
  assert.ok(
    openVikingDirectoryTourSteps.every(
      (step) => step.title && step.description,
    ),
  );
  const chinese = getOpenVikingDirectoryTourSteps();
  assert.equal(chinese[1].title, '轨迹记录（sessions）');
  await getI18n().changeLanguage('en');
  const english = getOpenVikingDirectoryTourSteps();
  assert.deepEqual(
    english.map(({ id, target }) => ({ id, target })),
    chinese.map(({ id, target }) => ({ id, target })),
  );
  assert.equal(english[1].title, 'Session records (sessions)');
});

test('empty and out-of-range controlled tours render no browser surface', () => {
  for (const props of [
    { steps: [] },
    { steps: openVikingDirectoryTourSteps, currentStep: 99 },
  ]) {
    assert.equal(
      renderMarkup(
        createElement(DirectoryTour, { locale: 'en-US', open: true, ...props }),
      ),
      '',
    );
  }
});
