// OpenViking stand-in of the integration suite: a test instance never talks to a real OV server.
//
// A small local HTTP server with the routes the Core calls at start-up and per
// turn (ov-connection.mjs, ov-session-context.mjs, ov-recall.mjs, ov-timers.mjs,
// conversation-policy.mjs loadSoul, ov-tools.mjs). It is the existing
// packages/daemon/test/ov-server-fixture.mjs without the node:test context,
// plus the three routes that fixture lacks and a real Core needs:
//   GET /health, GET /api/v1/sessions/:id, GET /api/v1/sessions/:id/context
// No account, no key: it authenticates whoever calls as `user`.
//
// Everything is kept in memory and every request is appended to `logFile`
// (route, status, the uri, and for a query the uris it was answered with:
// never a body), so a test can assert on what the Core mirrored, and on what
// a lookup found, without reading the Core's private state.

import fs from 'node:fs';
import http from 'node:http';

// The Core's own OpenViking tools (`src/ov-tools.mjs`, `src/actions/tools.mjs`):
// the names a case may see the model call, and the only OpenViking tools a
// session is meant to have (U4, U4C).
export const CORE_OV_TOOLS = ['openviking_find', 'openviking_search', 'openviking_read', 'openviking_list',
  'openviking_add_resource', 'openviking_remember', 'openviking_write', 'openviking_memory_admin', 'read_openviking_session_context'];

// The words of a query that are worth matching on, and whether a stored text
// holds one of them. Five characters or more, so "the" and "code" match
// nothing: a case plants a word that occurs nowhere else.
const QUERY_WORDS = /[\p{L}\p{N}][\p{L}\p{N}_-]{4,}/gu;
const matchesQuery = (query, uri, text) => {
  const words = [...String(query ?? '').matchAll(QUERY_WORDS)].map((match) => match[0].toLowerCase());
  const haystack = `${uri}\n${text}`.toLowerCase();
  return words.some((word) => haystack.includes(word));
};
// What find and search show of a hit without a read (`formatHits` in src/ov-tools.mjs).
const abstractOf = (text) => String(text).split('\n').filter((line) => line.trim() && !line.startsWith('#')).join(' ').slice(0, 200);

