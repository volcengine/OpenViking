// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ChatRoster,
  collectRosterMembers,
  lookupMemberName,
  parseRosterPayload,
  registerNameResolver,
  sanitizeMemberName,
} from '../src/roster.mjs';

const quietLogger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

describe('sanitizeMemberName', () => {
  it('keeps names as single whitespace-free tokens', () => {
    assert.equal(sanitizeMemberName('张 三'), '张_三');
    assert.equal(sanitizeMemberName('  Alice  Example '), 'Alice_Example');
  });

  it('neutralizes bracket-metadata forgery attempts', () => {
    // `[`, `]`, `=`, control chars all collapse: the result cannot open or close
    // a daemon-authenticated bracket or introduce a key=value token.
    assert.equal(sanitizeMemberName('x] [chat=oc_evil'), 'x_chat_oc_evil');
    assert.equal(sanitizeMemberName('a\nb\u0000c'), 'a_b_c');
    assert.ok(!/[[\]=\s]/.test(sanitizeMemberName('e] [from=me] =')));
  });

  it('caps length and returns null for empty input', () => {
    assert.equal(sanitizeMemberName('x'.repeat(100)).length, 40);
    assert.equal(sanitizeMemberName('   '), null);
    assert.equal(sanitizeMemberName(null), null);
  });
});

describe('collectRosterMembers', () => {
  it('reads users and bots buckets and drops invalid entries', () => {
    const members = collectRosterMembers({
      users: [
        { name: 'Alice', open_id: 'ou_alice12345678' },
        { name: '', open_id: 'ou_unnamed123456' },
        { name: 'NoId' },
      ],
      bots: [{ name: 'Helper Bot', open_id: 'ou_bot123456789' }],
    });
    assert.deepEqual(members, [
      { id: 'ou_alice12345678', name: 'Alice' },
      { id: 'ou_bot123456789', name: 'Helper_Bot' },
    ]);
  });
});

describe('parseRosterPayload', () => {
  it('reads the current lark-cli shape (member_id) and reports unnamed members', () => {
    const parsed = parseRosterPayload({
      chat_id: 'oc_chat123456',
      users: [
        { member_id: 'ou_alice12345678', name: 'Alice', tenant_key: 't' },
        { member_id: 'ou_unnamed123456', name: '', tenant_key: 't' },
      ],
      bots: [{ app_id: 'cli_x', member_id: 'ou_bot123456789', name: 'Helper' }],
      has_more: false,
      truncations: 0,
    });
    assert.deepEqual(parsed.members, [
      { id: 'ou_alice12345678', name: 'Alice' },
      { id: 'ou_bot123456789', name: 'Helper' },
    ]);
    assert.deepEqual([...parsed.unnamedIds], ['ou_unnamed123456']);
    assert.equal(parsed.incomplete, false);
    assert.deepEqual(parsed.buckets, ['users:2', 'bots:1']);
  });

  it('accepts unknown buckets and alternate id/name fields', () => {
    const parsed = parseRosterPayload({
      member_list: [
        { user_id: 'ou_carol12345678', display_name: 'Carol' },
        { open_id: 'ou_dave123456789', name: '  ', en_name: 'Dave' },
        { user_id: 'not-an-open-id', name: 'Nobody' },
      ],
      page_token: '',
      tags: ['a', 'b'],
    });
    assert.deepEqual(parsed.members, [
      { id: 'ou_carol12345678', name: 'Carol' },
      { id: 'ou_dave123456789', name: 'Dave' },
    ]);
    assert.equal(parsed.droppedNoId, 1);
    assert.deepEqual(parsed.buckets, ['member_list:3']);
  });

  it('flags a paged or truncated roster as incomplete', () => {
    assert.equal(parseRosterPayload({ users: [], has_more: true }).incomplete, true);
    assert.equal(parseRosterPayload({ users: [], truncations: 2 }).incomplete, true);
  });

  it('does not count a member as unnamed when another entry names them', () => {
    const parsed = parseRosterPayload({
      users: [{ member_id: 'ou_alice12345678', name: '' }],
      members: [{ open_id: 'ou_alice12345678', name: 'Alice' }],
    });
    assert.deepEqual(parsed.members, [{ id: 'ou_alice12345678', name: 'Alice' }]);
    assert.equal(parsed.unnamedIds.size, 0);
  });
});

