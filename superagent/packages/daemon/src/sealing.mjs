// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { redactSensitive } from './logger.mjs';

// Tools of this name keep references in their arguments: a message or a task
// brief must not carry the value. The action API seals what they answer.
export const CORE_TOOLS = 'personal_agent';

// A Connector event with the secrets a person typed replaced and stored. While
// OpenViking does not answer, what looks like a secret is cut out instead.
export async function sealEvent(sealer, event) {
  const { title, text } = event.content ?? {};
  const { form, input } = event.data?.interaction ?? {};
  const typed = await sealer.seal({ title, text, form, input }, { enroll: true, otherwise: redactSensitive });
  return {
    ...event,
    content: { ...event.content, title: typed.title, text: typed.text },
    ...(event.data?.interaction ? { data: { ...event.data, interaction: { ...event.data.interaction, form: typed.form, input: typed.input } } } : {}),
  };
}
