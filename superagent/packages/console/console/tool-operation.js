// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Browser and archive readers use the same operation keys. The legacy names
// already identify individual operations. Keep the recorded tool for evidence.
const operations = {
  timer: { create: 'create_timer', list: 'list_timers', cancel: 'cancel_timer', finish: 'finish_timer_occurrence' },
  task: { create: 'task_create', route: 'task_route', stop: 'task_stop' },
  chats: { list: 'list_chats', members: 'list_chat_members' },
  messages: { chat: 'list_chat_messages', thread: 'list_thread_messages', search: 'search_messages' },
};

export function toolName(raw) {
  return typeof raw === 'string' ? raw.trim().replace(/^default_api:/i, '').split('__').at(-1).trim() : undefined;
}

export function parseToolInput(value) {
  if (typeof value !== 'string' || !value.trimStart().startsWith('{')) return value;
  try { return JSON.parse(value); } catch { return value; }
}

export function toolCallLabel(raw, input) {
  const tool = toolName(raw);
  if (!Object.hasOwn(operations, tool)) return tool;
  const action = parseToolInput(input)?.action;
  return toolOperation(tool, action) === tool ? tool : tool + ' · ' + action;
}

export function toolOperation(tool, action) {
  if (typeof action !== 'string' || !Object.hasOwn(operations, tool)) return tool;
  const names = operations[tool];
  return Object.hasOwn(names, action) ? names[action] : tool;
}