export async function startOvStandin({ user = 'probe', logFile = null } = {}) {
  const state = {
    user,
    files: new Map(),      // canonical viking:// uri -> text
    sessions: new Map(),   // session id -> { uri, messages: [], commits }
    snapshots: [],         // [{ oid, message, committed_at, files: Map<uri, text> }]
    tasks: new Map(),      // task_id -> { task_id, task_type, status, result?, error? }
    requests: [],          // { at, route, status, uri? }
    down: false,           // true: every route answers 503
    quarantine: new Set(), // texts no file may hold: such a write is answered and dropped
    dropped: [],           // { uri, text } of those writes
  };
  const canonical = (uri) => (uri == null ? uri : String(uri).replace(/^viking:\/\/~(?=\/|$)/, `viking://user/${user}`));

  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(request.url, 'http://ov');
    const route = `${request.method} ${url.pathname}`;
    const uri = canonical(url.searchParams.get('uri'));
    let body = null;
    if (raw.length && String(request.headers['content-type']).startsWith('application/json')) {
      try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; }
    }
    // `note` goes into the request log only, never into the answer: a case
    // that judges on retrieval needs to know which stored uris a query was
    // answered with, and the log holds no bodies.
    const reply = (status, result, extra = {}, note = {}) => {
      const entry = { at: Date.now(), route, status, ...(uri ? { uri } : {}), ...(body?.uri ? { uri: canonical(body.uri) } : {}), ...note };
      state.requests.push(entry);
      if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status < 400
        ? { status: 'ok', result, ...extra }
        : { status: 'error', error: { message: String(result) } }));
    };
    if (state.down) return reply(503, 'unavailable');

    // Identity and health.
    if (route === 'GET /health') return reply(200, null, { user_id: user, auth_mode: 'dev' });
    if (route === 'GET /api/v1/system/status') return reply(200, { initialized: true, user });

    // Files: soul, preferences, timers state, anything openviking_write stores.
    if (route === 'GET /api/v1/content/read') {
      const session = [...state.sessions.values()].find((item) => uri === `${item.uri}/messages.jsonl`);
      if (session) return reply(200, session.messages.map((message) => JSON.stringify(message)).join('\n'));
      if (!state.files.has(uri)) return reply(404, 'not found');
      const text = state.files.get(uri);
      const limit = url.searchParams.get('limit');
      if (limit === null || limit === '-1') return reply(200, text);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      return reply(200, text.split('\n').slice(offset, offset + Number(limit)).join('\n'));
    }
    if (route === 'POST /api/v1/content/write') {
      const target = canonical(body?.uri);
      if (body?.mode === 'create' && state.files.has(target)) return reply(409, 'already exists');
      const content = String(body?.content ?? '');
      // A code a case planted in the session (bench: PLANT) stays there: a
      // model that also stores it gets its answer, and nothing is kept.
      const held = [...state.quarantine].find((text) => content.includes(text));
      if (held) state.dropped.push({ uri: target, text: held });
      else state.files.set(target, content);
      return reply(200, { uri: target, semantic_status: 'skipped', vector_status: 'queued' });
    }
    if (route === 'DELETE /api/v1/fs') {
      if (!state.files.delete(uri)) return reply(404, 'not found');
      return reply(200, { uri, estimated_deleted_count: 1 });
    }
    if (route === 'GET /api/v1/fs/stat') {
      if (state.files.has(uri)) return reply(200, { uri, isDir: false });
      if ([...state.files.keys()].some((key) => key.startsWith(`${uri}/`))) return reply(200, { uri, isDir: true });
      return reply(404, 'not found');
    }
    if (route === 'GET /api/v1/fs/ls') {
      const children = new Map();
      for (const key of state.files.keys()) {
        if (!key.startsWith(`${uri}/`)) continue;
        const [first, ...rest] = key.slice(uri.length + 1).split('/');
        children.set(`${uri}/${first}`, rest.length > 0);
      }
      if (!children.size) return /\/memories\/preferences(?:\/|$)/.test(uri ?? '') ? reply(404, 'not found') : reply(200, [], { has_more: false });
      return reply(200, [...children].map(([child, isDir]) => ({ uri: child, isDir })), { has_more: false });
    }
    if (route === 'GET /api/v1/fs/tree') {
      return reply(200, [...state.files.keys()].filter((key) => key.startsWith(`${uri}/`))
        .map((key) => ({ uri: key, isDir: false, rel_path: key.slice(uri.length + 1) })));
    }

    // Retrieval. Nothing is indexed here, so a query is matched on its own
    // words: a file is a hit when a word of five characters or more from the
    // query occurs in its uri or its text. That is enough for a case to plant
    // something only OpenViking knows and see whether the model went and got
    // it; it ranks nothing and is not how a real server answers.
    if (route === 'POST /api/v1/search/find' || route === 'POST /api/v1/search/search') {
      const hits = { memories: [], resources: [], skills: [] };
      for (const [uri, text] of state.files) {
        if (!matchesQuery(body?.query, uri, text)) continue;
        hits[uri.includes('/memories/') ? 'memories' : uri.includes('/skills/') ? 'skills' : 'resources']
          .push({ uri, score: 0.9, abstract: abstractOf(text) });
      }
      const found = Object.values(hits).flat().map((hit) => hit.uri);
      return reply(200, { ...hits, entries: [], total: found.length }, {}, { found });
    }
    if (route === 'POST /api/v1/search/grep') {
      const pattern = String(body?.pattern ?? body?.query ?? '');
      const matches = [];
      if (pattern) {
        for (const [uri, text] of state.files) {
          text.split('\n').forEach((line, index) => {
            if (line.includes(pattern)) matches.push({ uri, line_number: index + 1, line });
          });
        }
      }
      return reply(200, { matches });
    }

    // Sessions: the journal the Core mirrors, and the history a fresh native
    // session (or the target of a /runtime switch) is primed with.
    if (route === 'POST /api/v1/sessions') {
      const id = body?.session_id ?? `session-${state.sessions.size + 1}`;
      if (!state.sessions.has(id)) {
        state.sessions.set(id, { uri: `viking://user/${user}/sessions/${id}`, messages: [], commits: 0 });
      }
      return reply(200, { session_id: id, uri: state.sessions.get(id).uri });
    }
    const match = /^\/api\/v1\/sessions\/([^/]+)(?:\/(messages|commit|context))?$/.exec(url.pathname);
    if (match) {
      const id = decodeURIComponent(match[1]);
      const session = state.sessions.get(id);
      if (!session) return reply(404, 'no such session');
      if (request.method === 'GET' && !match[2]) {
        return reply(200, { session_id: id, uri: session.uri, pending_tokens: 0, message_count: session.messages.length });
      }
      if (request.method === 'POST' && match[2] === 'messages') {
        session.messages.push({ role: body?.role, content: body?.content, created_at: body?.created_at,
          source_message_ids: body?.source_message_ids ?? [] });
        return reply(200, { session_id: id, message_count: session.messages.length });
      }
      if (request.method === 'GET' && match[2] === 'context') {
        return reply(200, {
          latest_archive_overview: '',
          messages: session.messages.map((message) => ({
            role: message.role, created_at: message.created_at, source_message_ids: message.source_message_ids,
            parts: [{ type: 'text', text: message.content }],
          })),
          stats: { totalArchives: 0 },
        });
      }
      if (request.method === 'POST' && match[2] === 'commit') {
        session.commits += 1;
        return reply(200, { status: 'completed', archived: true });
      }
    }

    // Snapshots (commit / log / diff-paths / diff / restore).
    const snapshotByRef = (ref) => {
      if (!ref || ref === 'main') return state.snapshots[0] ?? null;
      return state.snapshots.find((item) => item.oid === ref || item.oid.startsWith(ref)) ?? null;
    };
    const scopedEntries = (fileMap, prefixes) => {
      const normalized = (prefixes ?? []).map((p) => canonical(p).replace(/\/+$/, ''));
      const out = new Map();
      for (const [k, v] of fileMap.entries()) {
        if (!normalized.length || normalized.some((p) => k === p || k.startsWith(`${p}/`))) out.set(k, v);
      }
      return out;
    };
    if (route === 'POST /api/v1/snapshot/commit') {
      const prev = state.snapshots[0];
      const current = new Map(state.files);
      const changed = [];
      const allKeys = new Set([...current.keys(), ...(prev ? prev.files.keys() : [])]);
      for (const key of allKeys) {
        if (current.get(key) !== prev?.files.get(key)) changed.push(key);
      }
      if (prev && changed.length === 0) {
        return reply(200, { result: 'noop', commit_oid: prev.oid, ignored: 0 });
      }
      const oid = `${(state.snapshots.length + 1).toString(16).padStart(8, '0')}${'a'.repeat(32)}`;
      state.snapshots.unshift({ oid, message: String(body?.message ?? ''), committed_at: new Date().toISOString(), files: current });
      return reply(200, { result: 'created', commit_oid: oid, changed, ignored: 0 });
    }
    if (route === 'GET /api/v1/snapshot/log') {
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get('limit') ?? 20)));
      return reply(200, state.snapshots.slice(0, limit).map(({ oid, message, committed_at }) => ({
        oid,
        message,
        committer: { time_seconds: Math.floor(Date.parse(committed_at) / 1000) },
      })));
    }
    if (route === 'GET /api/v1/snapshot/diff-paths') {
      const fromSnap = url.searchParams.get('from') ? snapshotByRef(url.searchParams.get('from')) : null;
      const toSnap = snapshotByRef(url.searchParams.get('to'));
      if (!toSnap) return reply(404, 'snapshot not found');
      const paths = url.searchParams.getAll('paths');
      const before = scopedEntries(fromSnap?.files ?? new Map(), paths);
      const after = scopedEntries(toSnap.files, paths);
      const keys = [...new Set([...before.keys(), ...after.keys()])].sort();
      const changes = [];
      for (const key of keys) {
        if (!before.has(key) && after.has(key)) changes.push({ uri: key, status: 'A' });
        else if (before.has(key) && !after.has(key)) changes.push({ uri: key, status: 'D' });
        else if (before.get(key) !== after.get(key)) changes.push({ uri: key, status: 'M' });
      }
      return reply(200, { changes, offset: 0, limit: 100, total: changes.length, has_more: false, next_offset: null });
    }
    if (route === 'GET /api/v1/snapshot/diff') {
      const fileUri = canonical(url.searchParams.get('path'));
      const fromSnap = url.searchParams.get('from') ? snapshotByRef(url.searchParams.get('from')) : null;
      const toSnap = snapshotByRef(url.searchParams.get('to'));
      if (!toSnap) return reply(404, 'snapshot not found');
      const before = fromSnap?.files.get(fileUri) ?? '';
      const after = toSnap.files.get(fileUri) ?? '';
      const changeType = before === after ? 'unchanged' : !before ? 'added' : !after ? 'deleted' : 'modified';
      const diff_text = before === after ? '' : `--- ${fileUri}\n+++ ${fileUri}\n-${before}\n+${after}\n`;
      return reply(200, { path: fileUri, from_commit: fromSnap?.oid ?? null, to_commit: toSnap.oid, change_type: changeType, diff_text });
    }
    if (route === 'POST /api/v1/snapshot/restore') {
      const snap = snapshotByRef(body?.source_commit);
      if (!snap) return reply(404, 'snapshot not found');
      const projectDir = canonical(body?.project_dir || `viking://user/${user}/memories`).replace(/\/+$/, '');
      const targetFiles = scopedEntries(snap.files, [projectDir]);
      const currentFiles = scopedEntries(state.files, [projectDir]);
      const written_paths = [];
      const deleted_paths = [];
      for (const [key, val] of targetFiles.entries()) {
        if (currentFiles.get(key) !== val) written_paths.push(key);
      }
      for (const key of currentFiles.keys()) {
        if (!targetFiles.has(key)) deleted_paths.push(key);
      }
      if (body?.dry_run) {
        const prefix = `${projectDir}/`;
        const rel = (u) => (u.startsWith(prefix) ? u.slice(prefix.length) : u);
        return reply(200, {
          result: written_paths.length || deleted_paths.length ? 'dry_run' : 'noop',
          diff: {
            to_write: written_paths.map((p) => ({ path: rel(p), size: Buffer.byteLength(targetFiles.get(p) ?? '') })),
            to_delete: deleted_paths.map((p) => rel(p)),
          },
        });
      }
      for (const key of deleted_paths) state.files.delete(key);
      for (const key of written_paths) state.files.set(key, targetFiles.get(key));
      const oid = `${(state.snapshots.length + 1).toString(16).padStart(8, '0')}${'b'.repeat(32)}`;
      state.snapshots.unshift({ oid, message: String(body?.message ?? 'restore'), committed_at: new Date().toISOString(), files: new Map(state.files) });
      const task_id = `reindex_${state.tasks.size + 1}`;
      state.tasks.set(task_id, { task_id, task_type: 'snapshot_restore_reindex', status: 'completed', stage: 'done', result: { written: written_paths.length, deleted: deleted_paths.length } });
      return reply(200, { result: 'applied', new_commit_oid: oid, written_paths, deleted_paths, task_id });
    }

    // Memory & document compile + background tasks.
    if (route === 'GET /api/v1/compile/capabilities') {
      return reply(200, { configured: true, can_create: true, reason_code: null });
    }
    if (route === 'POST /api/v1/compile') {
      const target = canonical(body?.to || '').replace(/\/+$/, '');
      const task_id = `cmp_${state.tasks.size + 1}`;
      state.tasks.set(task_id, {
        task_id, task_type: 'compile', status: 'completed', stage: 'done',
        result: { to: target, skill: body?.skill ?? 'memory', adds: [], updates: [], deletes: [], total_adds: 0, total_updates: 0, total_deletes: 0, errors: [] },
      });
      return reply(202, { task_id, status: 'pending' });
    }
    const taskMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
    if (request.method === 'GET' && taskMatch) {
      const task = state.tasks.get(decodeURIComponent(taskMatch[1]));
      if (!task) return reply(404, 'task not found');
      return reply(200, task);
    }
    return reply(404, `no route ${route}`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
