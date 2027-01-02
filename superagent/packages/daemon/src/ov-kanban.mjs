// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The file format from agent-plugins/skills/ov-kanban. The daemon acts as
// the single writer for this private board. Never run the Skill's external
// loop or let a worker use another OpenViking identity.
import { createHash } from 'node:crypto';

const digest = (text) => createHash('sha256').update(text, 'utf8').digest('hex');
const stamp = (ms) => new Date(ms).toISOString().replace(/\.\d+Z$/, '+0000');
const status = { proposed: 'open', open: 'open', active: 'in_progress', handing_off: 'blocked', paused: 'blocked', blocked: 'blocked',
  needs_user: 'needs_user', done: 'done', cancelled: 'cancelled' };

// Match Python str.splitlines(keepends=True) line boundaries used by OpenViking /content/read.
const SPLIT_LINES = /[^\r\n\v\f\x1c-\x1e\x85\u2028\u2029]*(?:\r\n|[\r\n\v\f\x1c-\x1e\x85\u2028\u2029]|$)/g;

function splitLines(text) {
  return (String(text ?? '').match(SPLIT_LINES) ?? []).filter((line) => line.length > 0);
}

function advanceArchiveTail(previousTail, previousLines, addedText) {
  const addedLines = splitLines(addedText);
  const tailLines = [...splitLines(previousTail), ...addedLines].slice(-2);
  return {
    archiveLines: (previousLines ?? 0) + addedLines.length,
    archiveTail: tailLines.join(''),
    archiveTailLines: tailLines.length,
  };
}

export function kanbanPath(instanceId, name) {
  const board = `ovsa-${instanceId}`;
  if (!/^ovsa-[a-z][a-z0-9-]{0,31}$/.test(board) || !/^\d{4}-\d\d-\d\d-[a-f0-9]{12}$/.test(name)) {
    throw new Error('Invalid OV Kanban path');
  }
  const root = `viking://~/resources/kanban/${board}`;
  return { board, uri: `${root}/${name}.md`, archive: `${root}/archive/${name}.md` };
}

export function taskMarkdown(goal) {
  const { board, archive } = kanbanPath(goal.instance, goal.name);
  const log = goal.log.map((entry) => `- ${stamp(entry.at)} ${entry.text}`);
  const quote = (text) => text ? text.split('\n').map((line) => `> ${line}`) : [];
  return [
    '---', `id: ${goal.name}`, `title: ${JSON.stringify(goal.title)}`, `status: ${status[goal.status]}`,
    `owner:${goal.status === 'active' ? ` ovsa@${goal.instance}` : ''}`, `board: ${board}`,
    `updated: ${stamp(goal.updatedAt)}`, `ovsa_task: ${goal.id}`, `ovsa_revision: ${goal.revision}`,
    `ovsa_state: ${goal.status}`, '---', '',
    '## Goal', `- [${goal.status === 'done' ? 'x' : ' '}] ${goal.objective.replaceAll('\n', '\n  ')}`, '',
    '## Context', `OVSA ${goal.instance} / ${goal.id} · ${goal.turns}/${goal.until}`,
    `Archive: ${archive}`,
    ...(goal.rationale ? [`Rationale: ${goal.rationale.replaceAll('\n', '\n  ')}`] : []),
    ...quote(goal.reason), '',
    '## Decisions', ...goal.decisions.map((entry) => `- ${entry}`), '',
    '## Progress', ...goal.progress.map((entry) => `- ${entry}`),
    ...(goal.artifacts ?? []).map((uri) => `- ${uri}`), ...quote(goal.result), '',
    '## Next', ...(goal.next ? [`- [ ] ${goal.next}`] : []), '',
    '## Questions', ...quote(goal.question), '',
    ...(goal.handoff ? [
      '## Handoff',
      `- id: ${goal.handoff.id}`,
      `- status: ${goal.handoff.status}`,
      `- kind: ${goal.handoff.kind}`,
      `- target: ${goal.handoff.target}`,
      `- action: ${goal.handoff.action}`,
      ...(goal.handoff.payload ? [`- payload: ${goal.handoff.payload.replaceAll('\n', '\n  ')}`] : []),
      ...(goal.handoff.approval ? [`- approval: ${goal.handoff.approval.replaceAll('\n', '\n  ')}`] : []),
      ...(goal.handoff.outcome ? [`- outcome: ${goal.handoff.outcome}`] : []),
      '',
    ] : []),
    '## Log', ...log, '',
  ].join('\n');
}

// Move replaced steps and older records verbatim. Revision numbers also
// identify an append whose acknowledgement was lost during a restart.
export function fold(goal, replaced = [], previous) {
  const lines = replaced.filter(Boolean);
  if (previous && status[previous] !== status[goal.status]) {
    lines.unshift(`${status[previous]} -> ${status[goal.status]}`);
  }
  while (goal.log.length > 10) {
    const old = goal.log.shift();
    lines.push(`- ${stamp(old.at)} ${old.text}`);
  }
  for (const list of [goal.progress, goal.decisions]) {
    while (list.length > 10) lines.push(`- ${list.shift()}`);
  }
  return lines.length ? `### ${stamp(goal.updatedAt)} ovsa@${goal.instance} · ${goal.id} #${goal.revision}\n\n${lines.join('\n')}\n\n` : '';
}

