// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Tools of this name keep references in their arguments: a message or a task
// brief must not carry the value. The action API seals what they answer.
export const CORE_TOOLS = 'personal_agent';

// A Core tool's result as the model may read it. Chats, mails and meetings come
// back as they were written, so their secrets are treated like an arriving message's.
export async function sealToolResult(sealer, result) {
  return { ...result, ...await sealer.seal({ text: result.text, data: result.data }, { enroll: true }) };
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
