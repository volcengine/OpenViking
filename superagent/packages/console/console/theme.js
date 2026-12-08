// Apply the saved scheme before the stylesheet paints the console.
(() => {
  const key = 'superagent-console-theme';
  function apply(value) {
    const theme = value === 'light' || value === 'dark' ? value : 'system';
    document.documentElement.dataset.theme = theme;
    const select = document.getElementById('theme');
    if (select) select.value = theme;
  }

  let initial;
  try { initial = localStorage.getItem(key); } catch { /* Storage can be unavailable. */ }
  apply(initial);
  document.addEventListener('DOMContentLoaded', () => {
    const select = document.getElementById('theme');
    select.value = document.documentElement.dataset.theme;
    select.addEventListener('change', () => {
      apply(select.value);
      try { localStorage.setItem(key, select.value); } catch { /* Keep this tab's choice. */ }
    });
  });
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
