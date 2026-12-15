import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const output = process.env.OV_UI_TEST_HOOKS;
if (!output) throw new Error('Run private Hook tests with scripts/test.mjs.');
const { getI18n, initI18n } = await import(
  pathToFileURL(join(output, 'ui-i18n.js'))
);

export { getI18n, initI18n };
