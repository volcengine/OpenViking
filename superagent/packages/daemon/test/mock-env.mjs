// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Shared mock environment for harness e2e tests: a real PersonalAgentDaemon wired to a
// fake lark-cli (events fed dynamically through an NDJSON file) and a fake
// codex app-server (scriptable turn outcome, records everything it is told).
// OpenViking is a quiet fake client by default; pass { identity } to turn
// identity injection on and serve that text from it.
// No process.env mutation:
// every path the fake binaries need is embedded into the generated scripts.
//
// Operations, not plumbing:
//   const env = await startMockEnv();
//   env.receive(textMessage({ messageId: 'om-1', text: 'hi' }));
//   await env.waitForCodexInput(/om-1/);
//   env.replies(); env.codexInput(); env.codexSpawnArgs();
//   await env.stop();

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getConfig, projectDir } from '../src/config.mjs';
import { createLogger } from '../src/logger.mjs';
import { PersonalAgentDaemon } from '../src/daemon.mjs';
import { localSocketPath } from '../src/platform/index.mjs';

// Raw Lark im.message.receive_v1 envelope with test defaults. Every field the
// normalizer reads can be overridden; `text` becomes the JSON content body.
export function textMessage({
  messageId,
  text,
  chatId = 'oc-e2e',
  chatType = 'p2p',
  senderId = text.startsWith('/') ? 'ou_mockOwner12345' : 'ou-e2e',
  threadId = null,
  parentId = null,
  rootId = null,
  mentions = null,
  createTimeMs = Date.now(),
  eventId = `evt-${messageId}`,
}) {
  return {
    schema: '2.0',
    header: {
      event_id: eventId,
      event_type: 'im.message.receive_v1',
      tenant_key: 'tenant-e2e',
      create_time: String(createTimeMs),
    },
    event: {
      sender: { sender_id: { open_id: senderId }, sender_type: 'user' },
      message: {
        message_id: messageId,
        chat_id: chatId,
        chat_type: chatType,
        message_type: 'text',
        content: JSON.stringify({ text }),
        create_time: String(createTimeMs),
        ...(threadId ? { thread_id: threadId } : {}),
        ...(parentId ? { parent_id: parentId } : {}),
        ...(rootId ? { root_id: rootId } : {}),
        ...(mentions ? { mentions } : {}),
      },
    },
  };
}

// Raw Lark drive.notice.comment_add_v1 notice: ids only, as the platform
// sends it. The fake lark-cli answers the comment lookups for it (see
// fakeLarkSource): the reply `r-e2e` by ou_e2eCommenter1 reads 帮我看下这段.
export function docComment({
  commentId = 'c-e2e',
  replyId = 'r-e2e',
  fileToken = 'doxE2eToken',
  fromId = 'ou_e2eCommenter1',
  mentioned = true,
  eventId = `evt-${commentId}-${replyId}`,
  createTimeMs = Date.now(),
} = {}) {
  return {
    schema: '2.0',
    header: { event_id: eventId, event_type: 'drive.notice.comment_add_v1', tenant_key: 'tenant-e2e',
      create_time: String(createTimeMs) },
    event: {
      notice_meta: { file_type: 'docx', file_token: fileToken, from_user_id: { open_id: fromId },
        to_user_id: { open_id: 'ou_mockSelf123456' }, notice_type: 'add_comment' },
      comment_id: commentId, reply_id: replyId, is_mentioned: mentioned,
    },
  };
}

function writeExecutable(file, source) {
  fs.writeFileSync(file, `#!/usr/bin/env node\n${source}`, { mode: 0o700 });
}

