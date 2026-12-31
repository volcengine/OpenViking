import '../packages/react/test/helpers/browser-env.mjs';
import { execFileSync } from 'node:child_process';
import { pdfAssets } from '../packages/agentic-ui/scripts/assetManifest.mjs';
import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import test from 'node:test';

const packageRoot = new URL('../packages/react/', import.meta.url);
const manifest = JSON.parse(
  await readFile(new URL('package.json', packageRoot), 'utf8'),
);

// Exercise the built consumer boundary, including declaration and CSS targets.
test('all public package targets exist in the build', async () => {
  for (const [entry, target] of Object.entries(manifest.exports)) {
    const paths = typeof target === 'string' ? [target] : Object.values(target);
    for (const path of paths) {
      await assert.doesNotReject(
        access(new URL(path, packageRoot)),
        `${entry} must point to a shipped file: ${path}`,
      );
    }
  }
});

test('JavaScript entries expose their API in the browser environment', async () => {
  for (const [entry, target] of Object.entries(manifest.exports)) {
    if (typeof target === 'string' || entry.endsWith('.css')) continue;
    const specifier = entry.replace(/^\./, manifest.name);
    const module = await import(specifier);
    assert.ok(
      Object.keys(module).length > 0,
      `${specifier} must expose an API`,
    );
  }
});

test('business entries expose components without headless Hooks', async () => {
  const root = await import('@openviking/react');
  assert.equal(
    Object.keys(root).some((name) => /^use[A-Z]/.test(name)),
    false,
  );
  for (const path of [
    'modules/file-browser',
    'modules/console',
    'modules/scope-cascade',
  ]) {
    const entry = await import('@openviking/react/' + path);
    assert.equal(
      Object.keys(entry).some((name) => /^use[A-Z]/.test(name)),
      false,
      path,
    );
  }
  assert.equal('WikiDashboard' in root, false);
  assert.equal('ExperienceDashboard' in root, false);
  const bot = await import('@openviking/react/components/viking-bot');
  for (const key of [
    'VikingBotSessionActions',
    'VikingBotMessageList',
    'VikingBotInteraction',
    'getDefaultLabels',
    'getVikingBotMemoryCommitLabel',
    'groupByActivity',
    'groupMessages',
    'messageText',
  ]) {
    assert.equal(key in bot, false, key);
    assert.equal(key in root, false, key);
  }
  assert.equal(
    typeof (await import('@openviking/react/components/viking-bot/interaction'))
      .VikingBotInteraction,
    'function',
  );
  assert.equal('UserAvatar' in root, false);
  assert.equal(
    'FileTreeFileTypeIcon' in
      (await import('@openviking/react/components/file-tree')),
    false,
  );
  const scope = await import('@openviking/react/modules/scope-cascade');
  for (const name of ['ScopeSelector', 'ScopeSwitcher', 'ScopeOptionList']) {
    assert.equal(name in root, false);
    assert.equal(name in scope, false);
  }
  assert.equal('VikingBotConfirmation' in bot, false);
  assert.equal(
    'VikingBotConfirmation' in
      (await import('@openviking/react/components/viking-bot/interaction')),
    false,
  );
  for (const path of [
    'components/scope-selector',
    'components/scope-switcher',
    'components/user-avatar',
    'components/wiki-dashboard',
    'modules/wiki-dashboard',
    'components/experience-dashboard',
    'modules/experience-dashboard',
  ]) {
    for (const suffix of ['.js', '/style.css', '/style.js']) {
      await assert.rejects(
        access(new URL('dist/' + path + suffix, packageRoot)),
        { code: 'ENOENT' },
        'Stale build output. Run clean:lib and rebuild before packing.',
      );
    }
    for (const suffix of ['', '/style.css']) {
      assert.throws(
        () => import.meta.resolve('@openviking/react/' + path + suffix),
        { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
      );
    }
  }
});

test('VikingBot chat hooks remain internal to Console', () => {
  assert.throws(
    () => import.meta.resolve('@openviking/react/modules/viking-bot'),
    {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    },
  );
  assert.equal('./hooks/viking-bot' in manifest.exports, false);
  assert.equal('./modules/viking-bot/style.css' in manifest.exports, false);
});

test('public stylesheets resolve through package exports', async () => {
  for (const entry of Object.keys(manifest.exports)) {
    if (!entry.endsWith('.css')) continue;
    const resolved = import.meta.resolve(entry.replace(/^\./, manifest.name));
    const css = await readFile(new URL(resolved), 'utf8');
    assert.ok(
      !css.includes('@import'),
      `${entry} must be independently bundled`,
    );
  }
});

// Internal overlays must stay inaccessible through the SDK.
test('Modal remains internal and has no root or subpath API', async () => {
  const root = await import('@openviking/react');
  assert.equal('Modal' in root, false);
  for (const path of ['components/modal', 'components/modal/style.css']) {
    assert.throws(() => import.meta.resolve(`@openviking/react/${path}`), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    });
  }
});

test('npm package keeps PDF notices, excludes OCCT, and ships lazy STEP worker', async () => {
  const opts = { cwd: packageRoot, encoding: 'utf8' };
  const [pack] = JSON.parse(
    execFileSync('npm', ['pack', '--dry-run', '--json'], opts),
  );
  const packed = new Set(pack.files.map(({ path }) => path));
  const hasWorker = [...packed].some((f) =>
    /(?:^|\/)ov-cad(?:\.[^/]*)?\.js$/i.test(f),
  );
  assert.ok(hasWorker, 'missing internal prebuilt STEP worker asset');
  for (const file of packed) {
    assert.doesNotMatch(file, /model-worker|step-worker|occt-import-js/i);
    if (/(?:^|\/)ov-cad(?:\.[^/]*)?\.js$/i.test(file)) continue;
    if (!/\.(?:[cm]?js|map|wasm)$/.test(file)) continue;
    const raw = (await readFile(new URL(file, packageRoot))).toString('latin1');
    assert.doesNotMatch(raw, /ReadStepFile|occtimportjs/, file);
  }
  assert.doesNotMatch(
    await readFile(new URL('dist/index.js', packageRoot), 'utf8'),
    /ov-cad/,
  );
  for (const [, target] of pdfAssets) {
    if (!target.startsWith('licenses/')) continue;
    const shipped = 'dist/licenses/pdf/' + target.slice('licenses/'.length);
    assert.ok(packed.has(shipped), shipped);
    assert.ok((await readFile(new URL(shipped, packageRoot))).length > 0);
  }
});

test('FileBrowser owns file actions and the host owns authentication and onboarding', async () => {
  const api = await import('@openviking/react');
  const entries = {
    FileBrowserActionBar: 'file-browser-action-bar',
    DirectoryTour: 'directory-tour',
    EmailLoginForm: 'auth/email-login-form',
    ApiKeyLoginForm: 'auth/api-key-login-form',
    PasswordResetRequestForm: 'auth/password-reset-request-form',
    PasswordSetupForm: 'auth/password-setup-form',
    LoginMethodSelector: 'auth/login-method-selector',
    InvitationConfirmation: 'auth/invitation-confirmation',
  };
  for (const [name, entry] of Object.entries(entries)) {
    assert.equal(name in api, false);
    for (const suffix of ['', '/style.css']) {
      assert.throws(
        () =>
          import.meta.resolve(`@openviking/react/components/${entry}${suffix}`),
        { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' },
      );
    }
  }
  assert.equal('ScopeCascade' in api, false);
  assert.ok(
    (await import('@openviking/react/modules/scope-cascade')).ScopeCascade,
  );
});
