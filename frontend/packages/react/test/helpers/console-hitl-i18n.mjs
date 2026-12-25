import { act } from 'react';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as publicI18n from '@openviking/react/i18n';

const internalI18n = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);

// The conversation hook and the public view come from separate bundles.
export async function initHitlI18n(language, overrides) {
  await Promise.all([
    publicI18n.initI18n(language, overrides),
    internalI18n.initI18n(language, overrides),
  ]);
}

export async function changeHitlLanguage(language) {
  await act(async () => {
    await Promise.all([
      publicI18n.getI18n().changeLanguage(language),
      internalI18n.getI18n().changeLanguage(language),
    ]);
  });
}
