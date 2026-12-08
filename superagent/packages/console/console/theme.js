// Apply the saved scheme before the stylesheet paints the console.
(() => {
  const key = 'superagent-console-theme';
  function apply(value) {
    document.documentElement.dataset.theme = ['dark', 'light'].includes(value) ? value : 'system';
  }
  try { apply(localStorage.getItem(key)); } catch { apply('system'); }
  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) {
      apply(event.newValue);
      window.dispatchEvent(new Event('console-theme-change'));
    }
  });
})();
