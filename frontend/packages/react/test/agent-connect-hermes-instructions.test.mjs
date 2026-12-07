import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { initI18n } from './helpers/internal-i18n.mjs';

const { DEFAULT_BASE_URL, getAgentConnectInstructions } = await import(
  pathToFileURL(
    join(process.env.OV_UI_TEST_HOOKS, 'agent-connect-instructions.js'),
  )
);

for (const language of ['en', 'zh']) {
  test(`Hermes custom instructions handle bundled and current ${language} guides`, async () => {
    await initI18n(language);
    const catalog = JSON.parse(
      await readFile(
        new URL(
          `../src/modules/agent-connect/catalogs/${language}.json`,
          import.meta.url,
        ),
        'utf8',
      ),
    );
    const hermes = catalog.mainstream.find(({ id }) => id === 'hermes');
    const current = await readFile(
      new URL(
        `../../../../docs/images/agents/${language}/hermes.md`,
        import.meta.url,
      ),
      'utf8',
    );
    const customUrl = 'https://custom.example/openviking';
    const apiKey = 'synthetic-hermes-key';
    const step = (value) => value.match(/^3\..*$/m)?.[0];
    const options = {
      apiKey,
      installerTemplates: catalog.labels,
      installerCommand: catalog.installerCommand,
      isEnterprise: false,
    };

    for (const markdown of [hermes.markdown, current]) {
      const content = { ...hermes, markdown };
      const custom = getAgentConnectInstructions(content, {
        ...options,
        baseUrl: customUrl,
      });
      assert.match(step(custom.copy), /\*\*Custom\*\*/);
      assert.ok(step(custom.copy).includes(customUrl));
      assert.ok(custom.copy.includes(apiKey));
      assert.ok(!custom.display.includes(apiKey));
      assert.ok(custom.display.includes('syn******key'));

      const managed = getAgentConnectInstructions(content, {
        ...options,
        baseUrl: DEFAULT_BASE_URL,
      });
      assert.equal(step(managed.copy), step(markdown));
    }
  });
}
