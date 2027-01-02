// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Tools of this name keep references in their arguments: a message or a task
// brief must not carry the value. The action API seals what they answer.
export const CORE_TOOLS = 'personal_agent';

// Core tools that read chat messages. They return the original text, so a secret
// in it is stored, or cut out, as in a message that arrives.
const MESSAGE_READERS = new Set(['messages', 'list_chat_messages', 'list_thread_messages', 'search_messages']);

// A Core tool's result as the model may read it.
export async function sealToolResult(sealer, tool, result) {
  return { ...result, ...await sealer.seal({ text: result.text, data: result.data }, { enroll: MESSAGE_READERS.has(tool) }) };
}

// A Connector event with the secrets a person typed replaced and stored.
export async function sealEvent(sealer, event) {
  const { title, text } = event.content ?? {};
  const { form, input } = event.data?.interaction ?? {};
  const typed = await sealer.seal({ title, text, form, input }, { enroll: true });
  return {
    ...event,
    content: { ...event.content, title: typed.title, text: typed.text },
    ...(event.data?.interaction ? { data: { ...event.data, interaction: { ...event.data.interaction, form: typed.form, input: typed.input } } } : {}),
  };
}
