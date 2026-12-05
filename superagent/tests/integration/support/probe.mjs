#!/usr/bin/env node
// Probe Connector of the integration suite: the only Connector a test instance has.
//
// An External Connector (docs/external-connector.md, protocol 0.2) that the
// Core spawns like any other: protocol on stdin/stdout, nothing else there.
// It imports nothing from the product, so it checks the documented protocol
// from outside.
//
// The test runner drives it through two files in the control directory given
// as argv[2] (the Core owns stdin/stdout):
//   commands.ndjson  runner -> probe, appended by the runner, tailed here
//     { op: 'emit', event }            write one EVENT (fields merged into the envelope)
//     { op: 'rule', id, when, then }   how to answer matching action requests
//          when: { name?, input?: { key: value } }   then: { delayMs?, hold?, error?, result? }, times?
//     { op: 'release', gate }          let requests held on `gate` go on
//     { op: 'world', patch }           chats / messages the queries answer from
//     { op: 'fail', error }            STATUS failed, then exit 1 (a lost login)
//     { op: 'crash' }                  exit 1 without a word
//   ledger.ndjson    probe -> runner, appended here, tailed by the runner
//     { at, kind: 'boot' | 'request' | 'result' | 'held' | 'event' | 'command' | 'exit', ... }
// commands.offset keeps how far commands were read, so a probe the Core
// restarts neither replays nor loses a command.

import fs from 'node:fs';
import path from 'node:path';

const ctl = process.argv[2];
if (!ctl) { process.stderr.write('probe: control directory argument is required\n'); process.exit(2); }
const config = JSON.parse(process.env.PERSONAL_AGENT_CONNECTOR_CONFIG ?? '{}');
delete process.env.PERSONAL_AGENT_CONNECTOR_CONFIG;
const name = config.channel || 'probe';
const files = {
  commands: path.join(ctl, 'commands.ndjson'),
  offset: path.join(ctl, 'commands.offset'),
  ledger: path.join(ctl, 'ledger.ndjson'),
  world: path.join(ctl, 'world.json'),
};