function makeRoster({ members, ttlMs = 600_000, warmTimeoutMs = 50 } = {}) {
  const state = { fetches: 0, fail: false, nowMs: 1_000_000, members };
  const roster = new ChatRoster({
    fetchMembers: async () => {
      state.fetches += 1;
      if (state.fail) throw new Error('lark-cli exploded');
      return { users: state.members, bots: [] };
    },
    ttlMs,
    warmTimeoutMs,
    logger: quietLogger,
    now: () => state.nowMs,
  });
  return { roster, state };
}

describe('ChatRoster', () => {
  it('caches per chat within the TTL and refreshes after expiry', async () => {
    const { roster, state } = makeRoster({
      members: [{ name: 'Alice', open_id: 'ou_alice12345678' }],
    });
    await roster.warm('oc_chat123456');
    await roster.warm('oc_chat123456');
    assert.equal(state.fetches, 1);
    assert.equal(roster.nameForId('oc_chat123456', 'ou_alice12345678'), 'Alice');
    state.nowMs += 601_000; // past the TTL
    await roster.warm('oc_chat123456');
    assert.equal(state.fetches, 2);
  });

  it('never fails a caller when the fetch errors and keeps the stale cache', async () => {
    const { roster, state } = makeRoster({
      members: [{ name: 'Alice', open_id: 'ou_alice12345678' }],
    });
    await roster.warm('oc_chat123456');
    state.fail = true;
    state.nowMs += 601_000;
    assert.equal(await roster.warm('oc_chat123456'), false);
    // Stale names remain usable; unknown ids still miss (stub fallback upstream).
    assert.equal(roster.nameForId('oc_chat123456', 'ou_alice12345678'), 'Alice');
    assert.equal(roster.nameForId('oc_chat123456', 'ou_other1234567'), null);
  });

  it('bounds warm() by its timeout instead of blocking ingest', async () => {
    const roster = new ChatRoster({
      fetchMembers: () => new Promise(() => {}), // never resolves
      warmTimeoutMs: 20,
      logger: quietLogger,
    });
    const startedAt = Date.now();
    assert.equal(await roster.warm('oc_chat123456'), false);
    assert.ok(Date.now() - startedAt < 1_000);
  });

  it('resolves names case-insensitively with _ and spaces equivalent', async () => {
    const { roster } = makeRoster({
      members: [
        { name: '张 三', open_id: 'ou_zhang1234567' },
        { name: 'Alice', open_id: 'ou_alice12345678' },
      ],
    });
    assert.deepEqual(
      await roster.resolveNames('oc_chat123456', ['张_三', 'alice']),
      [{ name: '张_三', id: 'ou_zhang1234567' }, { name: 'alice', id: 'ou_alice12345678' }],
    );
  });

  it('forces one refresh on a miss before rejecting an unknown name', async () => {
    const { roster, state } = makeRoster({
      members: [{ name: 'Alice', open_id: 'ou_alice12345678' }],
    });
    await roster.warm('oc_chat123456');
    state.members = [
      { name: 'Alice', open_id: 'ou_alice12345678' },
      { name: 'Newcomer', open_id: 'ou_new123456789' },
    ];
    // The cached roster misses; a forced refresh picks up the new member.
    assert.deepEqual(
      await roster.resolveNames('oc_chat123456', ['Newcomer']),
      [{ name: 'Newcomer', id: 'ou_new123456789' }],
    );
    assert.equal(state.fetches, 2);
    await assert.rejects(
      () => roster.resolveNames('oc_chat123456', ['Ghost']),
      /unknown member name.*Ghost/,
    );
  });

  it('rejects ambiguous names listing the candidates', async () => {
    const { roster } = makeRoster({
      members: [
        { name: 'Alex', open_id: 'ou_alexone123456' },
        { name: 'alex', open_id: 'ou_alextwo123456' },
      ],
    });
    await assert.rejects(
      () => roster.resolveNames('oc_chat123456', ['Alex']),
      (error) => {
        assert.match(error.message, /ambiguous/);
        assert.match(error.message, /ou_alexone123456/);
        assert.match(error.message, /ou_alextwo123456/);
        return true;
      },
    );
  });

  it('rejects with a roster-unavailable error when the fetch never succeeds', async () => {
    const { roster, state } = makeRoster({ members: [] });
    state.fail = true;
    await assert.rejects(
      () => roster.resolveNames('oc_chat123456', ['Alice']),
      /roster is unavailable/,
    );
  });
});

