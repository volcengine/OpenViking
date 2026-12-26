// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { OVConnection, readOVConfig } from '../../daemon/src/ov-connection.mjs';
import { OV_SWITCH_FILE } from '../../daemon/src/ov-session-context.mjs';
import { estimateTokens } from '../../daemon/src/token-estimate.mjs';
import { t } from './i18n.mjs';

// Moving an instance to another OpenViking (another server, account or user;
// a new key for the same user is not one) starts its conversation over in a
// session of the new one. The daemon starts that session at the switch, unless
// the owner asked for the conversation so far to go along
// (ov-session-context.mjs switchAnswer). Setup asks each time, with what it
// costs, and leaves the answer for the daemon.

// Each journal line reaches OV under a header ([chat=… source=… message_id=…
// time=… from=…], some 150 ASCII characters), one line at a time: an append
// waits for its OV task. 1.7 lines a second was measured against the hosted
// OpenViking.
const HEADER_TOKENS = 40;
const LINES_PER_SECOND = 1.7;

// What sending the current conversation along would take, when `configPath`
// is another OpenViking than the one the instance is bound to. Null when it is
// the same one, when the instance has not bound one yet or has nothing to
// send, or when either side cannot be read: the daemon then starts from the
// switch, as for a switch made outside setup.
export async function ovSwitchCost({ dataDir, configPath, fetchImpl }) {
  const local = readJournal(dataDir);
  if (!local) return null;
  let identity;
  try {
    ({ namespace: identity } = await new OVConnection(readOVConfig(configPath), { fetch: fetchImpl, timeoutMs: 5_000 }).identity());
  } catch {
    return null;
  }
  if (identity === local.identity) return null;
  return { identity, lines: local.lines, tokens: local.tokens, seconds: Math.ceil(local.lines / LINES_PER_SECOND) };
}

// The identity the daemon bound, and the current epoch's lines that would go.
function readJournal(dataDir) {
  const file = path.join(dataDir, 'superagent.sqlite3');
  if (!fs.existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const bound = db.prepare("SELECT value FROM meta WHERE key = 'ov_session_identity'").get();
    const identity = bound ? JSON.parse(bound.value)?.identity : null;
    if (!identity) return null;
    const epoch = Number.parseInt(db.prepare("SELECT value FROM meta WHERE key = 'global_cognition_epoch'").get()?.value ?? '1', 10);
    let lines = 0;
    let tokens = 0;
    for (const { text } of db.prepare(`SELECT text FROM cognition_journal
      WHERE epoch = ? AND kind != 'control' AND status IN ('PENDING', 'COMMITTED', 'UNCERTAIN')`).iterate(epoch)) {
      lines += 1;
      tokens += estimateTokens(text) + HEADER_TOKENS;
    }
    return lines ? { identity, lines, tokens } : null;
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

const tokenText = (tokens) => (tokens >= 10_000
  ? t(`${Math.round(tokens / 10_000).toLocaleString('zh-CN')} 万`,
    tokens >= 1_000_000 ? `${(tokens / 1_000_000).toFixed(1)}M` : `${Math.round(tokens / 1_000)}k`)
  : tokens.toLocaleString('en-US'));
const timeText = (seconds) => (seconds < 3_600
  ? t(`${Math.max(1, Math.ceil(seconds / 60))} 分钟`, `${Math.max(1, Math.ceil(seconds / 60))} minutes`)
  : t(`${(seconds / 3_600).toFixed(1)} 小时`, `${(seconds / 3_600).toFixed(1)} hours`));

// 'from-now' or 'all'.
export function askOVSwitch(prompter, { lines, tokens, seconds }) {
  const count = lines.toLocaleString('en-US');
  return prompter.select(t('换到另一个 OpenViking 了，旧对话要不要也补进去？', 'This is another OpenViking: send the conversation so far there too?'), [
    {
      label: t('只从现在开始同步（推荐）', 'Sync from now on (recommended)'),
      hint: t('旧对话留在本机，接着聊不受影响，只是不进新库的记忆',
        'it stays on this machine and the agent still picks up from it; it just stays out of the new memory'),
      value: 'from-now',
    },
    {
      label: t(`把 ${count} 条旧对话也补进去`, `Send the ${count} earlier lines too`),
      hint: t(`约 ${tokenText(tokens)} token 要做记忆抽取，后台约 ${timeText(seconds)}补完；实例照常可用，但这期间新消息的记忆也会晚到`,
        `about ${tokenText(tokens)} tokens of memory extraction, some ${timeText(seconds)} in the background; the instance works meanwhile, but memory of new messages waits too`),
      value: 'all',
    },
  ], { back: false });
}

// Left for the daemon when the instance is saved on the new connection. A
// save on a connection that is no switch removes an answer left from before.
export function saveOVSwitch(dataDir, answer) {
  const file = path.join(dataDir, OV_SWITCH_FILE);
  if (!answer) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ version: 1, ...answer, createdAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
}