const ledger = (kind, fields = {}) => fs.appendFileSync(files.ledger, `${JSON.stringify({ at: Date.now(), kind, ...fields })}\n`);
const write = (message) => process.stdout.write(`${JSON.stringify({ protocol_version: '0.2', ...message })}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// What the queries answer from, and who the owner and the bot are. The runner
// may write world.json before the Core starts, and patch it later.
const world = {
  owner: { id: 'u-owner', target: { chat_id: 'dm-owner' } },
  self: { id: 'u-bot' },
  manifest: null,
  chats: [{ chat_id: 'grp-1', name: 'Probe group', chat_status: 'normal' }],
  messages: [],   // { message_id, chat_id, thread_id?, sender: { id, name }, msg_type, content, conversation }
  members: {},    // chat_id -> [{ user_id, name, is_bot, is_self, deleted }]
  media: {},      // message_id -> [{ kind, name, size, mime_type, path }]
};
try { Object.assign(world, JSON.parse(fs.readFileSync(files.world, 'utf8'))); } catch { /* defaults */ }

const DEFAULT_MANIFEST = {
  protocol_version: '0.2',
  name,
  version: 'probe/0.1',
  capabilities: ['events', 'actions'],
  actions: {
    'message.send': { content: ['markdown', 'file'], mentions: true },
    'message.reply': { content: ['markdown', 'file'], mentions: true, thread: true },
    'message.react': {},
    'message.retract': {},
  },
  queries: ['chat.list', 'chat.messages', 'thread.messages', 'message.media', 'message.search', 'chat.members.list'],
  auth_schema: { type: 'object', additionalProperties: false },
  config_schema: { type: 'object', additionalProperties: false },
};

let rules = [];
const gates = new Map();     // gate -> [resolve]
const released = new Set();
let outbound = 0;
let tailing = null;
let stopping = false;
const where = new Map();     // message id -> conversation, for the chat_id of a reply

function matches(when = {}, { name: action, input }) {
  if (when.name && when.name !== action) return false;
  return Object.entries(when.input ?? {}).every(([key, value]) => JSON.stringify(input?.[key]) === JSON.stringify(value));
}

function defaultResult(action, input) {
  const page = (messages) => ({ messages, has_more: false });
  if (action === 'message.send' || action === 'message.reply') {
    outbound += 1;
    const message_id = `out-${process.pid}-${outbound}`;
    const conversation = action === 'message.reply' ? where.get(input.message_id) : { id: input.chat_id };
    if (conversation) where.set(message_id, conversation);
    // A real chat's history holds the agent's own messages too (P4 finds the
    // id of the message it is asked to recall there).
    if (conversation?.id) {
      world.messages.push({ message_id, chat_id: conversation.id, ...(conversation.thread_id ? { thread_id: conversation.thread_id } : {}),
        sender: { id: world.self.id, name: 'Vega' }, msg_type: input.content?.type === 'file' ? 'file' : 'text',
        content: input.content?.text ?? `[file ${input.content?.name ?? ''}]`, conversation });
    }
    return { message_id, ...(conversation?.id ? { chat_id: conversation.id } : {}),
      ...(conversation?.thread_id ? { thread_id: conversation.thread_id } : {}) };
  }
  if (action === 'message.react') { outbound += 1; return { reaction_id: `re-${process.pid}-${outbound}`, message_id: input.message_id }; }
  if (action === 'message.reaction.delete' || action === 'message.retract') return {};
  if (action === 'chat.list') return { chats: world.chats, has_more: false };
  if (action === 'chat.get') return { name: world.chats.find((chat) => chat.chat_id === input.chat_id)?.name ?? null };
  if (action === 'chat.messages') return page(world.messages.filter((item) => item.chat_id === input.chat_id));
  if (action === 'thread.messages') return page(world.messages.filter((item) => item.thread_id === input.thread_id || item.message_id === input.thread_id));
  if (action === 'message.search') return page(world.messages.filter((item) => String(item.content).includes(input.query)));
  if (action === 'chat.members.list') return { members: world.members[input.chat_id] ?? [], has_more: false };
  if (action === 'message.media') return { media: world.media[input.message_id] ?? [] };
  throw new Error(`probe does not serve ${action}`);
}

async function runAction(payload) {
  const index = rules.findIndex((rule) => matches(rule.when, payload));
  const rule = index >= 0 ? rules[index] : null;
  if (rule && Number.isInteger(rule.times) && (rule.times -= 1) <= 0) rules.splice(index, 1);
  const then = rule?.then ?? {};
  if (then.delayMs) await sleep(then.delayMs);
  if (then.hold && !released.has(then.hold)) {
    ledger('held', { gate: then.hold, name: payload.name });
    await new Promise((resolve) => gates.set(then.hold, [...(gates.get(then.hold) ?? []), resolve]));
  }
  if (then.error) throw new Error(String(then.error));
  return then.result ?? defaultResult(payload.name, payload.input);
}

// A file content arrives as a path to a snapshot the Core deletes once the
// action settles, so the bytes are read here, when a real Connector uploads them.
function uploaded(input) {
  if (input?.content?.type !== 'file' || !input.content.path) return {};
  try { return { file_text: fs.readFileSync(input.content.path, 'utf8').slice(0, 4096) }; } catch (error) { return { file_error: error.code ?? String(error) }; }
}

async function handle(request) {
  const { id, operation, payload } = request;
  ledger('request', { id, operation, ...(operation === 'action' ? { name: payload?.name, input: payload?.input, ...uploaded(payload?.input) } : {}) });
  const answer = (result, error = null) => {
    ledger('result', { id, operation, ok: error === null, ...(error === null ? { result } : { error }) });
    write(error === null ? { type: 'RESULT', request_id: id, ok: true, result } : { type: 'RESULT', request_id: id, ok: false, error });
  };
  try {
    if (operation === 'spec') return answer({ manifest: world.manifest ?? DEFAULT_MANIFEST });
    if (operation === 'check') return answer({ version: 'probe/0.1', owner: world.owner, self: world.self });
    if (operation === 'start') { answer({ started: true }); startTailing(); return undefined; }
    if (operation === 'pause') { stopTailing(); return answer({ paused: true }); }
    if (operation === 'stop') {
      stopping = true;
      stopTailing();
      answer({ stopped: true });
      ledger('exit', { reason: 'stop' });
      return setImmediate(() => process.exit(0));
    }
    if (operation === 'action') return answer(await runAction(payload));
    throw new Error(`unsupported connector operation: ${operation}`);
  } catch (error) {
    return answer(null, error instanceof Error ? error.message : String(error));
  }
}

function emit(fields) {
  const conversation = fields.conversation ?? null;
  const event = {
    type: 'EVENT', connector: name, instance: config.instance || name,
    occurred_at: Date.now(),
    ...fields,
  };
  if (event.message?.id && conversation) where.set(event.message.id, conversation);
  ledger('event', { id: event.id, event_kind: event.kind, message_id: event.message?.id ?? null });
  write(event);
}

function command(line) {
  const item = JSON.parse(line);
  ledger('command', { op: item.op, ...(item.id ? { id: item.id } : {}) });
  if (item.op === 'emit') emit(item.event);
  else if (item.op === 'rule') rules.push({ id: item.id, when: item.when, then: item.then, times: item.times });
  else if (item.op === 'release') {
    released.add(item.gate);
    for (const resolve of gates.get(item.gate) ?? []) resolve();
    gates.delete(item.gate);
  } else if (item.op === 'world') Object.assign(world, item.patch);
  else if (item.op === 'fail') {
    write({ type: 'STATUS', connector: name, status: 'failed', detail: { error: String(item.error ?? 'probe failed') } });
    ledger('exit', { reason: 'fail' });
    setImmediate(() => process.exit(1));
  } else if (item.op === 'crash') {
    ledger('exit', { reason: 'crash' });
    process.exit(1);
  }
}

function readOffset() {
  try { return Number(fs.readFileSync(files.offset, 'utf8')) || 0; } catch { return 0; }
}

function tail() {
  let size;
  try { size = fs.statSync(files.commands).size; } catch { return; }
  let offset = readOffset();
  if (size <= offset) return;
  const fd = fs.openSync(files.commands, 'r');
  const buffer = Buffer.alloc(size - offset);
  fs.readSync(fd, buffer, 0, buffer.length, offset);
  fs.closeSync(fd);
  const text = buffer.toString('utf8');
  const end = text.lastIndexOf('\n');
  if (end < 0) return;                       // a line still being appended
  for (const line of text.slice(0, end).split('\n')) {
    offset += Buffer.byteLength(line, 'utf8') + 1;
    fs.writeFileSync(files.offset, String(offset));
    if (line.trim()) {
      try { command(line); } catch (error) { ledger('command_error', { error: String(error?.message ?? error) }); }
    }
  }
}

function startTailing() { if (!tailing) tailing = setInterval(tail, 25); }
function stopTailing() { if (tailing) clearInterval(tailing); tailing = null; }

ledger('boot', { pid: process.pid });

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  input += chunk;
  let newline;
  while ((newline = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    if (!line.trim()) continue;
    let request;
    try { request = JSON.parse(line); } catch { continue; }
    if (request?.type === 'REQUEST') void handle(request);
  }
});
// The Core is gone (killed): a Connector does not outlive it.
process.stdin.on('end', () => { if (!stopping) { ledger('exit', { reason: 'stdin_closed' }); process.exit(0); } });
process.on('SIGTERM', () => { ledger('exit', { reason: 'SIGTERM' }); process.exit(0); });
