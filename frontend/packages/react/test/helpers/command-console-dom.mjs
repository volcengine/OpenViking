import './browser-env.mjs';
import { act, createElement, StrictMode, useState } from 'react';

const dom = { window };
globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const { createRoot } = await import('react-dom/client');
const { CommandConsole } =
  await import('@openviking/react/components/command-console');

export const commands = [
  {
    name: 'read',
    inputText: 'ov read',
    description: 'Read',
    usage: 'ov read <uri>',
    examples: ['ov read viking://resources/demo'],
    params: [{ label: '<uri>', description: 'URI', required: true }],
  },
];
export const record = (content, id = 'one') => ({
  id,
  command: 'ov read',
  status: 'success',
  content,
});

export async function mount(props = {}, controlled = true, options = {}) {
  const container = document.createElement('div');
  const shadowDepth = options.shadowDepth ?? (options.shadow ? 1 : 0);
  const hosts = [];
  let parent = document.body;
  for (let index = 0; index < shadowDepth; index += 1) {
    const host = document.createElement('div');
    hosts.push(host);
    parent.append(host);
    parent = host.attachShadow({ mode: options.shadow ?? 'closed' });
  }
  parent.append(container);
  const root = createRoot(container);
  let current = { value: '', records: [], commands, ...props };
  function Host({ input }) {
    const [value, setValue] = useState(input.value);
    return createElement(
      CommandConsole,
      controlled ? { ...input, value, onChange: setValue } : input,
    );
  }
  // StrictMode 会重放 effect 的 setup→cleanup→setup，但不重新调用 DOM
  // callback ref；订阅类实现必须在这个模式下同样成立。
  //
  // StrictMode replays an effect's setup→cleanup→setup without re-invoking DOM
  // callback refs, so a subscription must survive that replay too.
  const tree = (input) => {
    const host = createElement(Host, { input });
    return options.strict ? createElement(StrictMode, null, host) : host;
  };
  const render = async (next = {}) => {
    current = { ...current, ...next };
    await act(async () => root.render(tree(current)));
  };
  await render();
  return {
    container,
    hosts,
    render,
    input: container.querySelector('textarea'),
    async dispose() {
      await act(async () => root.unmount());
      (hosts[0] ?? container).remove();
    },
  };
}
export async function key(input, key, init = {}) {
  const event = new dom.window.KeyboardEvent('keydown', {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => input.dispatchEvent(event));
  return event;
}
export async function type(input, value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      dom.window.HTMLTextAreaElement.prototype,
      'value',
    ).set.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  });
}
export async function click(button) {
  await act(async () => {
    button.focus();
    button.click();
  });
}
export { act, dom };
