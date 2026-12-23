import { act, type, key, click } from './command-console-dom.mjs';
import { initI18n } from '@openviking/react/i18n';
import { setTimeout as delay } from 'node:timers/promises';
import { createElement, StrictMode } from 'react';
import { OpenVikingProvider } from '@openviking/react/client';
import { Console } from '@openviking/react/modules/console';
const { createRoot } = await import('react-dom/client');
globalThis.HTMLButtonElement = window.HTMLButtonElement;
globalThis.MutationObserver = window.MutationObserver;
globalThis.ResizeObserver = class {
  observe() {}
  unobserve() {}
  disconnect() {}
};
export const ok = (result) => Response.json({ status: 'ok', result });
export async function mount(transport, props = {}, provider = {}) {
  const { locale, ...view } = props;
  const { locale: language, ...providerOptions } = provider;
  await initI18n((locale ?? language) === 'zh-CN' ? 'zh' : 'en');
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  let disposed = false;
  async function waitForCommandPanel() {
    const deadline = Date.now() + 5000;
    while (container.querySelector('.ov-console__panel .ov-console-skeleton')) {
      if (Date.now() >= deadline) {
        throw new Error('Command panel did not finish loading');
      }
      await act(() => delay(10));
    }
  }
  async function render(next = view, config = providerOptions) {
    await act(async () =>
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(
            OpenVikingProvider,
            {
              baseUrl: 'https://demo.invalid/gateway',
              fetch: transport,
              ...config,
            },
            createElement(Console, {
              defaultMode: 'command',
              conversation: { messages: [] },
              ...next,
            }),
          ),
        ),
      ),
    );
    await waitForCommandPanel();
  }
  await render();
  const button = (name) =>
    [...container.querySelectorAll('button')].find(
      (element) =>
        !element.closest('[hidden]') &&
        (element.getAttribute('aria-label') === name ||
          element.textContent === name),
    );
  return {
    container,
    render,
    waitForCommandPanel,
    button,
    get input() {
      return container.querySelector('textarea');
    },
    get records() {
      return [...container.querySelectorAll('.ov-command-console__record')];
    },
    get text() {
      return container.textContent;
    },
    async press(name) {
      const element = button(name);
      const previousPopup = element?.getAttribute('aria-controls');
      await click(element);
      await waitForCommandPanel();
      const currentPopup = element.getAttribute('aria-controls');
      if (element.getAttribute('aria-haspopup') !== 'dialog') return;
      const popup = currentPopup ?? previousPopup;
      if (!popup) return;
      const open = element.getAttribute('aria-expanded') === 'true';
      const deadline = Date.now() + 2000;
      while (Boolean(document.getElementById(popup)) !== open) {
        if (Date.now() >= deadline)
          throw new Error(`Popup did not settle: ${name}`);
        await act(() => delay(16));
      }
    },
    async execute(command) {
      await waitForCommandPanel();
      await type(container.querySelector('textarea'), command);
      await key(container.querySelector('textarea'), 'Enter', {
        ctrlKey: true,
      });
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      await act(async () => root.unmount());
      container.remove();
    },
  };
}
