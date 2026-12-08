// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Apply before styles load, including when storage is disabled.
(() => {
  const choices = ['system', 'dark', 'light'];
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  let selected = 'system';
  try { selected = localStorage.getItem('ovsa-console-theme') || 'system'; } catch {}
  if (!choices.includes(selected)) selected = 'system';
  const apply = () => {
    document.documentElement.dataset.theme = selected === 'system' ? (media.matches ? 'dark' : 'light') : selected;
    const picker = document.getElementById('theme');
    if (picker) picker.value = selected;
  };
  apply();
  media.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key !== 'ovsa-console-theme' && event.key !== null) return;
    selected = choices.includes(event.newValue) ? event.newValue : 'system';
    apply();
  });
  document.addEventListener('DOMContentLoaded', () => {
    apply();
    document.getElementById('theme')?.addEventListener('change', event => {
      selected = choices.includes(event.target.value) ? event.target.value : 'system';
      try { localStorage.setItem('ovsa-console-theme', selected); } catch {}
      apply();
    });
  });
})();
