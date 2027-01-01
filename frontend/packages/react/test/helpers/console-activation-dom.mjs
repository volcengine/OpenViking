import { beforeEach } from 'node:test';
import { getI18n, initI18n } from '@openviking/react/i18n';
import { act } from './command-console-dom.mjs';

beforeEach(() => initI18n('en'));

export { mount, ok } from './console-dom.mjs';

export const changeLanguage = (language) =>
  act(() => getI18n().changeLanguage(language));
