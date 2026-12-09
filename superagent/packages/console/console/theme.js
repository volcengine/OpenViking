// Apply the saved scheme before the stylesheet paints the console.
(() => {
  const key = 'superagent-console-theme';
  const normalize = (value) => value === 'light' || value === 'dark' ? value : 'system';
  const options = () => document.querySelectorAll('[data-theme-choice]');

  function apply(value) {
    const theme = normalize(value);
    document.documentElement.dataset.theme = theme;
    for (const button of options()) button.setAttribute('aria-pressed', String(button.dataset.themeChoice === theme));
  }

  let initial;
  try { initial = localStorage.getItem(key); } catch { /* Storage can be unavailable. */ }
  apply(initial);

  document.addEventListener('DOMContentLoaded', () => {
    apply(document.documentElement.dataset.theme);
    for (const button of options()) {
      button.addEventListener('click', () => {
        const theme = button.dataset.themeChoice;
        apply(theme);
        try { localStorage.setItem(key, theme); } catch { /* Keep this tab's choice. */ }
        window.dispatchEvent(new Event('console-theme-change'));
      });
    }
  });

  window.addEventListener('console-theme-change', () => apply(document.documentElement.dataset.theme));
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) {
      apply(event.newValue);
      window.dispatchEvent(new Event('console-theme-change'));
    }
  });
})();
