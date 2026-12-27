// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import http from 'node:http';
import crypto from 'node:crypto';
import path from 'node:path';

// A scripted OpenViking HTTP server with the content, upload, resource,
// search, filesystem, session, task and fs routes the daemon uses: the mail
// archive pipeline and the Core `openviking_*` tools. `files` is what was
// written or parsed (uri -> text); `requests` every call; a parse task lands
// on its second poll, fails for a file named in `failParse`, and stays parsing
// for one in `slowParse` until it is taken out. An import without no_split is
// split at once, like a Markdown file without headings: <stem>_N.md pieces of
// at most 6000 characters, cut between paragraphs. `down` answers 503.
// `batchOnlyConditions` makes content/write refuse write conditions, like OV
// before it took them. `errors` maps one route ("POST /api/v1/search/find") to an HTTP status to
// answer once... or until deleted; `searchResult` is what find/search return;
// `listings` maps a directory uri to { entries, has_more } for fs/ls;
// `sessions` holds what the session routes did. GET /content/read pages by
// line for a numeric limit and returns the whole text for limit=-1.
function split(text, max = 6000) {
  const pieces = [''];
  for (const paragraph of text.split('\n\n')) {
    const last = pieces.length - 1;
    if (pieces[last] && pieces[last].length + paragraph.length + 2 > max) pieces.push(paragraph);
    else pieces[last] = pieces[last] ? `${pieces[last]}\n\n${paragraph}` : paragraph;
  }
  return pieces;
}

