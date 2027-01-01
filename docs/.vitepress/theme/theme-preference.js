/**
 * Shared theme contract, copied into Blog and Docs.
 * Keep this file and its contract tests identical across sites. No runtime dependency.
 * Self-contained so the same code can run in a pre-paint bootstrap script.
 *
 * Only a click on the theme toggle is stored. The older openviking-preferences
 * record also holds themes that were merely detected on page load, so it cannot
 * tell a choice from a default: it is written for the website, never read here.
 */
export function createThemePreference(browser = typeof window === 'undefined' ? undefined : window) {
  const key = 'openviking-theme-preference';
  const websiteKey = 'openviking-preferences';
  let inPage;

  function valid(value) {
    return ['auto', 'light', 'dark'].includes(value) ? value : undefined;
  }

  function cookiePreference() {
    try {
      for (const row of browser.document.cookie.split(';')) {
        const item = row.trim();
        if (item.startsWith(key + '=')) return valid(item.slice(key.length + 1));
      }
    } catch { /* Cookies may be disabled. */ }
    return undefined;
  }

  function localPreference() {
    try { return valid(browser.localStorage.getItem(key)); } catch { return undefined; }
  }

  function read() {
    return cookiePreference() || localPreference() || inPage || 'auto';
  }

  function systemQuery() {
    return browser?.matchMedia?.('(prefers-color-scheme: dark)');
  }

  function system() {
    return systemQuery()?.matches ? 'dark' : 'light';
  }

  function resolve() {
    const preference = read();
    return preference === 'auto' ? system() : preference;
  }

  function writeCookie(name, value) {
    try {
      const hostname = browser.location.hostname.toLowerCase();
      const domain = ['openviking.ai', 'openviking.net'].find(
        candidate => hostname === candidate || hostname.endsWith('.' + candidate),
      );
      browser.document.cookie = [
        name + '=' + encodeURIComponent(value), 'Path=/', 'Max-Age=31536000', 'SameSite=Lax',
        domain ? 'Domain=.' + domain : '', browser.location.protocol === 'https:' ? 'Secure' : '',
      ].filter(Boolean).join('; ');
    } catch { /* Storage access must not prevent a theme switch. */ }
  }

  /** Flip the theme. Returning to the browser's theme resumes following it. */
  function toggle() {
    const theme = resolve() === 'dark' ? 'light' : 'dark';
    inPage = theme === system() ? 'auto' : theme;
    try { browser.localStorage.setItem(key, inPage); } catch { /* In-page fallback above. */ }
    writeCookie(key, inPage);
    // The website reads window.name first, then this cookie.
    const shared = JSON.stringify({ theme });
    writeCookie(websiteKey, shared);
    try { browser.name = websiteKey + ':' + shared; } catch { /* Optional transfer. */ }
    return theme;
  }

  /** Call back when a peer site or the browser may have changed the theme. */
  function subscribe(listener) {
    const query = systemQuery();
    for (const event of ['focus', 'pageshow', 'storage']) browser?.addEventListener(event, listener);
    query?.addEventListener('change', listener);
    return () => {
      for (const event of ['focus', 'pageshow', 'storage']) browser?.removeEventListener(event, listener);
      query?.removeEventListener('change', listener);
    };
  }

  return { key, read, resolve, toggle, subscribe };
}
