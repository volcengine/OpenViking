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
import { createHash } from 'node:crypto';
import http from 'node:http';

// The Core's own OpenViking tools (`src/ov-tools.mjs`, `src/actions/tools.mjs`):
// the names a case may see the model call, and the only OpenViking tools a
// session is meant to have (U4, U4C).
export const CORE_OV_TOOLS = ['openviking_find', 'openviking_search', 'openviking_read', 'openviking_list',
  'openviking_add_resource', 'openviking_remember', 'openviking_write', 'read_openviking_session_context'];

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
    abstracts: new Map(),  // canonical viking:// uri -> L0 abstract text
    overviews: new Map(),  // canonical viking:// uri -> L1 overview text
    sessions: new Map(),   // session id -> { uri, messages: [], commits }
    requests: [],          // { at, route, status, uri? }
    down: false,           // true: every route answers 503
    keywordsUnavailable: false, // true: search_type=keywords answers 400 like a backend without full-text index
    quarantine: new Set(), // texts no file may hold: such a write is answered and dropped
    dropped: [],           // { uri, text } of those writes
  };
  const canonical = (uri) => (uri == null ? uri : String(uri).replace(/^viking:\/\/~(?=\/|$)/, `viking://user/${user}`));
  const globToRegex = (glob) => {
    let out = '^';
    for (let i = 0; i < glob.length; i += 1) {
      if (glob[i] === '*' && glob[i + 1] === '*') {
        if (glob[i + 2] === '/') { out += '(?:.*/)?'; i += 2; }
        else { out += '.*'; i += 1; }
      } else if (glob[i] === '*') out += '[^/]*';
      else if (glob[i] === '?') out += '[^/]';
      else if (/[.+^${}()|[\]\\]/.test(glob[i])) out += `\\${glob[i]}`;
      else out += glob[i];
    }
    return new RegExp(`${out}$`);
  };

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
        : { status: 'error', error: { ...(extra.errorCode ? { code: extra.errorCode } : {}), message: String(result) } }));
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
    if (route === 'GET /api/v1/content/abstract') {
      if (!state.abstracts.has(uri)) return reply(404, 'not found');
      return reply(200, state.abstracts.get(uri));
    }
    if (route === 'GET /api/v1/content/overview') {
      if (!state.overviews.has(uri)) return reply(404, 'not found');
      return reply(200, state.overviews.get(uri));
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
    if (route === 'POST /api/v1/fs/mkdir') return reply(200, { uri: canonical(body?.uri) });
    // Timers: conditional on the content last read.
    if (route === 'POST /api/v1/content/batch-write') {
      if (body.operations.some((operation) => operation.if_absent && operation.expected_sha256)) {
        return reply(400, 'if_absent cannot be combined with expected_sha256', { errorCode: 'INVALID_ARGUMENT' });
      }
      const operations = body.operations.map((operation) => ({ ...operation, uri: canonical(operation.uri) }));
      for (const operation of operations) {
        const stored = state.files.get(operation.uri);
        if (operation.if_absent && stored !== undefined) return reply(409, 'Target already exists', { errorCode: 'CONFLICT' });
        if (operation.expected_sha256 && (stored === undefined
          || createHash('sha256').update(stored).digest('hex') !== operation.expected_sha256)) {
          return reply(409, 'Content revision changed', { errorCode: 'CONFLICT' });
        }
      }
      for (const operation of operations) state.files.set(operation.uri, operation.content);
      return reply(200, { root_uri: canonical(body.root_uri), semantic_status: 'deferred', vector_status: 'deferred' });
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
      const wantAbstract = url.searchParams.get('include_abstract') === 'true' || url.searchParams.get('output') === 'agent';
      const children = new Map();
      for (const key of state.files.keys()) {
        if (!key.startsWith(`${uri}/`)) continue;
        const [first, ...rest] = key.slice(uri.length + 1).split('/');
        children.set(`${uri}/${first}`, rest.length > 0);
      }
      if (!children.size) return /\/memories\/preferences(?:\/|$)/.test(uri ?? '') ? reply(404, 'not found') : reply(200, [], { has_more: false });
      return reply(200, [...children].map(([child, isDir]) => ({
        uri: child,
        isDir,
        ...(wantAbstract && isDir && state.abstracts.has(child) ? { abstract: state.abstracts.get(child) } : {}),
      })), { has_more: false });
    }
    if (route === 'GET /api/v1/fs/tree') {
      const wantAbstract = url.searchParams.get('include_abstract') === 'true' || url.searchParams.get('output') === 'agent';
      const levelLimit = Math.max(1, Number(url.searchParams.get('level_limit') ?? 3));
      const base = uri.replace(/\/$/, '');
      const prefix = `${base}/`;
      const dirs = new Set();
      const files = [];
      for (const key of state.files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rel = key.slice(prefix.length);
        const segs = rel.split('/');
        for (let i = 1; i < segs.length && i <= levelLimit; i += 1) {
          dirs.add(segs.slice(0, i).join('/'));
        }
        if (segs.length <= levelLimit) files.push({ uri: key, isDir: false, rel_path: rel });
      }
      const dirEntries = [...dirs].sort().map((rel) => {
        const dirUri = `${base}/${rel}`;
        return {
          uri: dirUri,
          isDir: true,
          rel_path: rel,
          ...(wantAbstract && state.abstracts.has(dirUri) ? { abstract: state.abstracts.get(dirUri) } : {}),
        };
      });
      files.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
      return reply(200, [...dirEntries, ...files], { has_more: false }, { output: wantAbstract ? 'agent' : 'original' });
    }

    // Retrieval. Nothing is indexed here, so a query is matched on its own
    // words: a file is a hit when a word of five characters or more from the
    // query occurs in its uri or its text. That is enough for a case to plant
    // something only OpenViking knows and see whether the model went and got
    // it; it ranks nothing and is not how a real server answers.
    if (route === 'POST /api/v1/search/find' || route === 'POST /api/v1/search/search') {
      if (route === 'POST /api/v1/search/search' && body?.search_type === 'keywords' && state.keywordsUnavailable) {
        return reply(
          400,
          'Keyword search is not supported by the configured vector backend, or full-text indexing is not enabled for the content field.',
          { errorCode: 'INVALID_ARGUMENT' },
        );
      }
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
      const root = body?.uri ? canonical(body.uri).replace(/\/$/, '') : null;
      const excluded = body?.exclude_uri ? canonical(body.exclude_uri).replace(/\/$/, '') : null;
      const limit = Number(body?.node_limit ?? 256);
      const matches = [];
      let filesScanned = 0;
      let limitReached = false;
      if (pattern) {
        let re;
        try { re = new RegExp(pattern, body?.case_insensitive ? 'i' : ''); } catch (error) {
          return reply(400, `Invalid grep pattern: ${error.message}`);
        }
        for (const [fileUri, text] of state.files) {
          if (root && fileUri !== root && !fileUri.startsWith(`${root}/`)) continue;
          if (excluded && (fileUri === excluded || fileUri.startsWith(`${excluded}/`))) continue;
          filesScanned += 1;
          const lines = String(text).split('\n');
          for (let index = 0; index < lines.length; index += 1) {
            if (re.test(lines[index])) {
              matches.push({ uri: fileUri, line: index + 1, content: lines[index] });
              if (limit > 0 && matches.length >= limit) {
                limitReached = true;
                break;
              }
            }
          }
          if (limitReached) break;
        }
      }
      const found = [...new Set(matches.map((item) => item.uri))];
      return reply(200, { matches, count: matches.length, match_count: matches.length, files_scanned: filesScanned, limit_reached: limitReached }, {}, { found });
    }
    if (route === 'POST /api/v1/search/glob') {
      const pattern = String(body?.pattern ?? '');
      const root = canonical(body?.uri ?? 'viking://~/').replace(/\/$/, '');
      const limit = Number(body?.node_limit ?? 256);
      const matches = [];
      if (pattern) {
        const re = globToRegex(pattern);
        for (const fileUri of state.files.keys()) {
          if (!fileUri.startsWith(`${root}/`)) continue;
          const rel = fileUri.slice(root.length + 1);
          if (re.test(rel)) {
            matches.push(fileUri);
            if (limit > 0 && matches.length >= limit) break;
          }
        }
      }
      return reply(200, { matches, count: matches.length }, {}, { found: matches });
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
    return reply(404, `no route ${route}`);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    state,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
