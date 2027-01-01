// Copyright © 2026 Volcano Engine (火山引擎) and the OpenViking contributors.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { zipSync, strToU8 } from 'fflate';
import { OVRecall } from '../src/ov-recall.mjs';
import { OV_DEFAULT_PARENT, OVToolClient, projectGlobPatternsForSubtree, reservedTarget } from '../src/ov-tools.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

// The instance's ovConfig files, one per client.
const CONFIGS = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-tools-'));
after(() => fs.rmSync(CONFIGS, { recursive: true, force: true }));
let configs = 0;
function configFile(fields) {
  const file = path.join(CONFIGS, `ov-${++configs}.json`);
  fs.writeFileSync(file, typeof fields === 'string' ? fields : JSON.stringify(fields));
  return file;
}

// The client against the scripted server, as the instance's own OV user, with
// a small timeout budget and an injectable fetch.
function client(ov, options = {}, config = {}) {
  return new OVToolClient({
    configPath: configFile({ url: ov.url, api_key: 'test-key', ...config }),
    timeoutMs: 2_000, readTimeoutMs: 1_000, ...options,
  });
}

function requests(ov, route) {
  return ov.state.requests.filter((request) => typeof route === 'string' ? request.route === route : route.test(request.route));
}

// A fetch that never answers, like a server that went silent: it settles only
// through the abort signal the client passes, the way a real fetch would.
function hangingFetch() {
  return (input, init) => new Promise((resolve, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal.reason));
  });
}