export async function fakeOV(t, { failParse = [], slowParse = [], apiKeys = {} } = {}) {
  const state = {
    files: new Map(), directories: new Set(), uploads: new Map(), tasks: new Map(), requests: [], down: false, slowParse: new Set(slowParse),
    errors: new Map(), searchResult: { memories: [], resources: [], skills: [], total: 0 },
    abstracts: new Map(), overviews: new Map(), batchOnlyConditions: false,
    listings: new Map(), sessions: new Map(), skills: [],
  };
  let next = 0;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const url = new URL(request.url, 'http://ov');
    const route = `${request.method} ${url.pathname}`;
    const reply = (status, result, extra = {}) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(status < 400 ? { status: 'ok', result, ...extra } : { status: 'error', error: { message: result } }));
    };
    const body = raw.length && String(request.headers['content-type']).startsWith('application/json') ? JSON.parse(raw.toString('utf8')) : null;
    state.requests.push({ route, query: Object.fromEntries(url.searchParams), body, headers: request.headers });
    if (state.down) return reply(503, 'unavailable');
    const failing = state.errors.get(route);
    if (failing !== undefined) {
      state.errors.delete(route);
      return reply(failing, `injected ${failing}`);
    }
    // Model OV's authenticated home alias: an API key overrides the user
    // header, and stored files and returned URIs are always canonical.
    const user = apiKeys[request.headers['x-api-key']] ?? request.headers['x-openviking-user'] ?? 'owner';
    const canonical = (uri) => uri?.replace(/^viking:\/\/~(?=\/|$)/, `viking://user/${user}`);
    const uri = canonical(url.searchParams.get('uri'));
    if (route === 'GET /api/v1/system/status') return reply(200, { initialized: true, user });
    const refuse = (message) => {
      response.writeHead(409, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'error', error: { code: 'CONFLICT', message } }));
    };
    // What the write conditions of one operation make of the stored file.
    const conflict = (operation) => {
      const stored = state.files.get(canonical(operation.uri));
      if (operation.if_absent && stored !== undefined) return 'Target already exists';
      if (operation.expected_sha256 && (stored === undefined
        || crypto.createHash('sha256').update(stored).digest('hex') !== operation.expected_sha256)) return 'Content revision changed';
      return null;
    };
    if (route === 'POST /api/v1/content/write') {
      const target = canonical(body.uri);
      if (state.batchOnlyConditions && ('if_absent' in body || 'expected_sha256' in body)) {
        return reply(400, 'body.if_absent: Extra inputs are not permitted');
      }
      // Refused with the body, before storage: how a caller tells a server
      // that knows the conditions.
      if (body.if_absent && body.expected_sha256) return reply(400, 'if_absent cannot be combined with expected_sha256');
      const conflicting = conflict(body);
      if (conflicting) return refuse(conflicting);
      // Like OV 0.5: replace writes whether or not the file exists, create
      // refuses one that does.
      if (body.mode === 'create' && state.files.has(target)) return reply(409, 'already exists');
      state.files.set(target, body.content);
      return reply(200, { uri: target, semantic_status: 'skipped', vector_status: 'queued' });
    }
    if (route === 'POST /api/v1/fs/mkdir') {
      if (state.directories.has(canonical(body.uri))) return reply(409, 'already exists');
      state.directories.add(canonical(body.uri));
      return reply(200, { uri: canonical(body.uri) });
    }
    if (route === 'POST /api/v1/content/batch-write') {
      if (body.operations.some((operation) => operation.if_absent && operation.expected_sha256)) {
        return reply(400, 'if_absent cannot be combined with expected_sha256');
      }
      const root = canonical(body.root_uri);
      if (!state.directories.has(root) && ![...state.files.keys()].some((key) => key.startsWith(`${root}/`))) {
        response.writeHead(404, { 'content-type': 'application/json' });
        return response.end(JSON.stringify({ status: 'error', error: { code: 'NOT_FOUND', message: 'File not found' } }));
      }
      const conflicting = body.operations.map(conflict).find(Boolean);
      if (conflicting) return refuse(conflicting);
      for (const operation of body.operations) state.files.set(canonical(operation.uri), operation.content);
      return reply(200, { root_uri: canonical(body.root_uri), semantic_status: 'deferred', vector_status: 'deferred' });
    }
    if (route === 'POST /api/v1/search/find' || route === 'POST /api/v1/search/search') {
      return reply(200, state.searchResult);
    }
    if (route === 'POST /api/v1/search/grep') {
      if (state.grepResult) return reply(200, state.grepResult);
      const root = canonical(body?.uri ?? 'viking://~/').replace(/\/$/, '');
      const excluded = body?.exclude_uri ? canonical(body.exclude_uri).replace(/\/$/, '') : null;
      const flags = body?.case_insensitive ? 'i' : '';
      let re;
      try { re = new RegExp(String(body?.pattern ?? ''), flags); } catch (error) {
        return reply(400, `Invalid grep pattern: ${error.message}`);
      }
      const limit = Number(body?.node_limit ?? 256);
      const matches = [];
      let filesScanned = 0;
      let limitReached = false;
      for (const [fileUri, text] of state.files) {
        if (fileUri !== root && !fileUri.startsWith(`${root}/`)) continue;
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
      return reply(200, { matches, count: matches.length, match_count: matches.length, files_scanned: filesScanned, limit_reached: limitReached });
    }
    if (route === 'POST /api/v1/search/glob') {
      if (state.globResult) return reply(200, state.globResult);
      const root = canonical(body?.uri ?? 'viking://~/').replace(/\/$/, '');
      const limit = Number(body?.node_limit ?? 256);
      const pattern = String(body?.pattern ?? '');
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
      const re = globToRegex(pattern);
      const matches = [];
      for (const fileUri of state.files.keys()) {
        if (!fileUri.startsWith(`${root}/`)) continue;
        const rel = fileUri.slice(root.length + 1);
        if (re.test(rel)) {
          matches.push(fileUri);
          if (limit > 0 && matches.length >= limit) break;
        }
      }
      return reply(200, { matches, count: matches.length });
    }
    if (route === 'GET /api/v1/fs/ls') {
      const listing = state.listings.get(uri);
      // The preference tree lists what is stored, directories first-level.
      if (!listing && /\/memories\/preferences(?:\/|$)/.test(uri ?? '')) {
        const children = new Map();
        for (const key of state.files.keys()) {
          if (!key.startsWith(`${uri}/`)) continue;
          const [first, ...rest] = key.slice(uri.length + 1).split('/');
          children.set(`${uri}/${first}`, rest.length > 0);
        }
        if (!children.size) return reply(404, 'not found');
        const offset = Number(url.searchParams.get('offset') ?? 0);
        const limit = Number(url.searchParams.get('node_limit') ?? 1000);
        const all = [...children].map(([child, isDir]) => ({ uri: child, isDir }));
        return reply(200, all.slice(offset, offset + limit), { has_more: offset + limit < all.length });
      }
      if (!listing) return reply(200, [], { has_more: false });
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = Number(url.searchParams.get('node_limit') ?? 1000);
      return reply(200, listing.entries.slice(offset, offset + limit), { has_more: Boolean(listing.has_more) });
    }
    if (route === 'POST /api/v1/resources/temp_upload') {
      const form = await new Response(raw, { headers: { 'content-type': request.headers['content-type'] } }).formData();
      const file = form.get('file');
      const id = `upload_${next += 1}${path.extname(file.name)}`;
      state.uploads.set(id, { name: file.name, type: file.type, data: Buffer.from(await file.arrayBuffer()) });
      return reply(200, { temp_file_id: id });
    }
    if (route === 'POST /api/v1/resources') {
      const upload = state.uploads.get(body.temp_file_id);
      const source = body.path || upload?.name || body.url || 'resource';
      const leaf = String(source).split('/').filter(Boolean).pop() || 'resource';
      const target = canonical(body.to || body.parent);
      const root = canonical(body.to) || `${target ?? `viking://user/${user}/resources/inbox`}/${leaf}`;
      const destination = target ?? root;
      const id = `task-${next += 1}`;
      state.tasks.set(id, { polls: 0, to: destination, upload: upload ?? { name: source }, root });
      if (body.temp_file_id && !upload) return reply(400, 'unknown upload');
      if (body.temp_file_id && body.args?.parse_mode !== 'no_split') {
        const stem = path.basename(upload.name, path.extname(upload.name));
        const pieces = split(upload.data.toString('utf8'));
        pieces.forEach((piece, index) => state.files.set(`${destination}/${pieces.length > 1 ? `${stem}_${index + 1}` : stem}.md`, piece));
        state.tasks.get(id).landed = true;
      }
      return reply(200, { status: 'success', task_id: id, root_uri: root });
    }
    if (route === 'POST /api/v1/skills') {
      const upload = state.uploads.get(body.temp_file_id);
      if (body.temp_file_id && !upload) return reply(400, 'unknown upload');
      const names = body.skills?.length ? body.skills
        : [upload?.name?.replace(/\.(?:zip|skill)$/i, '') || 'installed-skill'];
      const installed = names.map((name) => ({
        root_uri: `viking://user/${user}/skills/${name}`,
        task_id: `task-${next += 1}`,
      }));
      state.skills.push(...installed.map((item) => ({
        ...body, ...item, name: item.root_uri.split('/').pop(), description: `Installed ${item.root_uri.split('/').pop()}`,
      })));
      return reply(200, installed.length === 1 ? installed[0] : { installed, total: installed.length });
    }
    if (route === 'POST /api/v1/skills/find') {
      const limit = Math.max(1, Number(body.limit) || 8);
      return reply(200, { skills: state.skills.slice(0, limit), total: state.skills.length });
    }
    const skillDetail = url.pathname.match(/^\/api\/v1\/skills\/([^/]+)$/);
    if (request.method === 'DELETE' && skillDetail) {
      const name = decodeURIComponent(skillDetail[1]);
      const root = `viking://user/${user}/skills/${name}`;
      const before = state.skills.length;
      state.skills = state.skills.filter((item) => item.name !== name);
      for (const key of [...state.files.keys()]) {
        if (key === root || key.startsWith(`${root}/`)) state.files.delete(key);
      }
      if (state.skills.length === before && !state.files.has(`${root}/SKILL.md`)) {
        return reply(404, 'not found');
      }
      return reply(200, { uri: root, deleted: true });
    }
    if (request.method === 'GET' && skillDetail) {
      const name = decodeURIComponent(skillDetail[1]);
      const root = `viking://user/${user}/skills/${name}`;
      const files = [...state.files.entries()]
        .filter(([key]) => key.startsWith(`${root}/`))
        .map(([key, value]) => {
          const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
          return {
            name: path.basename(key), uri: key, path: key.slice(root.length + 1), is_dir: false,
            kind: 'file', size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'),
          };
        });
      return reply(200, {
        name, root_uri: root, files,
        revision: crypto.createHash('sha256').update(JSON.stringify(files.map(({ path: file, sha256 }) => [file, sha256]))).digest('hex'),
      });
    }
    if (request.method === 'GET' && url.pathname.startsWith('/api/v1/tasks/')) {
      const task = state.tasks.get(decodeURIComponent(url.pathname.slice('/api/v1/tasks/'.length)));
      if (!task) return reply(404, 'no such task');
      task.polls += 1;
      if (task.landed) return reply(200, { status: 'completed', stage: 'completed' });
      if (failParse.includes(task.upload.name)) return reply(200, { status: 'failed', stage: 'failed' });
      if (task.polls < 2 || state.slowParse.has(task.upload.name)) return reply(200, { status: 'running', stage: 'parsing' });
      const stem = path.basename(task.upload.name, path.extname(task.upload.name));
      state.files.set(`${task.to}/${stem}.md`, `parsed ${task.upload.name}: ${task.upload.data.toString('latin1')}`);
      return reply(200, { status: 'running', stage: 'processing_queue' });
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
    if (route === 'GET /api/v1/fs/tree') {
      const wantAbstract = url.searchParams.get('include_abstract') === 'true' || url.searchParams.get('output') === 'agent';
      const levelLimit = Math.max(1, Number(url.searchParams.get('level_limit') ?? 3));
      const base = uri === 'viking://' ? 'viking://' : uri.replace(/\/$/, '');
      const prefix = base === 'viking://' ? 'viking://' : `${base}/`;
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
        const dirUri = base === 'viking://' ? `viking://${rel}` : `${base}/${rel}`;
        return {
          uri: dirUri,
          isDir: true,
          rel_path: rel,
          ...(wantAbstract && state.abstracts.has(dirUri) ? { abstract: state.abstracts.get(dirUri) } : {}),
        };
      });
      files.sort((a, b) => a.rel_path.localeCompare(b.rel_path));
      return reply(200, [...dirEntries, ...files], { has_more: false });
    }
    if (route === 'GET /api/v1/content/abstract') {
      if (!state.abstracts.has(uri)) return reply(404, 'not found');
      return reply(200, state.abstracts.get(uri));
    }
    if (route === 'GET /api/v1/content/overview') {
      if (!state.overviews.has(uri)) return reply(404, 'not found');
      return reply(200, state.overviews.get(uri));
    }
    if (route === 'GET /api/v1/content/read') {
      if (!state.files.has(uri)) return reply(404, 'not found');
      const text = state.files.get(uri);
      const offset = Number(url.searchParams.get('offset') ?? 0);
      const limit = url.searchParams.get('limit');
      if (limit === '-1' || limit === null) return reply(200, text);
      const size = Number(limit);
      return reply(200, text.split('\n').slice(offset, offset + size).join('\n'));
    }
    if (route === 'GET /api/v1/content/download') {
      if (!state.files.has(uri)) return reply(404, 'not found');
      const data = state.files.get(uri);
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': bytes.length });
      return response.end(bytes);
    }
    if (route === 'POST /api/v1/sessions') {
      const id = body?.session_id ?? `session-${next += 1}`;
      state.sessions.set(id, { policy: body?.auto_commit_policy ?? null, messages: [], commits: 0 });
      return reply(200, { session_id: id, uri: `viking://user/testuser/sessions/${id}` });
    }
    const session = url.pathname.match(/^\/api\/v1\/sessions\/([^/]+)\/(messages|commit)$/);
    if (session && request.method === 'POST') {
      const record = state.sessions.get(decodeURIComponent(session[1]));
      if (!record) return reply(404, 'no such session');
      if (session[2] === 'messages') {
        record.messages.push({ role: body.role, content: body.content });
        return reply(200, { session_id: session[1], message_count: record.messages.length });
      }
      record.commits += 1;
      return reply(200, { status: 'completed', task_id: `commit-${next += 1}` });
    }
    return reply(404, `no route ${route}`);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { state, url: `http://127.0.0.1:${server.address().port}` };
}
