import assert from 'node:assert/strict';
import { createThemePreference } from './theme-preference.js';

const key = 'openviking-theme-preference';

function testBrowser({ dark = false, cookies = {}, local = {}, denied = false, url = 'https://docs.openviking.ai/' } = {}) {
  const jar = new Map(Object.entries(cookies));
  const store = new Map(Object.entries(local));
  const writes = [];
  const events = new EventTarget();
  const query = Object.assign(new EventTarget(), { matches: dark });
  const guard = () => { if (denied) throw new Error('blocked'); };
  const browser = {
    name: '',
    location: new URL(url),
    document: {
      get cookie() { guard(); return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); },
      set cookie(row) {
        guard();
        writes.push(row);
        const [name, value] = row.split(';')[0].split('=');
        jar.set(name, value);
      },
    },
    localStorage: {
      getItem(name) { guard(); return store.get(name) ?? null; },
      setItem(name, value) { guard(); store.set(name, value); },
    },
    matchMedia: () => query,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  };
  const setSystem = (value) => { query.matches = value; query.dispatchEvent(new Event('change')); };
  return { browser, jar, store, writes, events, setSystem };
}

/** Same behavioral cases are run by each site's own test runner. */
export function themeContract(test) {
  test('follows the browser by default and stores nothing', () => {
    const fixture = testBrowser({ dark: true });
    const policy = createThemePreference(fixture.browser);
    assert.equal(policy.resolve(), 'dark');
    fixture.setSystem(false);
    assert.equal(policy.resolve(), 'light');
    assert.deepEqual(fixture.writes, []);
    assert.equal(fixture.store.size, 0);
  });
  test('ignores themes that older releases stored without a click', () => {
    const { browser } = testBrowser({
      cookies: { 'openviking-preferences': encodeURIComponent('{"theme":"dark"}') },
      local: { 'blog.theme': 'washi', 'vitepress-theme-appearance': 'dark' },
    });
    browser.name = 'openviking-preferences:{"theme":"dark"}';
    assert.equal(createThemePreference(browser).resolve(), 'light');
  });
  test('a toggle is kept, shared with peer sites and passed to the website', () => {
    const { browser, jar, writes } = testBrowser();
    assert.equal(createThemePreference(browser).toggle(), 'dark');
    assert.equal(createThemePreference(browser).resolve(), 'dark');
    assert.equal(jar.get(key), 'dark');
    assert.match(writes[0], /Domain=\.openviking\.ai; Secure$/);
    assert.equal(decodeURIComponent(jar.get('openviking-preferences')), '{"theme":"dark"}');
    assert.equal(browser.name, 'openviking-preferences:{"theme":"dark"}');
  });
  test('a kept choice survives a browser theme change', () => {
    const { browser, setSystem } = testBrowser({ cookies: { [key]: 'dark' } });
    const policy = createThemePreference(browser);
    setSystem(true);
    setSystem(false);
    assert.equal(policy.resolve(), 'dark');
  });
  test('toggling back to the browser theme resumes following it', () => {
    const { browser, jar, setSystem } = testBrowser({ cookies: { [key]: 'dark' } });
    const policy = createThemePreference(browser);
    assert.equal(policy.toggle(), 'light');
    assert.equal(jar.get(key), 'auto');
    setSystem(true);
    assert.equal(policy.resolve(), 'dark');
  });
  test('the shared cookie, including auto, wins over local storage', () => {
    const { browser } = testBrowser({ cookies: { [key]: 'auto' }, local: { [key]: 'dark' } });
    assert.equal(createThemePreference(browser).resolve(), 'light');
  });
  test('invalid records fall back to the browser theme', () => {
    const { browser } = testBrowser({ cookies: { [key]: 'washi' }, local: { [key]: '{}' } });
    assert.equal(createThemePreference(browser).read(), 'auto');
  });
  test('toggles in the page when storage is blocked', () => {
    const { browser } = testBrowser({ denied: true });
    const policy = createThemePreference(browser);
    assert.equal(policy.toggle(), 'dark');
    assert.equal(policy.resolve(), 'dark');
    assert.equal(policy.toggle(), 'light');
  });
  test('notifies on focus and browser theme changes until unsubscribed', () => {
    const { browser, events, setSystem } = testBrowser();
    let calls = 0;
    const stop = createThemePreference(browser).subscribe(() => { calls += 1; });
    events.dispatchEvent(new Event('focus'));
    setSystem(true);
    assert.equal(calls, 2);
    stop();
    events.dispatchEvent(new Event('focus'));
    setSystem(false);
    assert.equal(calls, 2);
  });
}
