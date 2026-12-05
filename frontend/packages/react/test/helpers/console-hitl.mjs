import { act, createElement as h } from 'react';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mount, ok, recordingFetch, settle } from './module-dom.mjs';
import * as publicI18n from '@openviking/react/i18n';
const { VikingBotInteraction } =
  await import('@openviking/react/components/viking-bot/interaction');
const internalI18n = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'ui-i18n.js'))
);
const { useConversation } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'console-conversation.js'))
);

const { OpenVikingProvider } = await import(
  pathToFileURL(join(process.env.OV_UI_TEST_HOOKS, 'provider.js'))
);

// The conversation hook and the public view come from separate bundles.
export async function initHitlI18n(language) {
  await Promise.all([
    publicI18n.initI18n(language),
    internalI18n.initI18n(language),
  ]);
}

export async function changeHitlLanguage(language) {
  await act(async () => {
    await Promise.all([
      publicI18n.getI18n().changeLanguage(language),
      internalI18n.getI18n().changeLanguage(language),
    ]);
  });
}

export const card = (card_type, title, payload = {}) => ({
  card_type,
  title,
  payload,
});
export const tool = (cards, id = 'call-1') => ({
  type: 'tool',
  part: {
    type: 'tool',
    id,
    name: 'request_user_input',
    server: 'openviking-mcp',
    status: 'completed',
    output: JSON.stringify({
      structuredContent: { schema_version: '1.0', cards },
    }),
  },
});
export const input = (node, value) =>
  act(async () => {
    const type =
      node.tagName === 'TEXTAREA'
        ? window.HTMLTextAreaElement
        : window.HTMLInputElement;
    Object.getOwnPropertyDescriptor(type.prototype, 'value').set.call(
      node,
      value,
    );
    node.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
export const submit = (view) =>
  act(async () => {
    view.container
      .querySelector('form')
      .dispatchEvent(
        new window.Event('submit', { bubbles: true, cancelable: true }),
      );
  });
export const click = (node) => act(async () => node.click());
export async function customizeHitl(view) {
  const action = [...view.container.querySelectorAll('button')].find((button) =>
    /^(Customize|自定义)$/.test(button.textContent),
  );
  if (action) await click(action);
}

export async function openManualTarget(view) {
  await click(
    view.container.querySelector(
      '.ov-viking-bot__compile-target .ov-viking-bot__interaction-custom-choice input',
    ),
  );
}

export { settle };

export function directoryFetch(uris, stat = (uri) => ({ uri, isDir: true })) {
  return recordingFetch(({ path, uri }) =>
    path.endsWith('/fs/stat')
      ? ok(stat(uri))
      : ok(
          uris
            .filter((item) => uri === 'viking://' || item.startsWith(`${uri}/`))
            .map((uri) => ({ uri, isDir: true })),
        ),
  );
}

export async function chooseDirectory(view, uri, confirm = true) {
  await click(view.container.querySelector('[aria-haspopup="dialog"]'));
  await settle();
  const picker = document.querySelector('.ov-context-picker');
  const row = [...picker.querySelectorAll('[role="treeitem"]')].find(
    (node) => node.getAttribute('data-file-tree-row-id') === uri,
  );
  if (!row) throw new Error(`Directory row not found: ${uri}`);
  await click(row.querySelector('input') ?? row);
  await settle();
  if (confirm)
    await click(
      picker.querySelector('.ov-context-picker__actions button:last-child'),
    );
  return picker;
}

export async function mountHitl(
  cards,
  {
    terminal = 'complete',
    gate,
    hitl,
    onAnswer,
    answerEvents,
    locale = 'zh-CN',
    fetch,
    requestOptions,
    onOpenUri,
    prompt = 'Create a wiki',
  } = {},
) {
  let props;
  const requests = [];
  const saved = [];
  const service = {
    createSession: async () => ({ id: 'session', title: 'Session' }),
    listSessions: async () => [],
    removeSession: async () => {},
    loadMessages: async () => saved.slice(),
    saveMessage: async (_, message) => saved.push(message),
    async *stream(request, signal) {
      requests.push(request);
      if (requests.length > 1) {
        if (onAnswer) await onAnswer(request, signal);
        if (answerEvents) yield* answerEvents(request, signal);
        yield { type: 'complete', text: 'Done' };
        return;
      }
      yield tool(cards);
      if (gate) await gate;
      if (terminal !== 'truncated')
        yield { type: terminal, text: 'Please confirm' };
    },
  };
  function Host({
    scope = 'a',
    language = locale,
    controlled = false,
    hitlOptions = hitl,
  } = {}) {
    props = useConversation(
      {
        locale: language,
        scopeKey: scope,
        chatOptions: { service, hitl: hitlOptions, requestOptions },
        ...(onOpenUri || controlled
          ? {
              conversation: {
                ...(onOpenUri ? { onOpenUri } : {}),
                ...(controlled ? { messages: [] } : {}),
              },
            }
          : {}),
      },
      () => {},
    );
    return props.interaction
      ? h(VikingBotInteraction, { ...props.interaction, locale: language })
      : null;
  }
  const render = (props) =>
    fetch
      ? h(
          OpenVikingProvider,
          { fetch, baseURL: 'https://ov.test' },
          h(Host, props),
        )
      : h(Host, props);
  const view = await mount(render());
  return {
    ...view,
    get props() {
      return props;
    },
    requests,
    saved,
    start: async (references) => {
      await act(async () =>
        props.onSend({ text: prompt, attachments: [], references }),
      );
      await settle();
    },
    rerender: (values) => view.render(render(values)),
  };
}