describe('ChatRoster name-miss logging', () => {
  function recordingLogger() {
    const events = [];
    const logger = {
      debug(event, details) { events.push({ level: 'debug', event, details }); },
      info(event, details) { events.push({ level: 'info', event, details }); },
      warn(event, details) { events.push({ level: 'warn', event, details }); },
      error() {},
      child() { return this; },
    };
    return { logger, events };
  }

  it('logs one redacted miss per member and roster, telling absent from unnamed', async () => {
    const { logger, events } = recordingLogger();
    const roster = new ChatRoster({
      fetchMembers: async () => ({
        users: [
          { member_id: 'ou_alice12345678', name: 'Alice' },
          { member_id: 'ou_unnamed123456', name: '' },
        ],
      }),
      logger,
    });
    await roster.warm('oc_chat123456');
    assert.equal(roster.nameForId('oc_chat123456', 'ou_alice12345678'), 'Alice');
    assert.equal(roster.nameForId('oc_chat123456', 'ou_unnamed123456'), null);
    assert.equal(roster.nameForId('oc_chat123456', 'ou_c520a8e8xxxxxx'), null);
    assert.equal(roster.nameForId('oc_chat123456', 'ou_c520a8e8xxxxxx'), null); // deduped
    assert.equal(roster.nameForId('oc_chat123456', 'me'), null); // not an open_id: silent
    const misses = events.filter((entry) => entry.event === 'roster_name_miss');
    assert.equal(misses.length, 2);
    assert.deepEqual(misses.map((entry) => [entry.details.member, entry.details.reason]), [
      ['ou_unnamed1', 'no_usable_name'],
      ['ou_c520a8e8', 'not_in_roster'],
    ]);
    assert.equal(misses[1].details.rosterSize, 1);
    assert.equal(misses[1].details.chatId, 'oc_chat123456');
    assert.ok(!JSON.stringify(misses).includes('ou_c520a8e8xxxxxx'));
    const refreshed = events.find((entry) => entry.event === 'roster_refreshed');
    assert.equal(refreshed.level, 'info'); // something was dropped
    assert.equal(refreshed.details.unnamed, 1);
  });

  it('stays silent when no roster was ever fetched for the chat', () => {
    const { logger, events } = recordingLogger();
    const roster = new ChatRoster({ fetchMembers: async () => ({}), logger });
    assert.equal(roster.nameForId('oc_never123456', 'ou_c520a8e8xxxxxx'), null);
    assert.equal(events.length, 0);
  });

  it('includes the chat in roster_fetch_failed', async () => {
    const { logger, events } = recordingLogger();
    const roster = new ChatRoster({ fetchMembers: async () => { throw new Error('nope'); }, logger });
    await roster.warm('oc_chat123456');
    const failed = events.find((entry) => entry.event === 'roster_fetch_failed');
    assert.equal(failed.details.chatId, 'oc_chat123456');
  });
});

describe('process-wide name resolver', () => {
  it('serves registered lookups and fails closed on resolver errors', () => {
    try {
      registerNameResolver((chatId, userId) => (userId === 'ou_alice12345678' ? 'Alice' : null));
      assert.equal(lookupMemberName('oc_chat123456', 'ou_alice12345678'), 'Alice');
      assert.equal(lookupMemberName('oc_chat123456', 'ou_other1234567'), null);
      registerNameResolver(() => { throw new Error('boom'); });
      assert.equal(lookupMemberName('oc_chat123456', 'ou_alice12345678'), null);
    } finally {
      registerNameResolver(null);
    }
    assert.equal(lookupMemberName('oc_chat123456', 'ou_alice12345678'), null);
  });
});
