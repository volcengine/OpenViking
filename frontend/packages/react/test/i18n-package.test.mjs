import './helpers/browser-env.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import hostI18next from 'i18next';

test('the i18n subpath configures components without changing the host instance', async () => {
  await hostI18next.init({
    lng: 'en',
    ns: ['host'],
    defaultNS: 'host',
    resources: { en: { host: { welcome: 'Host English' } } },
  });
  const hostStore = hostI18next.store;
  const { initI18n, getI18n } = await import('@openviking/react/i18n');
  const root = await import('@openviking/react');
  const { getOpenVikingDirectoryTourSteps } =
    await import('@openviking/react/components/directory-tour');
  assert.equal('initI18n' in root, false);
  assert.equal('getI18n' in root, false);
  assert.throws(() => import.meta.resolve('@openviking/react/i18n/instance'), {
    code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
  });
  assert.notEqual(getI18n(), hostI18next);
  const initialLanguage = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import { getI18n } from '@openviking/react/i18n'; console.log(getI18n().language);",
    ],
    { cwd: import.meta.dirname, encoding: 'utf8' },
  ).trim();
  assert.equal(initialLanguage, 'zh');
  await initI18n('en');
  assert.match(getOpenVikingDirectoryTourSteps()[0].title, /User memories/);
  await initI18n('zh');
  assert.match(getOpenVikingDirectoryTourSteps()[0].title, /用户记忆/);
  assert.equal(hostI18next.store, hostStore);
  assert.equal(hostI18next.language, 'en');
  assert.equal(hostI18next.options.defaultNS, 'host');
  assert.equal(hostI18next.t('welcome'), 'Host English');
});