const conflict = () => Object.assign(new Error('OV Kanban content changed'), { code: 'goal_conflict' });
const existsError = (error) => error?.httpStatus === 409 || error?.ovCode === 'ALREADY_EXISTS';

async function read(client, uri, { offset = 0, limit = -1 } = {}) {
  try {
    const { result, meta } = await client.json(
      `/api/v1/content/read?uri=${encodeURIComponent(uri)}&offset=${offset}&limit=${limit}&raw=true&with_meta=true`,
    );
    if (typeof result !== 'string') throw conflict();
    return { text: result, hash: digest(result), version: meta?.timestamp_version };
  } catch (error) {
    if (error.httpStatus === 404) return { text: '', hash: null };
    throw error;
  }
}

async function write(client, uri, current, text, append, signal) {
  // A read or partial publish can outlive its daemon. Let the replacement
  // replay the queued bytes instead of starting another write after stop.
  const send = (route, body) => {
    signal?.throwIfAborted();
    return client.json(route, body);
  };
  const mode = current.hash === null ? 'create' : append ? 'append' : 'replace';
  const payload = { uri, mode, content: text, wait: false };
  if (mode !== 'create' && current.version != null) {
    // Never round a version or silently drop a precondition supplied by OV.
    if (!Number.isSafeInteger(current.version) || current.version < 0) throw conflict();
    payload.expected_timestamp_version = current.version;
  }
  try {
    await send('/api/v1/content/write', payload);
  } catch (error) {
    // Older OV versions require an existing parent on first creation.
    if (mode !== 'create' || error.httpStatus !== 404) throw error;
    const parts = uri.slice('viking://~/resources/'.length).split('/').slice(0, -1);
    let dir = 'viking://~/resources';
    for (const part of parts) {
      dir += `/${part}`;
      try { await send('/api/v1/fs/mkdir', { uri: dir }); } catch (mkdirError) {
        if (mkdirError.ovCode !== 'ALREADY_EXISTS' && mkdirError.httpStatus !== 409) throw mkdirError;
      }
    }
    await send('/api/v1/content/write', payload);
  }
}

// The durable outbox retains the exact bytes until both files agree. First
// writes use mode=create directly (no pre-read). Subsequent archive appends
// read only the trailing 2 lines via offset to avoid O(N²) read amplification
// while still verifying continuity, lost-ack replay, and CAS version checks.
export async function publishKanban(client, path, change, previous, signal) {
  const hash = digest(change.body);
  let file = null;
  let mainAlreadyWritten = false;
  if (previous.file_hash === null) {
    try {
      await write(client, path.uri, { hash: null }, change.body, false, signal);
      mainAlreadyWritten = true;
    } catch (error) {
      if (!existsError(error)) throw error;
      file = await read(client, path.uri);
      if (file.hash !== hash) throw conflict();
      mainAlreadyWritten = true;
    }
  } else {
    file = await read(client, path.uri);
    if (file.hash !== previous.file_hash && file.hash !== hash) throw conflict();
  }

  let archiveHash = previous.archive_hash;
  let archiveLines = previous.archive_lines ?? null;
  let archiveTail = previous.archive_tail ?? null;
  let archiveTailLines = previous.archive_tail_lines ?? null;

  if (change.archive) {
    if (archiveHash === null) {
      try {
        await write(client, path.archive, { hash: null }, change.archive, true, signal);
      } catch (error) {
        if (!existsError(error)) throw error;
        const archive = await read(client, path.archive);
        if (archive.text !== change.archive) throw conflict();
      }
      archiveHash = digest(change.archive);
      ({ archiveLines, archiveTail, archiveTailLines } = advanceArchiveTail('', 0, change.archive));
    } else if (archiveLines > 0 && typeof archiveTail === 'string') {
      const offset = Math.max(0, archiveLines - (archiveTailLines || 0));
      const tail = await read(client, path.archive, { offset, limit: -1 });
      if (tail.hash === null) throw conflict();
      if (tail.text === archiveTail) {
        await write(client, path.archive, tail, change.archive, true, signal);
      } else if (tail.text !== archiveTail + change.archive) {
        throw conflict();
      }
      archiveHash = digest(`${archiveHash}:${change.archive}`);
      ({ archiveLines, archiveTail, archiveTailLines } = advanceArchiveTail(archiveTail, archiveLines, change.archive));
    } else {
      // Legacy row migrated without tail metadata: perform one full read to backfill.
      const archive = await read(client, path.archive);
      if (archive.hash === archiveHash) {
        await write(client, path.archive, archive, change.archive, true, signal);
        const full = archive.text + change.archive;
        archiveHash = digest(full);
        ({ archiveLines, archiveTail, archiveTailLines } = advanceArchiveTail('', 0, full));
      } else if (archive.text.endsWith(change.archive)
        && digest(archive.text.slice(0, -change.archive.length)) === archiveHash) {
        archiveHash = archive.hash;
        ({ archiveLines, archiveTail, archiveTailLines } = advanceArchiveTail('', 0, archive.text));
      } else {
        throw conflict();
      }
    }
  }

  if (!mainAlreadyWritten && file.hash !== hash) {
    await write(client, path.uri, file, change.body, false, signal);
  }
  return { hash, archiveHash, archiveLines, archiveTail, archiveTailLines };
}

export async function verifyKanban(client, goal) {
  const file = await read(client, kanbanPath(goal.instance, goal.name).uri);
  if (file.text !== taskMarkdown(goal)) throw conflict();
  return file.text;
}