// Fake lark-cli: --version/--help/doctor/auth status/bot info answer preflight
// (the bot is TestBot, ou_mockSelf123456); `event +subscribe`
// records its pid in SUBSCRIBER and tails EVENTS (NDJSON, appended by
// env.receive) from the start until SIGTERM; +messages-reply,
// +messages-send and drive +add-reply append their argv to REPLIES. A
// document comment reads as one open comment whose reply r-e2e asks
// 帮我看下这段, in a document titled E2E 文档. Everything else gets a
// generic ok JSON so best-effort lookups (roster, chat names) degrade quietly.
// Every call's argv goes to CALLS.
function fakeLarkSource(dir) {
  return `
    import fs from 'node:fs';
    const EVENTS = ${JSON.stringify(path.join(dir, 'events.ndjson'))};
    const REPLIES = ${JSON.stringify(path.join(dir, 'replies.ndjson'))};
    const SUBSCRIBER = ${JSON.stringify(path.join(dir, 'subscriber.pid'))};
    const CALLS = ${JSON.stringify(path.join(dir, 'lark-calls.ndjson'))};
    // Sender names by message id, for messages read back with with_sender_name.
    const SENDERS = ${JSON.stringify(path.join(dir, 'senders.json'))};
    const args = process.argv.slice(2);
    fs.appendFileSync(CALLS, JSON.stringify(args) + '\\n');
    if (args.includes('--version')) { console.log('lark-cli 1.0.56'); process.exit(0); }
    if (args.includes('--help')) {
      console.log('--event-types --quiet +messages-reply +messages-send +chat-list');
      process.exit(0);
    }
    if (args.includes('doctor')) { console.log(JSON.stringify({ ok: true })); process.exit(0); }
    if (args.includes('auth') && args.includes('status')) {
      console.log(JSON.stringify({ identities: { user: { openId: 'ou_mockOwner12345' } } }));
      process.exit(0);
    }
    if (args.includes('/open-apis/bot/v3/info')) {
      console.log(JSON.stringify({ ok: true, identity: 'bot', data: { app_name: 'TestBot', open_id: 'ou_mockSelf123456' } }));
      process.exit(0);
    }
    if (args.includes('+messages-reply') || args.includes('+messages-send')) {
      fs.appendFileSync(REPLIES, JSON.stringify(args) + '\\n');
      console.log(JSON.stringify({ ok: true, data: { message_id: 'om-mock-out' } }));
      process.exit(0);
    }
    if (args.includes('+batch-query-comments')) {
      const commentId = args[args.indexOf('--comment-ids') + 1];
      console.log(JSON.stringify({ ok: true, data: { items: [{ comment_id: commentId, is_whole: false, is_solved: false,
        quote: '第二季度目标', reply_list: { replies: [{ reply_id: 'r-e2e', user_id: 'ou_e2eCommenter1', content: { elements: [
          { type: 'person', person: { user_id: 'ou_mockSelf123456' } }, { type: 'text_run', text_run: { text: ' 帮我看下这段' } },
        ] } }] } }] } }));
      process.exit(0);
    }
    if (args.includes('metas')) {
      console.log(JSON.stringify({ ok: true, data: { metas: [{ doc_token: 'doxE2eToken', title: 'E2E 文档',
        url: 'https://example.feishu.cn/docx/doxE2eToken' }] } }));
      process.exit(0);
    }
    if (args.includes('+get-user')) {
      console.log(JSON.stringify({ ok: true, data: { user: { name: 'Commenter' } } }));
      process.exit(0);
    }
    if (args.includes('+add-reply')) {
      fs.appendFileSync(REPLIES, JSON.stringify(args) + '\\n');
      console.log(JSON.stringify({ ok: true, data: { comment_id: 'c-e2e', reply_id: 'r-e2e-out' } }));
      process.exit(0);
    }
    if (args.includes('/open-apis/im/v1/messages/mget')) {
      const params = JSON.parse(args[args.indexOf('--params') + 1]);
      let senders = {};
      try { senders = JSON.parse(fs.readFileSync(SENDERS, 'utf8')); } catch {}
      const items = params.with_sender_name ? params.message_ids.filter((id) => senders[id]).map((id) => ({
        message_id: id, sender: { id: 'ou-e2e', id_type: 'open_id', sender_type: 'user', sender_name: senders[id] },
      })) : [];
      console.log(JSON.stringify({ ok: true, data: { items } }));
      process.exit(0);
    }
    if (args.includes('+chat-members-list')) {
      console.log(JSON.stringify({ ok: true, data: { users: [], bots: [] } }));
      process.exit(0);
    }
    if (args.includes('event')) {
      fs.writeFileSync(SUBSCRIBER, String(process.pid));
      // ponytail: 20ms file polling; appends are small enough to arrive whole.
      let offset = 0;
      const timer = setInterval(() => {
        let stat;
        try { stat = fs.statSync(EVENTS); } catch { return; }
        if (stat.size <= offset) return;
        const fd = fs.openSync(EVENTS, 'r');
        const buffer = Buffer.alloc(stat.size - offset);
        fs.readSync(fd, buffer, 0, buffer.length, offset);
        fs.closeSync(fd);
        offset = stat.size;
        process.stdout.write(buffer);
      }, 20);
      const bye = () => { clearInterval(timer); process.exit(0); };
      process.on('SIGTERM', bye);
      process.on('SIGINT', bye);
    } else {
      console.log(JSON.stringify({ ok: true, data: {} }));
    }
  `;
}