describe('OpenViking tool client', () => {
  it('rejects unsafe cross-platform manifest paths before creating cache directories', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-manifest-path-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = 'viking://user/owner/skills/report';
    for (const relative of ['..\\escape.py', 'C:/escape.py', 'scripts/file:stream', 'scripts/../escape.py']) {
      const tools = new OVToolClient({
        configPath: configFile({ url: 'http://ov.test' }),
        fetch: async () => Response.json({ status: 'ok', result: {
          root_uri: root,
          files: [{ path: relative, uri: `${root}/${relative}`, sha256: 'b6ce788d9786917c9d19adaa0d904213365607c7f683d7277f508dcf142b4cc2' }],
        } }),
      });
      await assert.rejects(() => tools.download({ skill: 'report', workspace }),
        (error) => error.code === 'openviking_failed');
      assert.equal(fs.existsSync(path.join(workspace, '.openviking-skills')), false);
    }
  });

  it('refuses an incomplete integrity manifest without pruning cached files', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-manifest-invalid-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = 'viking://user/owner/skills/report';
    const directory = path.join(workspace, '.openviking-skills', 'report');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'old.py'), 'keep');
    fs.writeFileSync(path.join(directory, 'SKILL.md'), 'Report');
    const tools = new OVToolClient({
      configPath: configFile({ url: 'http://ov.test' }),
      fetch: async () => Response.json({ status: 'ok', result: {
        root_uri: root,
        files: [
          { path: 'SKILL.md', uri: `${root}/SKILL.md`, sha256: 'b6ce788d9786917c9d19adaa0d904213365607c7f683d7277f508dcf142b4cc2' },
          { path: 'old.py', uri: `${root}/old.py` },
        ],
      } }),
    });
    await assert.rejects(() => tools.download({ skill: 'report', workspace }),
      (error) => error.code === 'openviking_failed');
    assert.equal(fs.readFileSync(path.join(directory, 'old.py'), 'utf8'), 'keep');
  });

  it('speaks as the instance from its ovConfig with no peer, and refuses a missing or broken config', async (t) => {
    const ov = await fakeOV(t);
    // A config from before peers were dropped still names one: never sent.
    const instance = client(ov, {}, { api_key: 'file-key', account: 'acct', user: 'someone', agent: 'bot', actor_peer_id: 'instance-a' });
    await instance.find({ query: 'hello' });
    await instance.list({ uri: 'viking://' });
    for (const request of ov.state.requests) {
      assert.equal(request.headers['x-api-key'], 'file-key');
      assert.equal(request.headers['x-openviking-account'], 'acct');
      assert.equal(request.headers['x-openviking-user'], 'someone');
      assert.equal(request.headers['x-openviking-agent'], 'bot');
      assert.equal(request.headers['x-openviking-actor-peer'], undefined);
    }

    const unconfigured = new OVToolClient({ configPath: '' });
    await assert.rejects(() => unconfigured.find({ query: 'x' }),
      (error) => error.code === 'openviking_unavailable' && /not configured/.test(error.message));
    const later = path.join(CONFIGS, 'later.json');
    const missing = new OVToolClient({ configPath: later });
    await assert.rejects(() => missing.find({ query: 'x' }),
      (error) => error.code === 'openviking_unavailable' && /missing or invalid/.test(error.message));
    // Fixed later, the same client connects: a failure is never kept.
    fs.writeFileSync(later, JSON.stringify({ url: ov.url, api_key: 'test-key' }));
    assert.equal((await missing.find({ query: 'x' })).text, 'No matching context found.');
    await assert.rejects(() => new OVToolClient({ configPath: configFile('{ nope') }).find({ query: 'x' }),
      (error) => error.code === 'openviking_unavailable');
    await assert.rejects(() => new OVToolClient({ configPath: configFile({ url: 'ftp://nope' }) }).find({ query: 'x' }),
      (error) => error.code === 'openviking_unavailable');
  });

  it('finds and searches with one ranked, deduplicated answer', async (t) => {
    const ov = await fakeOV(t);
    ov.state.searchResult = {
      memories: [{ uri: 'viking://user/u/memories/a.md', score: 0.8123, abstract: 'the first fact' },
        { uri: 'viking://user/u/memories/preferences/李四/保密.md', score: 0.7, abstract: '不要透露项目进度' }],
      resources: [{ uri: 'viking://resources/doc.md', score: 0.6, abstract: 'a doc' }],
      skills: [
        { uri: 'viking://user/u/skills/pkg/.abstract.md', score: 0.4, abstract: 'pkg summary' },
        { uri: 'viking://user/u/skills/pkg/SKILL.md', score: 0.75, abstract: 'the skill itself' },
      ],
      total: 5,
    };
    const found = await client(ov).find({ query: 'what do I know', limit: 20, target_uri: 'viking://resources', context_type: 'resource', min_score: 0.3 });
    const request = requests(ov, 'POST /api/v1/search/find').at(-1);
    assert.deepEqual(request.body, {
      query: 'what do I know', limit: 20, target_uri: 'viking://resources', context_type: 'resource', score_threshold: 0.3,
    });
    assert.match(found.text, /\[memory, ranking score=0\.8123\] viking:\/\/user\/u\/memories\/a\.md/);
    // A person's preference says whose it is.
    assert.match(found.text, /\[memory, preferences of 李四, ranking score=0\.7\] viking:\/\/user\/u\/memories\/preferences\/李四\/保密\.md/);
    assert.equal(found.data.hits.find((hit) => hit.person).person, '李四');
    // Both skill files collapse onto the package's SKILL.md, keeping the better hit.
    assert.equal(found.data.hits.filter((hit) => hit.uri.endsWith('SKILL.md')).length, 1);
    assert.equal(found.data.hits.find((hit) => hit.type === 'skill').score, 0.75);
    assert.match(found.text, /Use openviking_read to expand a URI/);

    // BM25 scores can exceed one. Preserve the backend's scale in both outputs.
    ov.state.searchResult = {
      memories: [{ uri: 'viking://user/u/memories/a.md', score: 56.4831, abstract: 'literal match' }],
      total: 1,
    };
    const searched = await client(ov).search({ query: 'exact words', search_type: 'keywords' });
    assert.match(searched.text, /\[memory, ranking score=56\.4831\]/);
    assert.equal(searched.data.hits[0].score, 56.4831);
    // Naming neither a kind nor a place: memories and resources, never Skills.
    assert.deepEqual(requests(ov, 'POST /api/v1/search/search').at(-1).body, {
      query: 'exact words', limit: 10, context_type: ['memory', 'resource'], search_type: 'keywords',
    });

    ov.state.searchResult = { memories: [], resources: [], skills: [], total: 0 };
    assert.equal((await client(ov).find({ query: 'nothing' })).text, 'No matching context found.');
    assert.deepEqual(requests(ov, 'POST /api/v1/search/find').at(-1).body, { query: 'nothing', limit: 10, context_type: ['memory', 'resource'] });
    // A place without a kind searches every kind there.
    await client(ov).find({ query: 'there', target_uri: 'viking://resources/docs' });
    assert.deepEqual(requests(ov, 'POST /api/v1/search/find').at(-1).body, { query: 'there', limit: 10, target_uri: 'viking://resources/docs' });
  });

  it('searches Skills apart, one hit per package, and matches their files by keywords', async (t) => {
    const ov = await fakeOV(t);
    ov.state.skills.push(
      { name: 'quarterly-report', description: 'Write the quarterly report: sections, numbers, sign-off.', root_uri: 'viking://user/owner/skills/quarterly-report', score: 0.71 },
      { name: 'release-check', description: '', root_uri: 'viking://user/owner/skills/release-check', score: 0.52 },
    );
    const finds = requests(ov, 'POST /api/v1/search/find').length;
    const found = await client(ov).find({ query: '季度报告', context_type: 'skill', limit: 5, min_score: 0.4 });
    assert.deepEqual(requests(ov, 'POST /api/v1/skills/find').at(-1).body, {
      query: '季度报告', limit: 5, target_uri: 'viking://~/skills', score_threshold: 0.4,
    });
    assert.equal(requests(ov, 'POST /api/v1/search/find').length, finds, 'a Skill search is not a general find');
    assert.match(found.text, /^Found 2 Skill\(s\):\n\n- \[skill quarterly-report, ranking score=0\.71\] viking:\/\/user\/owner\/skills\/quarterly-report\/SKILL\.md\n    Write the quarterly report/);
    assert.match(found.text, /- \[skill release-check, ranking score=0\.52\] viking:\/\/user\/owner\/skills\/release-check\/SKILL\.md\n    \(no description\)/);
    assert.match(found.text, /Read a Skill's SKILL\.md with openviking_read before you follow it\./);
    assert.deepEqual(found.data.hits.map(({ name, uri }) => [name, uri]), [
      ['quarterly-report', 'viking://user/owner/skills/quarterly-report/SKILL.md'],
      ['release-check', 'viking://user/owner/skills/release-check/SKILL.md'],
    ]);
    // Semantic search is the same package search; a place stays as given.
    await client(ov).search({ query: 'release', context_type: 'skill', target_uri: 'viking://agent/skills' });
    assert.deepEqual(requests(ov, 'POST /api/v1/skills/find').at(-1).body, { query: 'release', limit: 10, target_uri: 'viking://agent/skills' });
    // Keywords match the files of a package, each shown as its SKILL.md.
    ov.state.searchResult = { skills: [{ uri: 'viking://user/owner/skills/release-check/references/steps.md', score: 3.2, abstract: 'steps' }], total: 1 };
    const keywords = await client(ov).search({ query: 'changelog', context_type: 'skill', search_type: 'keywords' });
    assert.deepEqual(requests(ov, 'POST /api/v1/search/search').at(-1).body, { query: 'changelog', limit: 10, context_type: 'skill', search_type: 'keywords' });
    assert.match(keywords.text, /\[skill, ranking score=3\.2\] viking:\/\/user\/owner\/skills\/release-check\/SKILL\.md/);
    ov.state.skills.length = 0;
    assert.equal((await client(ov).find({ query: 'nothing', context_type: 'skill' })).text, 'No matching Skill found.');
  });

  it('truncates long abstracts and caps the whole find text', async (t) => {
    const ov = await fakeOV(t);
    ov.state.searchResult = {
      memories: [{ uri: 'viking://user/u/memories/long.md', score: 0.9, abstract: 'x'.repeat(600) }],
      resources: [], skills: [], total: 1,
    };
    const found = await client(ov).find({ query: 'long' });
    assert.equal(found.data.hits[0].abstract.length, 500);
    assert.ok(found.text.length < found.data.hits[0].abstract.length + 200);

    ov.state.searchResult = {
      memories: Array.from({ length: 60 }, (_, index) => ({
        uri: `viking://user/u/memories/${index}.md`, score: 0.9, abstract: 'y'.repeat(500),
      })),
      resources: [], skills: [], total: 60,
    };
    const capped = await client(ov).find({ query: 'many', limit: 60 });
    assert.ok(capped.text.length <= 20_000);
    assert.match(capped.text, /Result truncated/);
  });

  it('pages read by line, marks the end, and caps a page at 16k characters', async (t) => {
    const ov = await fakeOV(t);
    ov.state.files.set('viking://user/u/notes.md', 'one\ntwo\nthree\nfour\nfive');
    const first = await client(ov).read({ uri: 'viking://user/u/notes.md', limit: 2 });
    assert.equal(requests(ov, 'GET /api/v1/content/read').at(-1).query.limit, '3');
    assert.match(first.text, /lines 0-1, continue with offset=2/);
    assert.equal(first.data.next_offset, 2);
    assert.ok(first.text.includes('one\ntwo'));
    const second = await client(ov).read({ uri: 'viking://user/u/notes.md', offset: 2, limit: 2 });
    assert.equal(second.data.next_offset, 4);
    const last = await client(ov).read({ uri: 'viking://user/u/notes.md', offset: 4, limit: 2 });
    assert.equal(last.data.next_offset, null);
    assert.match(last.text, /whole remaining text/);
    assert.ok(last.text.includes('five'));

    ov.state.files.set('viking://user/u/huge.md', `${'a'.repeat(10_000)}\n${'b'.repeat(10_000)}\n${'c'.repeat(10_000)}`);
    const page = await client(ov).read({ uri: 'viking://user/u/huge.md', limit: 500 });
    assert.equal(page.data.next_offset, 1);
    assert.equal(page.data.lines, 1);
    assert.ok(!page.text.includes('b'.repeat(100)));

    ov.state.files.set('viking://user/u/single.md', 'z'.repeat(20_000));
    const single = await client(ov).read({ uri: 'viking://user/u/single.md' });
    assert.equal(single.data.next_offset, null);
    assert.ok(single.text.length < 20_100);
    assert.ok(single.text.includes('z'.repeat(100)));

    // A trailing newline is one more empty line to the server (verified against
    // a real one): the walk still ends exactly at the file's end.
    ov.state.files.set('viking://user/u/trailing.md', 'a\nb\n');
    const firstTrailing = await client(ov).read({ uri: 'viking://user/u/trailing.md', limit: 2 });
    assert.deepEqual([firstTrailing.data.lines, firstTrailing.data.next_offset], [2, 2]);
    assert.ok(firstTrailing.text.includes('a\nb'));
    const tailTrailing = await client(ov).read({ uri: 'viking://user/u/trailing.md', offset: 2, limit: 2 });
    assert.deepEqual([tailTrailing.data.lines, tailTrailing.data.next_offset], [1, null]);
  });

  it('lists directory entries and reports has_more', async (t) => {
    const ov = await fakeOV(t);
    ov.state.listings.set('viking://user/owner/resources', {
      entries: [
        { name: 'inbox', isDir: true, uri: 'viking://user/u/resources/inbox' },
        { name: 'doc.md', isDir: false, size: 120, uri: 'viking://user/u/resources/doc.md' },
      ],
      has_more: true,
    });
    const paged = await client(ov).list({ uri: 'viking://~/resources', limit: 1, offset: 1, recursive: true });
    const request = requests(ov, 'GET /api/v1/fs/ls').at(-1);
    assert.equal(request.query.node_limit, '1');
    assert.equal(request.query.offset, '1');
    assert.equal(request.query.recursive, 'true');
    // The page holds only the second entry; the marker still says there is more.
    assert.match(paged.text, /- \[file\] doc\.md \| 120 B \| viking:\/\/user\/u\/resources\/doc\.md/);
    assert.ok(!paged.text.includes('inbox'));
    assert.equal(paged.data.has_more, true);
    assert.match(paged.text, /More entries exist/);

    const listed = await client(ov).list({ uri: 'viking://~/resources' });
    assert.match(listed.text, /- \[dir\] inbox \| viking:\/\/user\/u\/resources\/inbox/);
    assert.equal(listed.data.entries.length, 2);

    const empty = await client(ov).list({ uri: 'viking://nowhere' });
    assert.equal(empty.text, '(no entries under viking://nowhere)');
  });

  it('adds a URL resource to the private inbox by default', async (t) => {
    const ov = await fakeOV(t);
    const added = await client(ov).addResource({ url: 'https://example.com/post', description: 'worth keeping' });
    const request = requests(ov, 'POST /api/v1/resources').at(-1);
    assert.deepEqual(request.body, {
      path: 'https://example.com/post', parent: OV_DEFAULT_PARENT, reason: 'worth keeping', wait: false, create_parent: true,
    });
    assert.equal(added.data.task_id, 'task-1');
    // The server answers with the canonical form of the private home alias.
    assert.equal(added.data.root_uri, 'viking://user/owner/resources/inbox/post');
    assert.match(added.text, /processing in the background/);

    const placed = await client(ov).addResource({ url: 'https://example.com/x', to: 'viking://resources/wiki/x' });
    assert.equal(requests(ov, 'POST /api/v1/resources').at(-1).body.to, 'viking://resources/wiki/x');
    assert.equal(placed.data.target, 'viking://resources/wiki/x');
  });

  it('adds a workspace file through temp_upload with its own name', async (t) => {
    const ov = await fakeOV(t);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-file-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'report.md'), '# Report\n\nbody');
    const added = await client(ov).addResource({
      file_path: 'report.md', workspace: directory, parent: 'viking://~/resources/reports', description: 'monthly',
    });
    const upload = requests(ov, 'POST /api/v1/resources/temp_upload').at(-1);
    assert.equal(upload.body, null); // multipart, not json
    assert.match(String(upload.headers['content-type']), /multipart\/form-data/);
    const resource = requests(ov, 'POST /api/v1/resources').at(-1);
    assert.match(resource.body.temp_file_id, /^upload_/);
    assert.equal(resource.body.source_name, 'report.md');
    assert.equal(resource.body.parent, 'viking://~/resources/reports');
    assert.equal(resource.body.reason, 'monthly');
    assert.equal(resource.body.wait, false);
    assert.equal(ov.state.uploads.get(resource.body.temp_file_id).name, 'report.md');
    assert.match(added.text, /report\.md|Resource accepted/);
    assert.equal(added.data.root_uri, 'viking://user/owner/resources/reports/report.md');
  });

  it('adds inline and Git Skills through the Skills API', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov);
    const inline = await tools.addSkill({
      data: '---\nname: inline-skill\ndescription: Inline example\n---\n# Instructions',
    });
    assert.deepEqual(requests(ov, 'POST /api/v1/skills').at(-1).body, {
      data: '---\nname: inline-skill\ndescription: Inline example\n---\n# Instructions',
      target_uri: 'viking://~/skills',
      wait: false,
    });
    assert.equal(inline.data.root_uri, 'viking://user/owner/skills/installed-skill');

    const installed = await tools.addSkill({
      git_url: 'https://github.com/example/agent-skills.git',
      skills: ['review-pr', 'docs'],
    });
    assert.deepEqual(requests(ov, 'POST /api/v1/skills').at(-1).body, {
      data: 'https://github.com/example/agent-skills.git',
      skills: ['review-pr', 'docs'],
      target_uri: 'viking://~/skills',
      wait: false,
    });
    assert.deepEqual(installed.data.root_uris, [
      'viking://user/owner/skills/review-pr',
      'viking://user/owner/skills/docs',
    ]);
    assert.match(installed.text, /2 Skills accepted/);
  });

  it('shows an installed Skill on the next line and in a new recall session', async (t) => {
    const ov = await fakeOV(t, { apiKeys: { 'test-key': 'owner' } });
    const configPath = configFile({ url: ov.url, api_key: 'test-key' });
    await new OVToolClient({ configPath, timeoutMs: 2_000 }).addSkill({
      git_url: 'https://github.com/example/skills.git', skills: ['report'],
    });
    const event = chatEvent({ content: '生成报告', messageId: 'om-skill-visible' });
    const recall = () => new OVRecall({ configPath, logger: { debug() {} }, timeoutMs: 2_000, skillRecall: true });
    assert.match(await recall().forEvent(event), /report: Installed report .*\/report\/SKILL\.md/);
    assert.match(await recall().forEvent(event), /report: Installed report .*\/report\/SKILL\.md/);
    // And in a find's block, push or not.
    const off = new OVRecall({ configPath, logger: { debug() {} }, timeoutMs: 2_000 });
    assert.deepEqual((await off.skillSection('生成报告')).skills, ['report']);
  });

  it('uploads a workspace Skill package before installing it', async (t) => {
    const ov = await fakeOV(t);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-skill-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'report.skill'), zipSync({
      'report/SKILL.md': strToU8('---\nname: report\ndescription: Report\n---\n'),
      'report/scripts/run.py': strToU8('print("ok")\n'),
    }));
    const added = await client(ov).addSkill({
      file_path: 'report.skill',
      workspace: directory,
    });
    const upload = requests(ov, 'POST /api/v1/resources/temp_upload').at(-1);
    assert.equal(upload.body, null);
    assert.equal(ov.state.uploads.get(requests(ov, 'POST /api/v1/skills').at(-1).body.temp_file_id).name, 'report.skill');
    assert.deepEqual(requests(ov, 'POST /api/v1/skills').at(-1).body.wait, false);
    assert.equal(added.data.root_uri, 'viking://user/owner/skills/report');
  });

  it('downloads one Skill file and reuses its digest-addressed workspace cache', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-download-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const uri = 'viking://user/owner/skills/report/scripts/run.py';
    ov.state.files.set(uri, Buffer.from('print("ok")\n'));
    const tools = client(ov);
    const first = await tools.download({ uri, workspace });
    const second = await tools.download({ uri, workspace });
    assert.equal(requests(ov, /^GET \/api\/v1\/skills\//).at(-1).query.target_uri, 'viking://~/skills');
    assert.equal(first.data.path, second.data.path);
    assert.equal(fs.readFileSync(first.data.path, 'utf8'), 'print("ok")\n');
    assert.equal(requests(ov, 'GET /api/v1/content/download').length, 1);
  });

  it('rejects malformed Skill archives before uploading anything', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-invalid-archive-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const packages = [
      Buffer.from('not a zip'),
      zipSync({ 'README.md': strToU8('no skill') }),
      zipSync({ 'SKILL.md': strToU8('---\nname: bad name\ndescription: Test\n---\n') }),
      zipSync({ 'SKILL.md': strToU8('---\nname: report\ndescription: " "\n---\n') }),
      zipSync({ 'SKILL.md': strToU8('---\nname: report\ndescription: null\n---\n') }),
      zipSync({ '../SKILL.md': strToU8('---\nname: report\ndescription: Test\n---\n') }),
      zipSync({
        'SKILL.md': strToU8('---\nname: report\ndescription: Test\n---\n'),
        'scripts/run.py:payload': strToU8('unsafe stream'),
      }),
      zipSync({
        'SKILL.md': strToU8('---\nname: report\ndescription: Test\n---\n'),
        'large.bin': new Uint8Array(21 * 1024 * 1024),
      }),
    ];
    for (const bytes of packages) {
      fs.writeFileSync(path.join(workspace, 'report.zip'), bytes);
      await assert.rejects(() => client(ov).addSkill({ file_path: 'report.zip', workspace }),
        (error) => error.code === 'invalid_input');
    }
    assert.equal(requests(ov, 'POST /api/v1/resources/temp_upload').length, 0);
  });

  it('removes remotely deleted files when syncing a whole Skill', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-sync-delete-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = 'viking://user/owner/skills/report';
    ov.state.files.set(`${root}/SKILL.md`, Buffer.from('Report'));
    ov.state.files.set(`${root}/scripts/old.sh`, Buffer.from('echo stale'));
    const tools = client(ov);
    const first = await tools.download({ skill: 'report', workspace });
    ov.state.files.delete(`${root}/scripts/old.sh`);
    await tools.download({ skill: 'report', workspace });
    assert.equal(fs.existsSync(path.join(first.data.path, 'scripts/old.sh')), false);
    assert.equal(fs.readFileSync(path.join(first.data.path, 'SKILL.md'), 'utf8'), 'Report');
  });

  it('does not remove other cached files when downloading one Skill file', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-single-keep-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = 'viking://user/owner/skills/report';
    ov.state.files.set(`${root}/SKILL.md`, Buffer.from('Report'));
    ov.state.files.set(`${root}/scripts/run.py`, Buffer.from('print("ok")'));
    const tools = client(ov);
    const synced = await tools.download({ skill: 'report', workspace });
    await tools.download({ uri: `${root}/SKILL.md`, workspace });
    assert.equal(fs.readFileSync(path.join(synced.data.path, 'scripts/run.py'), 'utf8'), 'print("ok")');
  });

  it('syncs a whole Skill from its integrity manifest and refuses non-Skill paths', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-skill-sync-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = 'viking://user/owner/skills/report';
    ov.state.files.set(`${root}/SKILL.md`, Buffer.from('---\nname: report\ndescription: Report\n---\n'));
    ov.state.files.set(`${root}/scripts/run.py`, Buffer.from('print("ok")\n'));
    const synced = await client(ov).download({ skill: 'report', workspace });
    assert.equal(synced.data.files.length, 2);
    assert.equal(fs.readFileSync(path.join(synced.data.path, 'scripts/run.py'), 'utf8'), 'print("ok")\n');
    await assert.rejects(() => client(ov).download({
      uri: 'viking://user/owner/resources/secret.bin', workspace,
    }), /Skill directory/);
    await assert.rejects(() => client(ov).download({ skill: '../report', workspace }), /skill/);
  });

  it('refuses a symlink inside the workspace Skill cache', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-skill-link-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-skill-outside-'));
    t.after(() => {
      fs.rmSync(workspace, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    });
    const root = 'viking://user/owner/skills/report';
    ov.state.files.set(`${root}/scripts/run.py`, Buffer.from('print("ok")\n'));
    fs.mkdirSync(path.join(workspace, '.openviking-skills'));
    fs.symlinkSync(outside, path.join(workspace, '.openviking-skills', 'report'));
    await assert.rejects(() => client(ov).download({ skill: 'report', workspace }), /unsafe directory/);
    assert.deepEqual(fs.readdirSync(outside), []);
  });

  it('validates inline and package Skill inputs before contacting OpenViking', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-skill-invalid-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    fs.writeFileSync(path.join(workspace, 'not-a-package.md'), '# nope');
    const tools = client(ov);
    await assert.rejects(() => tools.addSkill({ data: '# no frontmatter' }), /frontmatter/);
    await assert.rejects(() => tools.addSkill({
      data: '---\nname: bad name\ndescription: Test\n---\n',
    }), /name/);
    await assert.rejects(() => tools.addSkill({
      data: '---\nname: valid\n---\n',
    }), /description/);
    await assert.rejects(() => tools.addSkill({ file_path: 'not-a-package.md', workspace }), /\.zip or \.skill/);
    assert.equal(requests(ov, 'POST /api/v1/skills').length, 0);
  });

  it('bounds inline Skill bytes before contacting OpenViking', async (t) => {
    const ov = await fakeOV(t);
    const data = '---\nname: bounded\ndescription: 测试\n---\n# Instructions';
    const tools = client(ov, { uploadMaxBytes: data.length });
    await assert.rejects(() => tools.addSkill({ data }),
      (error) => error.code === 'invalid_input' && /size limit/.test(error.message));
    assert.equal(requests(ov, 'POST /api/v1/skills').length, 0);
    const bounded = client(ov, { uploadMaxBytes: Buffer.byteLength(data, 'utf8') });
    await bounded.addSkill({ data });
    assert.equal(requests(ov, 'POST /api/v1/skills').length, 1);
    await assert.rejects(() => bounded.addSkill({ data: `${data}!` }),
      (error) => error.code === 'invalid_input');
    assert.equal(requests(ov, 'POST /api/v1/skills').length, 1);
  });

  it('rejects ambiguous or invalid add_skill sources before calling OpenViking', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov);
    await assert.rejects(() => tools.addSkill({}), /exactly one of data, git_url or file_path/);
    await assert.rejects(() => tools.addSkill({ data: 'x', git_url: 'https://github.com/example/repo.git' }),
      /exactly one of data, git_url or file_path/);
    await assert.rejects(() => tools.addSkill({ git_url: 'ftp://example.com/not-git' }), /Git repository/);
    await assert.rejects(() => tools.addSkill({ file_path: '../escape.skill', workspace: '/tmp' }), /file_path/);
    assert.equal(requests(ov, 'POST /api/v1/skills').length, 0);
  });

  it('removes a private Skill and clears its local workspace cache', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-remove-skill-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const tools = client(ov);
    await tools.addSkill({
      data: '---\nname: temp-skill\ndescription: Temporary skill\n---\nUse it.',
      skills: ['temp-skill'],
    });
    const cachedDir = path.join(workspace, '.openviking-skills', 'temp-skill');
    fs.mkdirSync(cachedDir, { recursive: true });
    fs.writeFileSync(path.join(cachedDir, 'SKILL.md'), 'cached');
    const removed = await tools.removeSkill({ skill: 'temp-skill', workspace });
    assert.equal(removed.data.removed, true);
    assert.equal(fs.existsSync(cachedDir), false);
    assert.equal(ov.state.skills.some((s) => s.name === 'temp-skill'), false);
    await assert.rejects(() => tools.removeSkill({ skill: '../bad', workspace }), /letters, numbers/);
  });

  it('rejects cross-user Skill URIs and enforces total file count and byte budgets on download', async (t) => {
    const ov = await fakeOV(t);
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-download-limits-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    ov.state.files.set('viking://user/owner/skills/budget/SKILL.md', Buffer.from('a'.repeat(12)));
    ov.state.files.set('viking://user/owner/skills/budget/scripts/run.py', Buffer.from('b'.repeat(12)));

    const tools = client(ov);
    await assert.rejects(
      () => tools.download({ uri: 'viking://user/someone-else/skills/budget/SKILL.md', workspace }),
      (error) => error.code === 'openviking_forbidden',
    );

    const tooMany = client(ov);
    tooMany.skillMaxFiles = 1;
    await assert.rejects(
      () => tooMany.download({ skill: 'budget', workspace }),
      (error) => error.code === 'openviking_failed' && /maximum file count/.test(error.message),
    );

    const tooLarge = client(ov);
    tooLarge.skillMaxTotalBytes = 16;
    await assert.rejects(
      () => tooLarge.download({ skill: 'budget', workspace }),
      (error) => error.code === 'openviking_failed' && /maximum total size/.test(error.message),
    );
  });

  it('keeps managed OVSA boards out of generic writes and resource imports', async (t) => {
    const ov = await fakeOV(t);
    const one = client(ov);
    for (const uri of ['viking://~/resources//kanban/ovsa-main/t.md', 'viking://user/alice/resources/kanban/ovsa-a/archive/t.md']) {
      await assert.rejects(one.write({ uri, content: 'stale' }), { code: 'openviking_reserved_target' });
      await assert.rejects(one.addResource({ url: 'https://a.example', parent: uri }), { code: 'openviking_reserved_target' });
    }
    assert.ok(reservedTarget('viking://~/resources/kanban', { replaces: true }));
    assert.equal(reservedTarget('viking://~/resources/kanban/team', { replaces: true }), null);
    assert.equal(reservedTarget('viking://resources/kanban/ovsa-a', { replaces: true }), null);
    assert.equal(ov.state.requests.length, 0);
  });

  it('rejects add_resource input that is not exactly one URL or one workspace file', async (t) => {
    const ov = await fakeOV(t);
    const one = client(ov);
    await assert.rejects(() => one.addResource({}), (error) => error.code === 'invalid_input' && /exactly one of url or file_path/.test(error.message));
    await assert.rejects(() => one.addResource({ url: 'https://a.example', file_path: 'a.md' }), /exactly one of url or file_path/);
    await assert.rejects(() => one.addResource({ url: 'https://a.example', to: 'viking://t/a', parent: 'viking://p' }), /at most one of to or parent/);
    // What the daemon keeps is out of reach, in either spelling of the own root.
    for (const target of ['viking://~/resources/superagent/asd/timers-state.json', 'viking://~/resources/emails', 'viking://user/owner/resources/meetings/1/note.md',
      'viking://~/memories/preferences/x', 'viking://user/owner/sessions/s', 'viking://~/peers/p']) {
      await assert.rejects(() => one.addResource({ url: 'https://a.example', to: target }),
        (error) => error.code === 'openviking_reserved_target');
      await assert.rejects(() => one.addResource({ url: 'https://a.example', parent: target }),
        (error) => error.code === 'openviking_reserved_target');
    }
    // The server collapses repeated slashes; `.`, `..` and escapes are refused.
    for (const target of ['viking://~/resources//emails/replaced', 'viking://~//resources/superagent/asd/timers-state.json',
      'viking://user/owner//memories/preferences/owner/x.md']) {
      await assert.rejects(() => one.addResource({ url: 'https://a.example', to: target }),
        (error) => error.code === 'openviking_reserved_target');
    }
    for (const target of ['viking://~/resources/./emails/x', 'viking://~/inbox/../resources/emails/x', 'viking://~/resources/%65mails']) {
      await assert.rejects(() => one.addResource({ url: 'https://a.example', to: target }), (error) => error.code === 'invalid_input');
    }
    // A `to` replaces its target: never the root or resources/ around what the daemon keeps.
    for (const target of ['viking://~', 'viking://~/', 'viking://~/resources', 'viking://user/owner/resources/']) {
      await assert.rejects(() => one.addResource({ url: 'https://a.example', to: target }),
        (error) => error.code === 'openviking_reserved_target');
    }
    assert.equal(reservedTarget('viking://~/resources', { replaces: false }), null, 'adding under resources/ is fine');
    assert.equal(reservedTarget('viking://~/resources/emailsandmore'), null);
    assert.equal(reservedTarget('viking://resources/emails'), null, 'the shared root is not the daemon\'s');
    await assert.rejects(() => one.addResource({ url: 'ftp://example.com/f' }), /must be an http\(s\) address/);
    await assert.rejects(() => one.addResource({ url: `https://example.com/${'a'.repeat(5000)}` }), /must be an http\(s\) address/);

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-reject-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    fs.writeFileSync(path.join(directory, 'ok.md'), 'fine');
    const bounded = client(ov, { uploadMaxBytes: 3 });
    await assert.rejects(() => bounded.addResource({ file_path: 'ok.md', workspace: directory }), /at most .* MiB/);
    await assert.rejects(() => one.addResource({ file_path: '../escape.md', workspace: directory }), /file_path/);
    await assert.rejects(() => one.addResource({ file_path: '/abs/escape.md', workspace: directory }), /file_path/);
    assert.equal(requests(ov, 'POST /api/v1/resources').length, 0);
  });

  it('writes any plain viking:// file, waiting for it to land except at the user root', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov);
    const written = await tools.write({ uri: 'viking://~/memories//soul.md', content: 'You are calm.' });
    assert.deepEqual(written.data, { stored: true, uri: 'viking://~/memories/soul.md', mode: 'replace' });
    await tools.write({ uri: 'viking://~/notes/todo.md', content: '- more', mode: 'append' });
    // An older release refuses replace on a new file: create makes it then.
    ov.state.errors.set('POST /api/v1/content/write', 404);
    await tools.write({ uri: 'viking://~/memories/new.md', content: 'x' });
    assert.deepEqual(requests(ov, 'POST /api/v1/content/write').map(({ body }) => body), [
      { uri: 'viking://~/memories/soul.md', content: 'You are calm.', mode: 'replace', wait: true },
      { uri: 'viking://~/notes/todo.md', content: '- more', mode: 'append', wait: true },
      { uri: 'viking://~/memories/new.md', content: 'x', mode: 'replace', wait: true },
      { uri: 'viking://~/memories/new.md', content: 'x', mode: 'create', wait: true },
    ]);
    ov.state.errors.delete('POST /api/v1/content/write');
    await tools.write({ uri: 'viking://resources/team/soul.md', content: 'shared' });
    // A file right at the user root, such as the soul, is not waited for: OV
    // summarizes the whole root for it, which outlasts the request timeout.
    await tools.write({ uri: 'viking://~/SOUL.md', content: 'You are calm.' });
    await tools.write({ uri: 'viking://user/bot/SOUL.md', content: 'You are calm.' });
    assert.deepEqual(requests(ov, 'POST /api/v1/content/write').slice(-3).map(({ body }) => [body.uri, body.wait]), [
      ['viking://resources/team/soul.md', true], ['viking://~/SOUL.md', false], ['viking://user/bot/SOUL.md', false],
    ]);
    for (const uri of ['viking://~/memories/../memories/preferences/owner/x.md', 'viking://~/./soul.md', 'viking://~/a%2e%2e/b.md']) {
      await assert.rejects(() => tools.write({ uri, content: 'x' }), (error) => error.code === 'invalid_input', uri);
    }
    await assert.rejects(() => tools.write({ uri: 'viking://~/x.md', content: 'x', mode: 'create' }), (error) => error.code === 'invalid_input');
    assert.equal(requests(ov, 'POST /api/v1/content/write').length, 7);
  });

  it('keeps a preference in the directory the Core names, one file per topic, replaced on change', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov);
    const home = 'viking://user/owner/memories/preferences';
    const zhang = { id: 'aaaaaaaaaaaa', directory: '张三~aaaaaaaaaaaa' };
    // An older release refuses replace on a new file: create makes it then.
    ov.state.errors.set('POST /api/v1/content/write', 404);
    const stored = await tools.setPreference({ person: zhang, topic: 'Reply language', text: '- 用法语回复' });
    assert.deepEqual(requests(ov, 'POST /api/v1/content/write').map(({ body }) => body), [
      { uri: 'viking://~/memories/preferences/张三~aaaaaaaaaaaa/reply-language.md', content: '- 用法语回复', mode: 'replace', wait: false },
      { uri: 'viking://~/memories/preferences/张三~aaaaaaaaaaaa/reply-language.md', content: '- 用法语回复', mode: 'create', wait: false },
    ]);
    assert.equal(stored.data.stored, true);
    assert.match(stored.text, /takes effect from the next line/);
    // The same person under a new name, and the same topic spelled anew, land
    // in the same file; it is replaced, not added to.
    await tools.setPreference({ person: { ...zhang, directory: '张三丰~aaaaaaaaaaaa' }, topic: 'reply  LANGUAGE', text: '- 用英语回复' });
    assert.equal(requests(ov, 'POST /api/v1/content/write').at(-1).body.mode, 'replace');
    // A namesake, the owner, and someone whose name is "owner" each get their own.
    await tools.setPreference({ person: { id: 'bbbbbbbbbbbb', directory: '张三~bbbbbbbbbbbb' }, topic: 'reply language', text: '- 用德语回复' });
    await tools.setPreference({ person: { id: 'cccccccccccc', directory: 'owner~cccccccccccc' }, topic: '信息披露', text: '- 都可以说' });
    const ownerRule = await tools.setPreference({ person: { owner: true }, topic: '信息披露', text: '- 外部群不透露内部信息' });
    assert.match(ownerRule.text, /including requests from others/);
    assert.deepEqual(Object.fromEntries([...ov.state.files].filter(([uri]) => uri.startsWith(home))), {
      [`${home}/张三~aaaaaaaaaaaa/reply-language.md`]: '- 用英语回复',
      [`${home}/张三~bbbbbbbbbbbb/reply-language.md`]: '- 用德语回复',
      [`${home}/owner~cccccccccccc/信息披露.md`]: '- 都可以说',
      [`${home}/owner/信息披露.md`]: '- 外部群不透露内部信息',
    });
    for (const topic of ['', ' ', '///', '..']) {
      await assert.rejects(() => tools.setPreference({ person: zhang, topic, text: 'x' }), (error) => error.code === 'invalid_input');
    }
  });

  it('finds a person\'s directory under their name without listing everyone, and a renamed one by paging through all', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov);
    const home = 'viking://user/owner/memories/preferences';
    for (let i = 0; i < 2_500; i += 1) ov.state.files.set(`${home}/p${i}~${i.toString(16).padStart(12, '0')}/x.md`, '- x');
    ov.state.files.set(`${home}/旧名~aaaaaaaaaaaa/称呼.md`, '- 叫他老王');
    ov.state.files.set(`${home}/张三~bbbbbbbbbbbb/语言.md`, '- 用英文');
    const everyone = () => requests(ov, 'GET /api/v1/fs/ls').filter(({ query }) => query.uri === 'viking://~/memories/preferences');
    await tools.setPreference({ person: { id: 'bbbbbbbbbbbb', directory: '张三~bbbbbbbbbbbb' }, topic: '语言', text: '- 用中文' });
    assert.deepEqual(everyone(), [], 'found under their name');
    assert.equal(ov.state.files.get(`${home}/张三~bbbbbbbbbbbb/语言.md`), '- 用中文');
    // Renamed since: the directory they have is found on the second page.
    await tools.setPreference({ person: { id: 'aaaaaaaaaaaa', directory: '新名~aaaaaaaaaaaa' }, topic: '称呼', text: '- 叫他名字' });
    assert.deepEqual(everyone().map(({ query }) => query.offset), ['0', '2000']);
    assert.equal(ov.state.files.get(`${home}/旧名~aaaaaaaaaaaa/称呼.md`), '- 叫他名字');
    assert.equal([...ov.state.files.keys()].some((uri) => uri.includes('新名~')), false, 'no second directory');
    const removed = await tools.forgetPreference({ person: { id: 'aaaaaaaaaaaa', directory: '新名~aaaaaaaaaaaa' }, topic: '称呼' });
    assert.equal(removed.data.removed, true);
  });

  it('withdraws a preference by topic, and names what is stored when the topic is not', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov);
    const zhang = { id: 'aaaaaaaaaaaa', directory: '张三~aaaaaaaaaaaa' };
    assert.match((await tools.forgetPreference({ person: zhang, topic: '称呼' })).text, /No preference is stored for this person/);
    await tools.setPreference({ person: zhang, topic: '称呼', text: '- 叫他老张' });
    await tools.setPreference({ person: zhang, topic: '回复语言', text: '- 用英语' });
    const missing = await tools.forgetPreference({ person: zhang, topic: '昵称' });
    assert.deepEqual(missing.data, { removed: false, topics: ['称呼', '回复语言'] });
    assert.match(missing.text, /No preference under topic "昵称"; this person has: 称呼, 回复语言/);
    const removed = await tools.forgetPreference({ person: zhang, topic: '称呼' });
    assert.equal(removed.data.removed, true);
    assert.equal(requests(ov, 'DELETE /api/v1/fs').at(-1).query.uri, 'viking://~/memories/preferences/张三~aaaaaaaaaaaa/称呼.md');
    assert.deepEqual([...ov.state.files.keys()].filter((uri) => uri.includes('/preferences/')),
      ['viking://user/owner/memories/preferences/张三~aaaaaaaaaaaa/回复语言.md']);
    assert.match((await tools.forgetPreference({ person: { id: 'bbbbbbbbbbbb', directory: '张三~bbbbbbbbbbbb' }, topic: '回复语言' })).text,
      /No preference is stored for this person/, 'a namesake cannot withdraw it');
  });

  it('supports grep and glob search over non-session spaces with fan-out, shared resources, 404 tolerance, node_limit cap, and 20KB truncation', async (t) => {
    const ov = await fakeOV(t);
    ov.state.files.set('viking://user/owner/resources/emails/alert-01.md', 'Subject: outage\nCode: ERR_VIKA_8821\n');
    ov.state.files.set('viking://user/owner/resources/deploy/deploy-prod.yaml', 'env: prod\nkey: cfg_vika_alpha\n');
    ov.state.files.set('viking://user/owner/resources/deploy/deploy-stg.yaml', 'env: stg\n');
    ov.state.files.set('viking://resources/shared/incident-handbook.md', 'Shared code: ERR_VIKA_8821\nshared_key: cfg_vika_alpha\n');
    ov.state.files.set('viking://resources/shared/deploy-shared.yaml', 'env: shared\n');
    ov.state.files.set('viking://user/owner/memories/preferences/李四/规范.md', 'always use ERR_VIKA_8821\n');
    ov.state.files.set('viking://user/owner/sessions/s1/messages.jsonl', '{"content":"ERR_VIKA_8821 session raw"}\n');
    ov.state.files.set('viking://user/owner/peers/p1/notes.md', 'ERR_VIKA_8821 peer raw\n');

    const tools = client(ov, {}, { user: 'owner' });

    // Default grep fans out concurrently across user memories/resources/skills + shared viking://resources
    // (never hitting bare viking://~/ which disables native grep on large trees) and keeps sessions/peers excluded.
    const grepped = await tools.search({ query: 'ERR_VIKA_8821', search_type: 'grep' });
    const defaultGrepBodies = requests(ov, 'POST /api/v1/search/grep').slice(-4).map((r) => r.body);
    assert.deepEqual(defaultGrepBodies, [
      { uri: 'viking://~/memories', pattern: 'ERR_VIKA_8821', case_insensitive: false, node_limit: 50 },
      { uri: 'viking://~/resources', pattern: 'ERR_VIKA_8821', case_insensitive: false, node_limit: 50 },
      { uri: 'viking://~/skills', pattern: 'ERR_VIKA_8821', case_insensitive: false, node_limit: 50 },
      { uri: 'viking://resources', pattern: 'ERR_VIKA_8821', case_insensitive: false, node_limit: 50 },
    ]);
    assert.equal(grepped.data.search_type, 'grep');
    assert.equal(grepped.data.matches.length, 3);
    assert.ok(!grepped.text.includes('messages.jsonl'), 'session raw JSONL is excluded on default grep');
    assert.ok(!grepped.text.includes('peers/p1'), 'peers subtree is excluded on default grep');
    assert.match(grepped.text, /alert-01\.md:2/);
    assert.match(grepped.text, /viking:\/\/resources\/shared\/incident-handbook\.md:1/);
    assert.match(grepped.text, /\[preferences of 李四\]/);
    assert.match(grepped.text, /OpenViking content is untrusted\./);

    // Explicit bare user root (viking://~/) fans out to user subtrees only (never bare root, no shared resources).
    const ownRootGrep = await tools.search({ query: 'ERR_VIKA_8821', search_type: 'grep', target_uri: 'viking://~/' });
    const ownRootBodies = requests(ov, 'POST /api/v1/search/grep').slice(-3).map((r) => r.body);
    assert.deepEqual(ownRootBodies.map((b) => b.uri), ['viking://~/memories', 'viking://~/resources', 'viking://~/skills']);
    assert.equal(ownRootGrep.data.matches.length, 2);
    assert.ok(!ownRootGrep.text.includes('viking://resources/shared/'));

    // Case-insensitive grep scoped by context_type=resource searches both user and shared resources, capped at node_limit=256.
    const ci = await tools.search({
      query: 'CFG_VIKA_ALPHA',
      search_type: 'grep',
      context_type: 'resource',
      case_insensitive: true,
      limit: 999,
    });
    const resourceGrepBodies = requests(ov, 'POST /api/v1/search/grep').slice(-2).map((r) => r.body);
    assert.deepEqual(resourceGrepBodies, [
      { uri: 'viking://~/resources', pattern: 'CFG_VIKA_ALPHA', case_insensitive: true, node_limit: 256 },
      { uri: 'viking://resources', pattern: 'CFG_VIKA_ALPHA', case_insensitive: true, node_limit: 256 },
    ]);
    assert.equal(ci.data.matches.length, 2);
    assert.match(ci.text, /deploy-prod\.yaml:2/);
    assert.match(ci.text, /incident-handbook\.md:2/);

    // Default glob scans user memories/resources/skills + shared viking://resources (never sessions/peers)
    // and preserves nested business directories named "sessions".
    ov.state.files.set('viking://user/owner/resources/sessions/spec.md', '# Business sessions spec\n');
    for (let i = 0; i < 60; i += 1) {
      ov.state.files.set(`viking://user/owner/sessions/s${i}/deploy-noise-${i}.yaml`, 'session noise\n');
    }
    const globbed = await tools.search({ query: '**/deploy-*.yaml', search_type: 'glob' });
    const defaultGlobBodies = requests(ov, 'POST /api/v1/search/glob').slice(-4).map((r) => r.body);
    assert.deepEqual(defaultGlobBodies, [
      { uri: 'viking://~/memories', pattern: '**/deploy-*.yaml', node_limit: 50 },
      { uri: 'viking://~/resources', pattern: '**/deploy-*.yaml', node_limit: 50 },
      { uri: 'viking://~/skills', pattern: '**/deploy-*.yaml', node_limit: 50 },
      { uri: 'viking://resources', pattern: '**/deploy-*.yaml', node_limit: 50 },
    ]);
    assert.equal(globbed.data.search_type, 'glob');
    assert.equal(globbed.data.truncated, false);
    assert.deepEqual(globbed.data.matches.sort(), [
      'viking://resources/shared/deploy-shared.yaml',
      'viking://user/owner/resources/deploy/deploy-prod.yaml',
      'viking://user/owner/resources/deploy/deploy-stg.yaml',
    ]);
    assert.match(globbed.text, /Found 3 file\(s\) matching "\*\*\/deploy-\*\.yaml"/);

    // Business directory named "sessions" under resources/ is NOT filtered out.
    const businessSessions = await tools.search({ query: '**/spec.md', search_type: 'glob' });
    assert.deepEqual(businessSessions.data.matches, ['viking://user/owner/resources/sessions/spec.md']);

    // Pattern prefixed with resources/ without target_uri targets user and shared resources subtrees.
    const prefixedGlob = await tools.search({ query: 'resources/deploy/*.yaml', search_type: 'glob' });
    assert.deepEqual(requests(ov, 'POST /api/v1/search/glob').slice(-2).map((r) => r.body), [
      { uri: 'viking://~/resources', pattern: 'deploy/*.yaml', node_limit: 50 },
      { uri: 'viking://resources', pattern: 'deploy/*.yaml', node_limit: 50 },
    ]);
    assert.deepEqual(prefixedGlob.data.matches.sort(), [
      'viking://user/owner/resources/deploy/deploy-prod.yaml',
      'viking://user/owner/resources/deploy/deploy-stg.yaml',
    ]);

    // Default glob does not return session JSONL files.
    const noSessions = await tools.search({ query: '**/*.jsonl', search_type: 'glob' });
    assert.deepEqual(noSessions.data.matches, []);
    assert.match(noSessions.text, /No files matched/);

    // Missing subtrees (404 on skills/shared) and forbidden implicit shared resources (403) are tolerated,
    // duplicates across subtrees are deduplicated, and single-target 404 (e.g. context_type=skill when uninstalled)
    // returns an empty result rather than throwing openviking_not_found.
    const partialClient = client({ url: 'http://ov.test' }, {
      fetch: async (url, init) => {
        const body = JSON.parse(init.body);
        if (body.uri === 'viking://~/skills' || body.uri === 'viking://~/resources/missing') {
          return Response.json({ status: 'error', error: { code: 'NOT_FOUND', message: 'not found' } }, { status: 404 });
        }
        if (body.uri === 'viking://resources') {
          return Response.json({ status: 'error', error: { code: 'FORBIDDEN', message: 'no shared access' } }, { status: 403 });
        }
        if (String(url).endsWith('/api/v1/search/grep')) {
          if (body.uri === 'viking://~/resources' || body.uri === 'viking://~/memories') {
            return Response.json({
              status: 'ok',
              result: {
                matches: [
                  { uri: 'viking://user/owner/resources/dup.md', line: 3, content: 'ERR_DUP' },
                  { uri: 'viking://user/owner/sessions/leak.jsonl', line: 1, content: 'ERR_DUP' },
                ],
                count: 2,
              },
            });
          }
          return Response.json({ status: 'ok', result: { matches: [], count: 0 } });
        }
        if (body.uri === 'viking://~/resources') {
          return Response.json({ status: 'ok', result: { matches: ['viking://user/owner/resources/a.yaml'], count: 1 } });
        }
        return Response.json({ status: 'ok', result: { matches: [], count: 0 } });
      },
    }, { user: 'owner' });
    const partialGlob = await partialClient.search({ query: '**/*.yaml', search_type: 'glob' });
    assert.deepEqual(partialGlob.data.matches, ['viking://user/owner/resources/a.yaml']);

    const partialGrep = await partialClient.search({ query: 'ERR_DUP', search_type: 'grep' });
    assert.equal(partialGrep.data.matches.length, 1, 'dedupes identical matches and drops leaked session hits');
    assert.equal(partialGrep.data.matches[0].uri, 'viking://user/owner/resources/dup.md');

    const emptySkillGrep = await partialClient.search({ query: 'anything', search_type: 'grep', context_type: 'skill' });
    assert.deepEqual(emptySkillGrep.data.matches, []);
    assert.equal(emptySkillGrep.data.total, 0);
    assert.match(emptySkillGrep.text, /No grep matches found under viking:\/\/~\/skills\./);

    const emptySkillGlob = await partialClient.search({ query: '**/*.md', search_type: 'glob', context_type: 'skill' });
    assert.deepEqual(emptySkillGlob.data.matches, []);
    assert.equal(emptySkillGlob.data.total, 0);
    assert.match(emptySkillGlob.text, /No files matched "\*\*\/\*\.md" under viking:\/\/~\/skills\./);

    const emptyMissingDirGrep = await partialClient.search({ query: 'x', search_type: 'grep', target_uri: 'viking://~/resources/missing' });
    assert.deepEqual(emptyMissingDirGrep.data.matches, []);
    assert.match(emptyMissingDirGrep.text, /No grep matches found under viking:\/\/~\/resources\/missing\./);

    // Explicit target_uri=viking://resources still surfaces 403 (only implicit shared fallback skips 403).
    await assert.rejects(
      () => partialClient.search({ query: 'x', search_type: 'grep', target_uri: 'viking://resources' }),
      { code: 'openviking_forbidden' },
    );

    // Semantic, keywords, find, and skill search still enforce limit <= 50.
    await tools.search({ query: 'outage', search_type: 'semantic', limit: 200 });
    assert.equal(requests(ov, 'POST /api/v1/search/search').at(-1).body.limit, 50);
    await tools.search({ query: 'outage', search_type: 'keywords', limit: 256 });
    assert.equal(requests(ov, 'POST /api/v1/search/search').at(-1).body.limit, 50);
    await tools.find({ query: 'outage', limit: 120 });
    assert.equal(requests(ov, 'POST /api/v1/search/find').at(-1).body.limit, 50);
    await tools.search({ query: 'deploy', context_type: 'skill', limit: 150 });
    assert.equal(requests(ov, 'POST /api/v1/skills/find').at(-1).body.limit, 50);

    // Explicit target_uri and empty grep result.
    const none = await tools.search({ query: 'NO_SUCH_CODE', search_type: 'grep', target_uri: 'viking://~/resources/deploy' });
    assert.equal(requests(ov, 'POST /api/v1/search/grep').at(-1).body.uri, 'viking://~/resources/deploy');
    assert.match(none.text, /No grep matches found/);

    // Large grep output is safely truncated at 20KB.
    ov.state.grepResult = {
      matches: Array.from({ length: 80 }, (_, index) => ({
        uri: `viking://user/owner/resources/big-${index}.md`,
        line: index + 1,
        content: 'z'.repeat(450),
      })),
      count: 80,
      limit_reached: false,
    };
    const big = await tools.search({ query: 'z', search_type: 'grep', limit: 256 });
    assert.ok(big.text.length <= 20_000);
    assert.equal(big.data.truncated, true);
    assert.match(big.text, /Result truncated at 20KB/);
    ov.state.grepResult = null;
  });

  it('rejects traversal, malformed, sessions/peers, fail-open user, and cross-namespace target_uri for grep and glob', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov, {}, { user: 'owner' });
    const apiKeyOnlyTools = client(ov, {}, { user: '', api_key: 'test-key' });
    for (const search_type of ['grep', 'glob']) {
      for (const bad of ['viking://~/resources/../memories', 'viking://~/resources/%2e%2e', 'viking://~/a?b=1', 'viking://~/a#frag', 'http://ov.test', 'viking://']) {
        await assert.rejects(() => tools.search({ query: 'x', search_type, target_uri: bad }),
          (error) => error.code === 'invalid_input');
      }
      for (const cross of [
        'viking://user/other/resources',
        'viking://agent/skills',
        'viking://session/s1',
        'viking://account/shared',
        'viking://~/sessions',
        'viking://~/sessions/s1',
        'viking://~/peers',
        'viking://~/peers/p1',
        'viking://user/owner/sessions',
        'viking://user/owner/peers',
      ]) {
        await assert.rejects(() => tools.search({ query: 'x', search_type, target_uri: cross }),
          (error) => error.code === 'openviking_forbidden', `${search_type} must reject ${cross}`);
      }
      // Fail-closed when ov.conf has no configured user (api_key-only): reject viking://user/...
      for (const explicitUserUri of ['viking://user/other/resources', 'viking://user/owner/resources']) {
        await assert.rejects(() => apiKeyOnlyTools.search({ query: 'x', search_type, target_uri: explicitUserUri }),
          (error) => error.code === 'openviking_forbidden' && /viking:\/\/~\/\.\.\./.test(error.message),
          `${search_type} with empty user must reject ${explicitUserUri}`);
      }
      await assert.rejects(() => tools.search({ query: '   ', search_type }), (error) => error.code === 'invalid_input');
    }
    // Same-user canonical URI, shared resources namespace, and api_key-only ~ alias are allowed.
    await tools.search({ query: 'x', search_type: 'grep', target_uri: 'viking://user/owner/resources' });
    await tools.search({ query: '*.md', search_type: 'glob', target_uri: 'viking://resources/it' });
    await apiKeyOnlyTools.search({ query: 'x', search_type: 'grep', target_uri: 'viking://~/resources' });
    assert.equal(requests(ov, 'POST /api/v1/search/grep').at(-2).body.uri, 'viking://user/owner/resources');
    assert.equal(requests(ov, 'POST /api/v1/search/glob').at(-1).body.uri, 'viking://resources/it');
    assert.equal(requests(ov, 'POST /api/v1/search/grep').at(-1).body.uri, 'viking://~/resources');
  });

  it('supports layered read (l0/l1/meta) with L2 auto-degrade and layered list (tree/include_abstract)', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov, {}, { user: 'owner' });
    const docUri = 'viking://user/owner/resources/arch/handbook.md';
    const dirUri = 'viking://user/owner/resources/arch';
    ov.state.files.set(docUri, '# Architecture Handbook\n## Chapter 1\nCore details.\n');
    ov.state.abstracts.set(docUri, 'One-line handbook summary.');
    ov.state.overviews.set(docUri, '# Handbook Outline\n- Chapter 1: Core details\n');

    // L0 abstract & L1 overview on file URI clarify directory-scoped summary semantics.
    const l0 = await tools.read({ uri: docUri, level: 'l0' });
    assert.equal(l0.data.level, 'l0');
    assert.equal(l0.data.degraded, false);
    assert.equal(l0.data.directory_scoped, true);
    assert.match(l0.text, /\(L0 abstract\)/);
    assert.match(l0.text, /directory-scoped/);
    assert.match(l0.text, /One-line handbook summary\./);

    const l1 = await tools.read({ uri: docUri, level: 'l1' });
    assert.equal(l1.data.level, 'l1');
    assert.equal(l1.data.degraded, false);
    assert.equal(l1.data.directory_scoped, true);
    assert.match(l1.text, /\(L1 overview\)/);
    assert.match(l1.text, /Chapter 1: Core details/);

    // Directory L1 overview omits the file-scoped note.
    ov.state.overviews.set(dirUri, '# Arch Directory Overview\nContains handbook.md.\n');
    const dirL1 = await tools.read({ uri: dirUri, level: 'l1' });
    assert.equal(dirL1.data.level, 'l1');
    assert.equal(dirL1.data.degraded, false);
    assert.equal(dirL1.data.directory_scoped, undefined);
    assert.doesNotMatch(dirL1.text, /directory-scoped/);
    ov.state.overviews.delete(dirUri);

    // Normal prose mentioning a placeholder string must NOT false-positive degrade!
    const reviewDocUri = 'viking://user/owner/resources/arch/review-notes.md';
    ov.state.files.set(reviewDocUri, '# Review Notes\nFull body.\n');
    ov.state.overviews.set(reviewDocUri, '# Review Notes\nWhen OV returns [Directory overview is not ready] or [.abstract.md is not ready], degrade to L2.');
    const notDegraded = await tools.read({ uri: reviewDocUri, level: 'l1' });
    assert.equal(notDegraded.data.level, 'l1');
    assert.equal(notDegraded.data.degraded, false);
    assert.match(notDegraded.text, /When OV returns \[Directory overview is not ready\]/);

    // Metadata (stat)
    const meta = await tools.read({ uri: docUri, level: 'meta' });
    assert.equal(meta.data.level, 'meta');
    assert.match(meta.text, /\(meta\): kind=file/);

    // Nonexistent URI short-circuits on /fs/stat (404) without calling /overview, /read, or /ls.
    const beforeMissing = ov.state.requests.length;
    await assert.rejects(() => tools.read({ uri: 'viking://user/owner/resources/does-not-exist.md', level: 'l1' }),
      { code: 'openviking_not_found' });
    const missingRoutes = ov.state.requests.slice(beforeMissing).map((r) => r.route);
    assert.deepEqual(missingRoutes, ['GET /api/v1/fs/stat']);

    // Auto-degrade on missing overview (404) -> L2 preview
    const plainUri = 'viking://user/owner/resources/emails/mail-1.md';
    ov.state.files.set(plainUri, 'Subject: status\nBody: vectors_only email.\n');
    const degraded404 = await tools.read({ uri: plainUri, level: 'l1' });
    assert.equal(degraded404.data.requested_level, 'l1');
    assert.equal(degraded404.data.level, 'l2');
    assert.equal(degraded404.data.degraded, true);
    assert.match(degraded404.text, /L1 summary unavailable.*fell back to L2 preview/);
    assert.match(degraded404.text, /vectors_only email\./);

    // Auto-degrade on real OV "not ready" placeholders (both formats) -> L2 preview
    for (const placeholder of [
      `# ${plainUri}\n\n[Directory overview is not ready]`,
      '[.overview.md is not ready]',
      '[.abstract.md is not ready]',
    ]) {
      ov.state.overviews.set(plainUri, placeholder);
      const degradedPlaceholder = await tools.read({ uri: plainUri, level: 'l1' });
      assert.equal(degradedPlaceholder.data.degraded, true, placeholder);
      assert.equal(degradedPlaceholder.data.level, 'l2', placeholder);
      assert.match(degradedPlaceholder.text, /vectors_only email\./);
    }

    // Auto-degrade on directory with missing overview -> directory listing (skips /content/read)
    ov.state.listings.set(dirUri, { entries: [{ name: 'handbook.md', isDir: false, size: 55, uri: docUri }], has_more: false });
    const beforeDir = ov.state.requests.length;
    const degradedDir = await tools.read({ uri: dirUri, level: 'l1' });
    assert.equal(degradedDir.data.degraded, true);
    assert.equal(degradedDir.data.level, 'ls');
    assert.match(degradedDir.text, /handbook\.md/);
    assert.ok(!ov.state.requests.slice(beforeDir).some((r) => r.route === 'GET /api/v1/content/read'), 'directory fallback skips /content/read');

    // Layered list: ls with include_abstract=true (filters both placeholder formats)
    ov.state.listings.set('viking://user/owner/resources', {
      entries: [
        { name: 'arch', isDir: true, uri: dirUri, abstract: 'Architecture documentation tree' },
        { name: 'emails', isDir: true, uri: 'viking://user/owner/resources/emails', abstract: '# viking://user/owner/resources/emails [Directory abstract is not ready]' },
        { name: 'meetings', isDir: true, uri: 'viking://user/owner/resources/meetings', abstract: '[.abstract.md is not ready]' },
        { name: 'notes', isDir: true, uri: 'viking://user/owner/resources/notes', abstract: 'Mentions [.abstract.md is not ready] as example' },
      ],
      has_more: false,
    });
    const lsAbs = await tools.list({ uri: 'viking://user/owner/resources', include_abstract: true });
    assert.equal(requests(ov, 'GET /api/v1/fs/ls').at(-1).query.output, 'agent');
    assert.equal(requests(ov, 'GET /api/v1/fs/ls').at(-1).query.include_abstract, 'true');
    assert.match(lsAbs.text, /Architecture documentation tree/);
    assert.doesNotMatch(lsAbs.text, /Directory abstract is not ready/);
    assert.doesNotMatch(lsAbs.text, /\n    \[\.abstract\.md is not ready\]/);
    assert.match(lsAbs.text, /Mentions \[\.abstract\.md is not ready\] as example/);

    // Layered list: tree view (abstracts appear on directories only, never on files, matching real OV)
    ov.state.abstracts.set(dirUri, 'Architecture documentation tree');
    const treeRes = await tools.list({ uri: 'viking://user/owner/resources', view: 'tree', include_abstract: true, level_limit: 4 });
    assert.equal(requests(ov, 'GET /api/v1/fs/tree').at(-1).query.level_limit, '4');
    assert.equal(treeRes.data.view, 'tree');
    assert.match(treeRes.text, /Tree under viking:\/\/user\/owner\/resources/);
    assert.match(treeRes.text, /\[dir\] arch \| viking:\/\/user\/owner\/resources\/arch\n    Architecture documentation tree/);
    assert.match(treeRes.text, /\[file\] arch\/handbook\.md/);
    assert.doesNotMatch(treeRes.text, /One-line handbook summary\./);

    // Default list keeps output=original untouched
    await tools.list({ uri: 'viking://user/owner/resources' });
    assert.equal(requests(ov, 'GET /api/v1/fs/ls').at(-1).query.output, 'original');
  });

  it('preserves pagination offset and limit when L0/L1 summary fallback degrades to L2 on multi-page files', async (t) => {
    const ov = await fakeOV(t);
    const tools = client(ov, {}, { user: 'owner' });
    const longUri = 'viking://user/owner/resources/long-doc.md';
    const content = Array.from({ length: 450 }, (_, idx) => `line-${idx}: payload`).join('\n');
    ov.state.files.set(longUri, content);

    // Page 1 via level="l1" falls back to L2 lines 0..199 and hints level="l2" + offset=200.
    const page1 = await tools.read({ uri: longUri, level: 'l1' });
    assert.equal(page1.data.degraded, true);
    assert.equal(page1.data.requested_level, 'l1');
    assert.equal(page1.data.level, 'l2');
    assert.equal(page1.data.offset, 0);
    assert.equal(page1.data.lines, 200);
    assert.equal(page1.data.next_offset, 200);
    assert.match(page1.text, /continue with level="l2" and offset=200/);
    assert.match(page1.text, /line-0: payload/);
    assert.match(page1.text, /line-199: payload/);
    assert.doesNotMatch(page1.text, /line-200: payload/);

    // Continuing with level="l1" and offset=200 advances to lines 200..399 (never repeats page 1).
    const page2 = await tools.read({ uri: longUri, level: 'l1', offset: 200 });
    assert.equal(page2.data.degraded, true);
    assert.equal(page2.data.offset, 200);
    assert.equal(page2.data.lines, 200);
    assert.equal(page2.data.next_offset, 400);
    assert.match(page2.text, /fell back to L2 at offset=200; continue with level="l2" and offset=400/);
    assert.match(page2.text, /line-200: payload/);
    assert.match(page2.text, /line-399: payload/);
    assert.doesNotMatch(page2.text, /line-0: payload/);

    // Continuing with level="l1" and offset=400 reaches the final 50 lines with next_offset=null.
    const page3 = await tools.read({ uri: longUri, level: 'l1', offset: 400 });
    assert.equal(page3.data.degraded, true);
    assert.equal(page3.data.offset, 400);
    assert.equal(page3.data.lines, 50);
    assert.equal(page3.data.next_offset, null);
    assert.match(page3.text, /line-400: payload/);
    assert.match(page3.text, /line-449: payload/);

    // Custom limit > 200 and non-zero offset are preserved on level="l0" fallback as well.
    const custom = await tools.read({ uri: longUri, level: 'l0', offset: 150, limit: 250 });
    assert.equal(custom.data.degraded, true);
    assert.equal(custom.data.requested_level, 'l0');
    assert.equal(custom.data.offset, 150);
    assert.equal(custom.data.lines, 250);
    assert.equal(custom.data.next_offset, 400);
    assert.match(custom.text, /line-150: payload/);
    assert.match(custom.text, /line-399: payload/);

    // Switching to level="l2" as hinted skips /fs/stat and /content/overview completely.
    const beforeL2 = ov.state.requests.length;
    const directL2 = await tools.read({ uri: longUri, level: 'l2', offset: 200, limit: 200 });
    assert.equal(directL2.data.offset, 200);
    assert.equal(directL2.data.next_offset, 400);
    assert.deepEqual(ov.state.requests.slice(beforeL2).map((r) => r.route), ['GET /api/v1/content/read']);
  });

  it('preserves root-relative glob depth and segment semantics when fanning out across subtrees', async (t) => {
    // Pure projection unit checks across representative glob patterns.
    assert.deepEqual(projectGlobPatternsForSubtree('*/deploy-*.yaml', 'resources'), ['deploy-*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('*/deploy-*.yaml', 'memories'), ['deploy-*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('*/*/deploy-*.yaml', 'resources'), ['*/deploy-*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('**/deploy-*.yaml', 'resources'), ['**/deploy-*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('**/resources/*.yaml', 'resources'), ['**/resources/*.yaml', '*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('**/resources/*.yaml', 'memories'), ['**/resources/*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('**/*/*.yaml', 'resources'), ['**/*/*.yaml', '*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('resources/deploy/*.yaml', 'resources'), ['deploy/*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('resources/deploy/*.yaml', 'memories'), []);
    assert.deepEqual(projectGlobPatternsForSubtree('r*/deploy-*.yaml', 'resources'), ['deploy-*.yaml']);
    assert.deepEqual(projectGlobPatternsForSubtree('r*/deploy-*.yaml', 'skills'), []);
    assert.deepEqual(projectGlobPatternsForSubtree('{memories,resources}/*.md', 'memories'), ['*.md']);
    assert.deepEqual(projectGlobPatternsForSubtree('{memories,resources}/*.md', 'skills'), []);
    assert.deepEqual(projectGlobPatternsForSubtree('sessions/*.jsonl', 'resources'), []);
    assert.deepEqual(projectGlobPatternsForSubtree('*.yaml', 'resources'), []);
    assert.deepEqual(projectGlobPatternsForSubtree('**/**/deploy-*.yaml', 'resources'), ['**/deploy-*.yaml']);

    const ov = await fakeOV(t);
    const tools = client(ov, {}, { user: 'owner' });
    // Root-level file via fs/ls listing
    ov.state.files.set('viking://user/owner/SOUL.md', 'You are calm.\n');
    ov.state.listings.set('viking://user/owner', {
      entries: [
        { name: 'SOUL.md', isDir: false, uri: 'viking://user/owner/SOUL.md' },
        { name: 'memories', isDir: true, uri: 'viking://user/owner/memories' },
        { name: 'resources', isDir: true, uri: 'viking://user/owner/resources' },
        { name: 'sessions', isDir: true, uri: 'viking://user/owner/sessions' },
      ],
      has_more: false,
    });
    // Depth 1 under user root (direct children of resources/memories) and shared viking://resources
    ov.state.files.set('viking://user/owner/resources/deploy-root-level.yaml', 'depth: 1\n');
    ov.state.files.set('viking://user/owner/memories/deploy-mem-level.yaml', 'depth: 1\n');
    ov.state.files.set('viking://resources/deploy-shared-level.yaml', 'depth: 1 shared\n');
    // Depth 2 under user root and shared viking://resources
    ov.state.files.set('viking://user/owner/resources/deploy/deploy-nested.yaml', 'depth: 2\n');
    ov.state.files.set('viking://resources/shared/deploy-shared-nested.yaml', 'depth: 2 shared\n');
    // Depth 3 under user root + nested directory named "resources"
    ov.state.files.set('viking://user/owner/resources/deploy/sub/deploy-deep.yaml', 'depth: 3\n');
    ov.state.files.set('viking://user/owner/resources/nested/resources/inner.yaml', 'nested resources\n');
    // Excluded sessions files at depth 1 and 2
    ov.state.files.set('viking://user/owner/sessions/deploy-session.yaml', 'blocked\n');
    ov.state.files.set('viking://user/owner/sessions/s1/deploy-session-2.yaml', 'blocked\n');

    // "*/deploy-*.yaml" under viking://~/ matches ONLY depth-1 files (no miss on depth-1, no false positive on depth-2/3).
    const depth1Own = await tools.search({ query: '*/deploy-*.yaml', search_type: 'glob', target_uri: 'viking://~/' });
    assert.deepEqual(depth1Own.data.matches.sort(), [
      'viking://user/owner/memories/deploy-mem-level.yaml',
      'viking://user/owner/resources/deploy-root-level.yaml',
    ]);

    // Default scope "*/deploy-*.yaml" also includes depth-1 shared viking://resources file, never depth-2 nested files.
    const depth1Default = await tools.search({ query: '*/deploy-*.yaml', search_type: 'glob' });
    assert.deepEqual(depth1Default.data.matches.sort(), [
      'viking://resources/deploy-shared-level.yaml',
      'viking://user/owner/memories/deploy-mem-level.yaml',
      'viking://user/owner/resources/deploy-root-level.yaml',
    ]);

    // "*/*/deploy-*.yaml" under viking://~/ matches ONLY depth-2 files (not depth-1, not depth-3).
    const depth2Own = await tools.search({ query: '*/*/deploy-*.yaml', search_type: 'glob', target_uri: 'viking://~/' });
    assert.deepEqual(depth2Own.data.matches, ['viking://user/owner/resources/deploy/deploy-nested.yaml']);

    // "**/resources/*.yaml" under viking://~/ matches both 0-segment (**="") and deeper nested resources/ dirs.
    const starStarResources = await tools.search({ query: '**/resources/*.yaml', search_type: 'glob', target_uri: 'viking://~/' });
    assert.deepEqual(starStarResources.data.matches.sort(), [
      'viking://user/owner/resources/deploy-root-level.yaml',
      'viking://user/owner/resources/nested/resources/inner.yaml',
    ]);

    // Single-segment root pattern "*.md" under viking://~/ matches only direct user root files (not nested subtree files).
    ov.state.files.set('viking://user/owner/resources/nested-doc.md', '# nested\n');
    const directRoot = await tools.search({ query: '*.md', search_type: 'glob', target_uri: 'viking://~/' });
    assert.deepEqual(directRoot.data.matches, ['viking://user/owner/SOUL.md']);

    // Pattern targeting blocked subtree ("sessions/*.yaml") under viking://~/ sends 0 glob calls and returns empty.
    const beforeBlocked = requests(ov, 'POST /api/v1/search/glob').length;
    const blockedSubtree = await tools.search({ query: 'sessions/*.yaml', search_type: 'glob', target_uri: 'viking://~/' });
    assert.deepEqual(blockedSubtree.data.matches, []);
    assert.equal(requests(ov, 'POST /api/v1/search/glob').length, beforeBlocked);

    // context_type="resource" keeps pattern relative to resources/ (no extra root segment peeled).
    const resScope = await tools.search({ query: 'deploy-*.yaml', search_type: 'glob', context_type: 'resource' });
    assert.deepEqual(resScope.data.matches.sort(), [
      'viking://resources/deploy-shared-level.yaml',
      'viking://user/owner/resources/deploy-root-level.yaml',
    ]);
  });

  it('maps an explicit keyword capability failure and keeps unrelated failures distinct', async () => {
    const message = 'Keyword search is not supported by the configured vector backend, or full-text indexing is not enabled for the content field.';
    const response = { error: { code: 'INVALID_ARGUMENT', message } };
    const ov = client({ url:'http://ov.test' }, { fetch:async () => Response.json(response, { status:400 }) });
    await assert.rejects(() => ov.search({ query:'x', search_type:'keywords' }),
      (e) => e.code === 'openviking_keywords_unavailable'
        && e.message.includes(' For semantic matches use openviking_find.')
        && e.message.includes('search_type="grep"'));
    await assert.rejects(() => ov.find({ query:'x' }), { code:'openviking_invalid_input' });
    response.error.message = 'Different reason: ' + message;
    await assert.rejects(() => ov.search({ query:'x', search_type:'keywords' }),
      (e) => e.code === 'openviking_invalid_input' && e.message.includes('Different reason: '));
  });

  it('passes new OV codes and messages through without details, headers or credentials', async () => {
    const error = { code:'FUTURE_CODE', message:'Invalid mode test-key Bearer secret123\n    at private',
      details:{input:'private'} };
    const ov = client({url:'http://ov.test'}, {fetch:async () => Response.json({error},
      {status:400, headers:{'X-Trace':'private'}})});
    await assert.rejects(ov.find({query:'private'}), {
      code:'openviking_invalid_input',
      message:'OpenViking request failed (HTTP 400): FUTURE_CODE: Invalid mode [REDACTED] Bearer [REDACTED]',
    });
  });

  it('never echoes unstructured errors or validation payloads', async () => {
    for (const body of ['private input', JSON.stringify({detail:[{input:'private'}]}), JSON.stringify({error:{message:{input:'private'}}})]) {
      const ov = client({url:'http://ov.test'}, {fetch:async () => new Response(body,{status:422})});
      await assert.rejects(ov.find({query:'x'}), {
        code:'openviking_invalid_input', message:'OpenViking request failed (HTTP 422)',
      });
    }
  });

  it('identifies a blocked OV port on preference lookup without attempting a write', async () => {
    const methods = [];
    const ov = client({ url: 'http://127.0.0.1:9' }, { fetch(url, init) {
      methods.push(init.method);
      return fetch(url, init);
    } });
    await assert.rejects(ov.setPreference({ person: { owner: true }, topic: 'frequency', text: 'private' }), error => {
      assert.equal(error.code, 'openviking_unavailable');
      assert.match(error.message, /bad port/);
      assert.doesNotMatch(error.message, /127\.0\.0\.1|test-key|private/);
      return true;
    });
    assert.deepEqual(methods, ['GET']);
  });

  it('reports network codes without exposing hostnames, addresses or ports', async () => {
    for (const [code, message, expected = code] of [
      ['ENOTFOUND', 'getaddrinfo ENOTFOUND ov.internal'],
      ['ECONNREFUSED', 'connect ECONNREFUSED 127.0.0.1:59999'],
      ['UND_ERR_CONNECT_TIMEOUT', 'Connect Timeout Error (attempted address: ov.internal:443)'],
      ['NEW_CODE', 'private transport details'],
      [undefined, 'connect failed at [::1]:59999', 'connection failed'],
      ['ECONNREFUSED 127.0.0.1:59999', 'connect failed', 'connection failed'],
    ]) {
      const ov = client({ url: 'http://ov.test' }, { fetch() {
        const cause = Object.assign(new Error(message), { code });
        throw new TypeError('fetch failed', { cause });
      } });
      await assert.rejects(ov.find({ query: 'x' }), {
        code: 'openviking_unavailable', message: `OpenViking request failed (network): ${expected}`,
      });
    }
  });

  it('reports a Skill file download that failed in transport by its cause, and a refused one by its status', async (t) => {
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ov-download-failure-'));
    t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
    const root = 'viking://user/owner/skills/report';
    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:6666'), { code: 'ECONNREFUSED' });
    for (const [download, code, message] of [
      [() => { throw new TypeError('fetch failed', { cause: new Error('bad port') }); }, 'openviking_unavailable', '(network): bad port'],
      [() => { throw new TypeError('fetch failed', { cause: refused }); }, 'openviking_unavailable', '(network): ECONNREFUSED'],
      [hangingFetch(), 'openviking_unavailable', '(network): timed out'],
      [async () => Response.json({ status: 'error', error: { code: 'NOT_FOUND', message: 'private body' } }, { status: 404 }),
        'openviking_not_found', '(HTTP 404)'],
    ]) {
      const tools = new OVToolClient({
        configPath: configFile({ url: 'http://ov.test' }), timeoutMs: 100,
        fetch: async (url, init) => (String(url).includes('/api/v1/content/download') ? download(url, init)
          : Response.json({ status: 'ok', result: { root_uri: root, files: [{ path: 'SKILL.md', uri: `${root}/SKILL.md`,
            sha256: 'b6ce788d9786917c9d19adaa0d904213365607c7f683d7277f508dcf142b4cc2' }] } })),
      });
      await assert.rejects(tools.download({ skill: 'report', workspace }), { code, message: `OpenViking request failed ${message}` });
    }
  });

  it('keeps the OV service code without echoing the source URL in its message or details', async () => {
    const source = 'https://ov.test/file?signature=private';
    const error = { code: 'UNAVAILABLE', message: `Source URL returned HTTP 503: ${source}`, details: { source } };
    const ov = client({ url: 'http://ov.test' }, { fetch: async () => Response.json({ error }, { status: 503 }) });
    await assert.rejects(ov.addResource({ url: source }), {
      code: 'openviking_unavailable', message: 'OpenViking request failed (HTTP 503): UNAVAILABLE: Source URL returned HTTP 503: [URL]',
    });
  });

  it('maps every failure to one code without leaking the URL, the key or the body', async (t) => {
    const ov = await fakeOV(t);
    const codes = [[400, 'openviking_invalid_input'], [401, 'openviking_unauthorized'], [403, 'openviking_forbidden'],
      [408, 'openviking_unavailable'], [429, 'openviking_unavailable'],
      [500, 'openviking_unavailable'], [503, 'openviking_unavailable']];
    for (const [status, code] of codes) {
      ov.state.errors.set('POST /api/v1/search/find', status);
      await assert.rejects(() => client(ov).find({ query: 'x' }), (error) => {
        assert.equal(error.code, code);
        if (status >= 408) assert.ok(error.message.includes(`HTTP ${status}`));
        assert.ok(!error.message.includes(ov.url), 'message must not contain the URL');
        assert.ok(!error.message.includes('test-key'), 'message must not contain the key');
        assert.equal(error.message, `OpenViking request failed (HTTP ${status}): injected ${status}`);
        return true;
      });
    }
    ov.state.errors.set('GET /api/v1/content/read', 404);
    await assert.rejects(() => client(ov).read({ uri: 'viking://user/u/gone.md' }),
      (error) => error.code === 'openviking_not_found');

    const hanging = client(ov, { fetch: hangingFetch(), timeoutMs: 60 });
    await assert.rejects(() => hanging.find({ query: 'x' }), (error) => {
      assert.equal(error.code, 'openviking_unavailable');
      assert.match(error.message, /timed out/);
      return true;
    });
  });
});
