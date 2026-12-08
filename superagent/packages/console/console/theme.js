// Apply the saved scheme before the stylesheet paints the console.
(() => {
  const key = 'superagent-console-theme';
  const labels = { system: '跟随系统', light: '浅色', dark: '深色' };

  function normalize(value) {
    return value === 'light' || value === 'dark' ? value : 'system';
  }

  function apply(value) {
    const theme = normalize(value);
    document.documentElement.dataset.theme = theme;
    const valueEl = document.getElementById('theme-value');
    if (valueEl) valueEl.textContent = labels[theme];
    const menu = document.getElementById('theme-menu');
    if (menu) {
      for (const option of menu.children) {
        option.setAttribute('aria-selected', String(option.dataset.value === theme));
      }
    }
  }

  let initial;
  try { initial = localStorage.getItem(key); } catch { /* Storage can be unavailable. */ }
  apply(initial);

  document.addEventListener('DOMContentLoaded', () => {
    const root = document.getElementById('theme-picker');
    const trigger = document.getElementById('theme');
    const menu = document.getElementById('theme-menu');
    if (!root || !trigger || !menu) return;
    const options = () => [...menu.children];
    const activeIndex = () => options().findIndex((item) => item.classList.contains('active'));

    function setActive(index) {
      const items = options();
      if (!items.length) return;
      const at = (index + items.length) % items.length;
      items.forEach((item, i) => item.classList.toggle('active', i === at));
      menu.setAttribute('aria-activedescendant', items[at].id);
      items[at].scrollIntoView({ block: 'nearest' });
    }

    function open() {
      if (!menu.hidden) return;
      menu.hidden = false;
      trigger.setAttribute('aria-expanded', 'true');
      const current = document.documentElement.dataset.theme || 'system';
      setActive(Math.max(0, options().findIndex((item) => item.dataset.value === current)));
      menu.focus();
    }

    function close({ focus = false } = {}) {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
      if (focus) trigger.focus();
    }

    function choose(value) {
      apply(value);
      try { localStorage.setItem(key, normalize(value)); } catch { /* Keep this tab's choice. */ }
      close({ focus: true });
    }

    root._closeSelect = close;
    apply(document.documentElement.dataset.theme);

    trigger.addEventListener('click', () => (menu.hidden ? open() : close()));
    trigger.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      open();
    });
    options().forEach((option, index) => {
      option.addEventListener('click', () => choose(option.dataset.value));
      option.addEventListener('pointermove', () => {
        if (activeIndex() !== index) setActive(index);
      });
    });
    menu.addEventListener('keydown', (event) => {
      const keys = {
        ArrowDown: () => setActive(activeIndex() + 1),
        ArrowUp: () => setActive(activeIndex() - 1),
        Home: () => setActive(0),
        End: () => setActive(-1),
        Enter: () => options()[activeIndex()]?.click(),
        ' ': () => options()[activeIndex()]?.click(),
        Escape: () => close({ focus: true }),
        Tab: () => close(),
      };
      const act = keys[event.key];
      if (!act) return;
      if (event.key !== 'Tab') event.preventDefault();
      event.stopPropagation();
      act();
    });
    document.addEventListener('pointerdown', (event) => {
      if (!event.target.closest?.('#theme-picker')) close();
    });
  });

  window.addEventListener('storage', (event) => {
    if (event.key === key || event.key === null) apply(event.newValue);
  });
})();