// Fake codex app-server: newline JSON-RPC over stdio. Appends every turn input
// to INPUT_LOG and its own argv to SPAWN_LOG; turn outcome is fixed per env:
// 'complete' | 'fail' (with FAIL_BLOB) | 'ack-only' | 'silent' (calls
// stay_silent on the newest event= of the turn input over the daemon's agent
// tool socket, as a real runtime's MCP adapter would, then completes) |
// 'reply' (likewise answers the newest message_id= with reply_message "mock reply") |
// 'covers-reply' (waits briefly for steered input, then answers the first
// message with the newest event as decision_id and every event in covers) |
// 'loop' (like 'silent', but a turn whose input says LOOP keeps calling
// stay_silent on that event, new reason wording each time, as a model that
// cannot stop, until turn/interrupt ends it as interrupted; turn/interrupt is
// logged to INPUT_LOG with the turn id as text) | 'reply-loop' (the same with
// the identical reply_message "mock reply" in place of stay_silent).
// The fixture is generated source that imports this module: a URL, not a bare
// path. `D:\...` reads as the `d:` scheme to ESM and fails on a Windows host.
const ACTION_CLIENT = pathToFileURL(fileURLToPath(new URL('../src/actions/client.mjs', import.meta.url))).href;

function fakeCodexSource(dir, { behavior, failBlob, workerProfile }) {
  return `
    import fs from 'node:fs';
    import readline from 'node:readline';
    import { actionEndpoint, callTool } from ${JSON.stringify(ACTION_CLIENT)};
    const INPUT_LOG = ${JSON.stringify(path.join(dir, 'codex-input.log'))};
    const SPAWN_LOG = ${JSON.stringify(path.join(dir, 'codex-spawns.ndjson'))};
    const BEHAVIOR = ${JSON.stringify(behavior)};
    const FAIL_BLOB = ${JSON.stringify(failBlob)};
    fs.appendFileSync(SPAWN_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
    // 'codex exec' is a worker turn (workers scheduler): it reports the
    // request's text back as its draft, then ends the turn. A request that
    // says PROGRESS files an interim result first, and its final report once
    // the router has sent that on (or after a while).
    if (process.argv[2] === 'exec') {
      const prompt = process.argv.at(-1);
      fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'exec', text: prompt }) + '\\n');
      const request = /\\] (TASK[^\\n]*)/.exec(prompt)?.[1] ?? 'no request';
      const emit = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
      const endpoint = actionEndpoint('fake-codex-worker');
      const logError = (error) => fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'tool-error', text: String(error.message) }) + '\\n');
      const sent = () => new Promise((resolve) => {
        const deadline = Date.now() + 8000;
        const poll = () => {
          if (fs.readFileSync(INPUT_LOG, 'utf8').includes('"method":"progress-sent"') || Date.now() > deadline) resolve();
          else setTimeout(poll, 25);
        };
        poll();
      });
      const interim = /PROGRESS/.test(request)
        ? callTool(endpoint, 'task_report', { state: 'progress', summary: 'halfway', public_progress: 'the first half checks out' })
          .then(sent, logError)
        : Promise.resolve();
      const report = prompt.startsWith('[OV Kanban ') && BEHAVIOR === 'goals'
        ? prompt.includes('step 1/') ? { state: 'done', summary: 'tested locally', goal: { complete: false, evidence: '12 checks passed', next: 'choose the target' } }
          : prompt.includes('step 2/') ? { state: 'needs_user', question: 'Which target?' }
            : { state: 'done', summary: 'checked the target', draft: 'Goal verified', goal: { complete: true, evidence: 'staging checks passed' } }
        : { state: 'done', summary: 'checked', draft: 'worker result for: ' + request };
      interim.then(() => callTool(endpoint, 'task_report', report))
        .catch(logError)
        .finally(() => {
          emit({ type: 'thread.started', thread_id: 'th-worker' });
          emit({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } });
          emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
          process.exit(0);
        });
    }
    const send = (payload) => process.stdout.write(JSON.stringify(payload) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    let turnSeq = 0;
    const interrupted = new Set();
    const steered = new Set();
    // 'inbox': a turn whose input says LONG stays open; an inbox notice makes
    // it call message_check, and the lines that follow get one reply that
    // ends the turn. Any other turn replies to its newest line at once.
    let heldTurn = null;
    const turnTexts = new Map();
    const logError = (error) => fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'tool-error', text: String(error.message) }) + '\\n');
    // Preference headers can repeat an id. Take both ids from the same input header.
    const inputs = (text) => [...text.matchAll(/^(?:\\[Lark edit [^\\]\\n]*\\] )?\\[(?:chat|source)=([^\\]\\n]+)/gm)]
      .map(([, header]) => ({ decision: / event=(\\S+)/.exec(header)?.[1], target: / message_id=(\\S+)/.exec(header)?.[1] }))
      .filter(({ decision }) => decision);
    const replyToNewest = (text) => {
      const { decision, target } = inputs(text).at(-1) ?? {};
      if (!decision) return Promise.resolve();
      return callTool(actionEndpoint('fake-codex'), 'reply_message', { decision_id: decision, message_id: target, markdown: 'mock reply' })
        .catch(logError);
    };
    const complete = (turnId) => send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
    rl.on('line', (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      if (msg.method === 'initialize') { send({ id: msg.id, result: {} }); return; }
      if (msg.method === 'initialized') { return; }
      if (msg.method === 'thread/start' || msg.method === 'thread/resume') {
        fs.appendFileSync(SPAWN_LOG + '.threads', JSON.stringify(msg.params) + '\\n');
        send({ id: msg.id, result: { thread: { id: 'thread-mock' } } });
        send({ method: 'thread/started', params: { thread: { id: 'thread-mock' } } });
        return;
      }
      if (msg.method === 'model/list') {
        send({ id: msg.id, result: { data: [
          { id: 'gpt-5.6-sol', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
        ] } });
        return;
      }
      if (msg.method === 'turn/start') {
        const text = msg.params.input.map((part) => part.text).join('');
        fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'turn/start', text, pid: process.pid }) + '\\n');
        const turnId = 'turn-' + (++turnSeq);
        if (BEHAVIOR === 'reject-second' && turnSeq === 2) {
          send({ id: msg.id, error: { code: -32600, message: 'temporary start failure' } });
          return;
        }
        send({ id: msg.id, result: {} });
        turnTexts.set(turnId, text);
        send({ method: 'turn/started', params: { turn: { id: turnId } } });
        if (BEHAVIOR === 'compact' && turnSeq === 2) {
          send({ method: 'item/completed', params: { turnId, item: { type: 'contextCompaction', id: 'compact-1' } } });
        }
        if (BEHAVIOR === 'complete') {
          send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
        } else if (BEHAVIOR === 'silent' || BEHAVIOR === 'reject-second' || BEHAVIOR === 'compact' || BEHAVIOR === 'reply') {
          const { decision, target } = inputs(text).at(-1) ?? {};
          const done = () => send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
          if (!decision) { done(); return; }
          const [tool, input] = BEHAVIOR !== 'reply' ? ['stay_silent', { decision_id: decision, reason: 'mock' }]
            : ['reply_message', { decision_id: decision, message_id: target, markdown: 'mock reply' }];
          callTool(actionEndpoint('fake-codex'), tool, input)
            .then(done, (error) => {
              fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'tool-error', text: String(error.message) }) + '\\n');
              done();
            });
        } else if (BEHAVIOR === 'covers-reply') {
          const done = () => send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'completed' } } });
          setTimeout(() => {
            const current = turnTexts.get(turnId) ?? text;
            const lines = inputs(current);
            const events = lines.map(({ decision }) => decision);
            if (!lines[0]?.target) { done(); return; }
            const input = {
              decision_id: events.at(-1),
              response_to_id: events[0],
              covers: [...new Set(events)],
              message_id: lines[0].target,
              markdown: '2+2=4；3+3=6',
            };
            fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'action-call', tool: 'reply_message', input }) + '\\n');
            callTool(actionEndpoint('fake-codex'), 'reply_message', input)
              .then(done, (error) => {
                fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'tool-error', text: String(error.message) }) + '\\n');
                done();
              });
          }, 250);
        } else if (BEHAVIOR === 'loop' || BEHAVIOR === 'reply-loop') {
          const { decision, target } = inputs(text).at(-1) ?? {};
          const done = (status) => send({ method: 'turn/completed', params: { turn: { id: turnId, status } } });
          if (!decision) { done('completed'); return; }
          const [tool, input] = BEHAVIOR === 'loop' ? ['stay_silent', { decision_id: decision }]
            : ['reply_message', { decision_id: decision, message_id: target, markdown: 'mock reply' }];
          const silence = (reason) => callTool(actionEndpoint('fake-codex'), tool, BEHAVIOR === 'loop' ? { ...input, reason } : input)
            .catch((error) => fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'tool-error', text: String(error.message) }) + '\\n'));
          if (!/LOOP/.test(text)) { silence('mock').then(() => done('completed')); return; }
          // Settles its input first, then waits (up to 2 s) for a line steered
          // in while it works before it starts repeating itself.
          let calls = 0;
          const startedAt = Date.now();
          const loop = () => {
            if (interrupted.has(turnId)) { done('interrupted'); return; }
            if (calls === 1 && !steered.has(turnId) && Date.now() - startedAt < 2000) { setTimeout(loop, 20); return; }
            calls += 1;
            silence('loop wording ' + calls).then(() => setTimeout(loop, 10));
          };
          loop();
        } else if (BEHAVIOR === 'workers') {
          // The router: a TASK line becomes a task; a task report is relayed
          // where the request was made; a worker's interim result is sent on
          // in the router's words.
          const endpoint = actionEndpoint('fake-codex');
          let work = Promise.resolve();
          if (text.includes('[task report]')) {
            const [, msg, event] = /origin: .*message_id=(\\S+) event=(\\S+)/.exec(text) ?? [];
            const draft = text.split('\\n').filter((line) => line.startsWith('| ')).map((line) => line.slice(2)).join('\\n');
            work = callTool(endpoint, 'reply_message', { message_id: msg, decision_id: event, markdown: draft });
          } else if (text.includes('[task progress]')) {
            const id = /progress_id=(\\S+)/.exec(text)?.[1];
            const finding = text.split('\\n').find((line) => line.startsWith('| '))?.slice(2) ?? '';
            work = callTool(endpoint, 'send_task_progress', { progress_id: id, markdown: '先同步一个发现：' + finding })
              .then(() => fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'progress-sent', text: id }) + '\\n'));
          } else if (/TASK/.test(text)) {
            const { decision } = inputs(text).at(-1) ?? {};
            work = callTool(endpoint, 'task', { action: 'create', trigger_ids: [decision], title: 'mock task', worker_profile: ${JSON.stringify(workerProfile)} });
          }
          work.catch(logError).then(() => complete(turnId));
        } else if (BEHAVIOR === 'inbox' || BEHAVIOR === 'inbox-loop') {
          if (/LONG/.test(text) && !text.startsWith('[daemon notice]')) heldTurn = turnId;
          else replyToNewest(text).then(() => complete(turnId));
        } else if (BEHAVIOR === 'switch') {
          // A turn whose input says HOLD works until it is interrupted; the
          // same input handed on by a /runtime switch (behind its notice) is
          // answered at once.
          if (/HOLD/.test(text) && !/\\[daemon notice\\] \\/runtime switched/.test(text)) heldTurn = turnId;
          else replyToNewest(text).then(() => complete(turnId));
        } else if (BEHAVIOR === 'fail') {
          send({ method: 'turn/completed', params: { turn: { id: turnId, status: 'failed', error: { message: FAIL_BLOB } } } });
        }
        return;
      }
      if (msg.method === 'turn/steer') {
        const text = msg.params.input.map((part) => part.text).join('');
        fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'turn/steer', text }) + '\\n');
        steered.add(msg.params.expectedTurnId);
        turnTexts.set(msg.params.expectedTurnId, (turnTexts.get(msg.params.expectedTurnId) ?? '') + '\\n' + text);
        send({ id: msg.id, result: {} });
        if (BEHAVIOR === 'inbox' && heldTurn) {
          if (text.startsWith('[daemon inbox]')) {
            callTool(actionEndpoint('fake-codex'), 'message_check', {})
              .then((result) => fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'tool-result', text: result.text }) + '\\n'), logError);
          } else if (inputs(text).length) {
            const turnId = heldTurn;
            heldTurn = null;
            replyToNewest(text).then(() => complete(turnId));
          }
        }
        return;
      }
      if (msg.method === 'turn/interrupt') {
        if (BEHAVIOR === 'switch') {
          fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'turn/interrupt', text: msg.params.turnId, pid: process.pid }) + '\\n');
          if (heldTurn === msg.params.turnId) heldTurn = null;
        }
        if (BEHAVIOR === 'loop' || BEHAVIOR === 'reply-loop') {
          interrupted.add(msg.params.turnId);
          fs.appendFileSync(INPUT_LOG, JSON.stringify({ method: 'turn/interrupt', text: msg.params.turnId }) + '\\n');
        }
        send({ id: msg.id, result: {} });
        if (BEHAVIOR === 'inbox-loop' && heldTurn === msg.params.turnId) {
          heldTurn = null;
          send({ method: 'turn/completed', params: { turn: { id: msg.params.turnId, status: 'interrupted' } } });
        }
        return;
      }
    });
  `;
}

function readLines(file) {
  let content;
  try { content = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return content.split('\n').filter(Boolean);
}

// `prepare(dir)` runs before the daemon starts, e.g. to steer a fixture
// Connector through files under `<dir>/data`.
export async function startMockEnv({
  codex = {},
  ovCheck = async () => {},
  ovClient = {},
  config: configOverrides = {},
  prepare = null,
} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'superagent-mock-'));
  const binDir = path.join(dir, 'bin');
  fs.mkdirSync(binDir);
  const fakeLark = path.join(binDir, 'fake-lark-cli.mjs');
  const fakeCodex = path.join(binDir, 'fake-codex.mjs');
  writeExecutable(fakeLark, fakeLarkSource(dir));
  writeExecutable(fakeCodex, fakeCodexSource(dir, {
    behavior: codex.behavior ?? 'complete',
    workerProfile: codex.workerProfile,
    failBlob: codex.failBlob ?? '',
  }));
  fs.writeFileSync(path.join(dir, 'events.ndjson'), '');

  const openVikingConfigPath = path.join(dir, 'ov-config.json');
  fs.writeFileSync(openVikingConfigPath, JSON.stringify({ user: 'e2e-user' }));

  const config = {
    ...getConfig(),
    projectDir,
    dataDir: path.join(dir, 'data'),
    listenFile: path.join(dir, 'data', 'listen.json'),
    // Match production so a Console attached to the mock daemon can
    // read worker details and timelines through its read-only connection.
    databasePath: path.join(dir, 'data', 'superagent.sqlite3'),
    lockPath: path.join(dir, 'data', 'daemon.lock'),
    // getConfig() derives the socket from the live dataDir; binding it would
    // unlink a running daemon's socket.
    actionSocketPath: localSocketPath(path.join(dir, 'data')),
    tempDir: path.join(dir, 'data', 'tmp'),
    workspace: path.join(dir, 'workspace'),
    larkCliBin: fakeLark,
    codexBin: fakeCodex,
    // TraeX speaks Codex's app-server protocol: the same fake serves it, so
    // a test can switch runtimes (each process logs its pid).
    traexBin: fakeCodex,
    profile: 'test-profile',
    initialModel: '',
    openVikingConfigPath,
    timerStorage: 'sqlite',
    ignoredSenderIds: new Set(),
    port: 0,
    httpEnabled: false,
    dryRun: false,
    logLevel: 'error',
    // The fake codex answers turns on its own; the inbox and workers tests
    // pick their scheduler, and its behaviour, themselves.
    scheduler: 'legacy',
    ...configOverrides,
  };
  const daemon = new PersonalAgentDaemon(config, createLogger('error', { test: 'mock-env' }), {
    ovClient: {
      check: ovCheck,
      namespace: 'mock-namespace',
      messages: new Map(),
      async create(sessionId) { this.messages.set(sessionId, []); return { session_id: sessionId, uri: `viking://session/${sessionId}` }; },
      async append(id, message) { const rows = this.messages.get(id) || []; rows.push({ ...message, parts: [{ type: 'text', text: message.content }] }); this.messages.set(id, rows); },
      async context(id) { return { latest_archive_overview: '', messages: this.messages.get(id) || [], stats: { totalArchives: 0 } }; },
      async request(route) {
        const id = decodeURIComponent(route.slice('/sessions/'.length));
        if (!this.messages.has(id)) throw Object.assign(new Error('Session not found'), { httpStatus: 404 });
        return { session_id: id, uri: `viking://session/${id}`, pending_tokens: 0 };
      },
      ...ovClient,
    },
  });

  const env = {
    dir,
    config,
    daemon,

    // Push one raw Lark event into the live subscription.
    receive(event) {
      fs.appendFileSync(path.join(dir, 'events.ndjson'), `${JSON.stringify(event)}\n`);
    },

    // Everything the fake codex was asked to think about: [{ method, text }].
    codexInput() {
      return readLines(path.join(dir, 'codex-input.log')).map((line) => JSON.parse(line));
    },

    // thread/start and thread/resume params of every fake codex (policy
    // assertions live here: the policy rides as developerInstructions).
    codexThreadParams() {
      return readLines(path.join(dir, 'codex-spawns.ndjson.threads')).map((line) => JSON.parse(line));
    },
    // argv of every fake codex spawn.
    codexSpawnArgs() {
      return readLines(path.join(dir, 'codex-spawns.ndjson')).map((line) => JSON.parse(line));
    },

    // argv of every outbound lark-cli reply/send call.
    replies() {
      return readLines(path.join(dir, 'replies.ndjson')).map((line) => JSON.parse(line));
    },

    // argv of every lark-cli call.
    larkCalls() {
      return readLines(path.join(dir, 'lark-calls.ndjson')).map((line) => JSON.parse(line));
    },

    // Drop the live Lark subscription, as a lost long connection would.
    killLarkSubscriber() {
      process.kill(Number(fs.readFileSync(path.join(dir, 'subscriber.pid'), 'utf8')), 'SIGKILL');
    },

    // [{ summary, metadata }] of every activity of one kind, oldest first.
    activities(kind) {
      return daemon.store.db.prepare('SELECT summary, detail_json FROM activities WHERE kind = ? ORDER BY id')
        .all(kind).map((row) => ({ summary: row.summary, metadata: JSON.parse(row.detail_json || '{}') }));
    },

    async waitFor(predicate, timeoutMs = 8_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error('mock env timed out waiting for condition');
    },

    waitForCodexInput(pattern, timeoutMs) {
      return this.waitFor(
        () => this.codexInput().some((entry) => pattern.test(entry.text)),
        timeoutMs,
      );
    },

    waitForReply(pattern, timeoutMs) {
      return this.waitFor(
        () => this.replies().some((args) => args.some((argument) => pattern.test(argument))),
        timeoutMs,
      );
    },

    async stop() {
      try {
        await daemon.shutdown('mock-env-stop', 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    },
  };

  try {
    prepare?.(dir);
    await daemon.start();
  } catch (error) {
    await env.stop().catch(() => {});
    throw error;
  }
  return env;
}
