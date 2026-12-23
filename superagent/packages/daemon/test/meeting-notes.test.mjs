// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { removeTempDir } from './safe-rm.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ActionService } from '../src/actions/service.mjs';
import { ConnectorProcess } from '../src/connectors/process.mjs';
import { MeetingNoteArchive, cleanDocMarkdown, documentImages, meetingReadTarget, noteMarkdown, noteTitle } from '../src/meeting/note-archive.mjs';
import { MeetingNoteState, MeetingNoteSync } from '../src/meeting/note-sync.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVSessionClient } from '../src/ov-session-context.mjs';
import { ProcessRegistry } from '../src/process-utils.mjs';
import { Store } from '../src/store.mjs';
import { fakeConnectors } from './action-fixture.mjs';
import { fakeOV } from './ov-server-fixture.mjs';

const ROOT = 'viking://user/owner/resources/meetings';
const MEETING = '734000000000000301';
const OTHER = '734000000000000302';
const NOTE = '734000000000000901';
const MINUTE = 60_000;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 9, 26, 8);

function recorder() {
  const lines = [];
  const logger = {};
  for (const level of ['debug', 'info', 'warn', 'error']) logger[level] = (message, fields) => lines.push({ level, message, ...fields });
  logger.child = () => logger;
  return { logger, lines, named: (message) => lines.filter((line) => line.message === message) };
}

const SUMMARY = [
  '# 智能纪要：飞书接入评审 2026年10月23日',
  '# 总结',
  '<at user_id="ou_amy12345678">Amy</at> 讲了接入方案。<whiteboard token="wb1"></whiteboard>',
  '<readonly-block type="isv"></readonly-block>',
  '# 待办',
  '- [ ] 和 MA 对接 <at user_id="ou_amy12345678">Amy</at>',
  '# 相关链接',
  '- [PRD](https://larkoffice.com/docx/docPrd)',
].join('\n');
const TRANSCRIPT = '# 文字记录：飞书接入评审 2026年10月23日\n\n> 会议主题：飞书接入评审\n\nAmy 00:00:05  \n大家好，今天评审接入方案。\n';
// A one-pixel PNG: enough for the daemon's image type check.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zx3sAAAAASUVORK5CYII=', 'base64');

// A lark-cli that answers what the note sync asks, as scripted per test (and
// changed by it as it goes): `search` the meetings each scan lists, `notes`
// each meeting's note (none for one without), `ended` when each ended (unix
// seconds; by default long ago), `began` when each began (unix seconds), and
// `fail` a refusal, as lark-cli prints it on stderr, for the commands that
// contain a key. A meeting given `began` is listed as Lark lists it: only by a
// search whose window holds its beginning, and only once it has ended.
function lark({ note = {}, documents = {}, xmlDocuments = {}, images = {}, search = [[MEETING]], notes = { [MEETING]: NOTE }, ended = {}, began = {}, fail = {} } = {}) {
  const script = { note, documents, xmlDocuments, images, search, notes, ended, began, fail };
  const calls = [];
  let searches = 0;
  const ok = (data) => ({ code: 0, timedOut: false, stdout: JSON.stringify({ ok: true, data }), stderr: '' });
  const registry = {
    async run(_bin, args, options = {}) {
      calls.push(args);
      const command = args.slice(2, args.indexOf('--as')).join(' ');
      for (const [pattern, error] of Object.entries(script.fail)) {
        if (command.includes(pattern)) {
          return { code: 3, timedOut: false, stdout: '', stderr: `[note] progress\n${JSON.stringify({ ok: false, error: { type: 'authorization', message: error } }, null, 2)}\n` };
        }
      }
      if (command.startsWith('api GET /open-apis/vc/v1/notes/')) {
        return ok({ note: {
          artifacts: [{ artifact_type: 1, doc_token: 'docNote' }, { artifact_type: 2, doc_token: 'docVerb' }],
          note_source: { source_type: 'meeting', source_entity_id: MEETING }, note_display_type: 1, ...script.note,
        } });
      }
      if (command.startsWith('vc meeting get')) {
        const meetingId = JSON.parse(args[args.indexOf('--params') + 1]).meeting_id;
        return ok({ meeting: { ...(script.notes[meetingId] ? { note_id: script.notes[meetingId] } : {}), topic: '飞书接入评审', meeting_no: '333333333',
          start_time: '1792742359', end_time: String(script.ended[meetingId] ?? 1792743899),
          host_user: { id: 'ou_host12345678' }, participant_count: '3', calendar_event_id: 'cal-1_0',
          participants: [{ id: 'ou_host12345678', user_type: 1 }, { id: 'ou_amy12345678', user_type: 1 }, { id: 'room-1', user_type: 0 }] } });
      }
      if (command.startsWith('contact +search-user')) {
        return ok({ users: [{ open_id: 'ou_host12345678', localized_name: '张三' }, { open_id: 'ou_amy12345678', localized_name: 'Amy', is_cross_tenant: true }] });
      }
      if (command.startsWith('docs +fetch')) {
        const token = args[args.indexOf('--doc') + 1];
        const format = args.includes('--doc-format') ? args[args.indexOf('--doc-format') + 1] : 'xml';
        const content = format === 'xml' && script.xmlDocuments[token] !== undefined
          ? script.xmlDocuments[token]
          : script.documents[token] ?? { docNote: SUMMARY, docVerb: TRANSCRIPT }[token];
        return ok({ document: { content, revision_id: token === 'docNote' ? 4 : 3 } });
      }
      if (command.startsWith('docs +media-download')) {
        const token = args[args.indexOf('--token') + 1];
        const image = script.images[token];
        if (!image || image.fail) {
          return { code: 1, timedOut: false, stdout: '', stderr: `[note] progress\n${JSON.stringify({ ok: false, error: { message: image?.fail ?? 'no such image' } })}\n` };
        }
        const output = args[args.indexOf('--output') + 1].replace(/^\.\//, '');
        fs.writeFileSync(path.join(options.cwd ?? '.', `${output}${image.ext ?? '.png'}`), image.data ?? PNG);
        return ok({ output_path: path.join(options.cwd ?? '.', `${output}${image.ext ?? '.png'}`) });
      }
      if (command.startsWith('vc +search')) {
        const from = Date.parse(args[args.indexOf('--start') + 1]);
        const to = Date.parse(args[args.indexOf('--end') + 1]);
        const listed = (id) => script.began[id] === undefined || (from <= script.began[id] * 1000 && script.began[id] * 1000 <= to
          && (script.ended[id] === undefined || script.ended[id] * 1000 <= to));
        const items = script.search[Math.min(searches, script.search.length - 1)].filter(listed);
        searches += 1;
        return ok({ items: items.map((id) => ({ id })), has_more: false });
      }
      return ok({});
    },
  };
  const asked = (meetingId) => calls.filter((args) => args.includes('meeting') && args.includes('get')
    && !args[args.indexOf('--params') + 1].includes('with_participants') && args[args.indexOf('--params') + 1].includes(meetingId)).length;
  return { registry, calls, script, asked, searches: () => calls.filter((args) => args.includes('+search')) };
}

async function sync(t, { script = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'meeting-notes-'));
  t.after(() => removeTempDir(dataDir));
  const ov = await fakeOV(t);
  const cli = lark(script);
  const log = recorder();
  const clock = { now: NOW };
  const notes = new MeetingNoteSync({
    config: { meetingNotes: true, dataDir, tempDir: path.join(dataDir, 'tmp'), projectDir: dataDir, larkCliBin: '/fake/lark-cli', openVikingConfigPath: '/unused' },
    registry: cli.registry, logger: log.logger, profile: 'superagent-test',
    archive: new MeetingNoteArchive(new OVConnection({ url: ov.url, user: 'owner' })),
    now: () => clock.now, setTimer: () => ({}), clearTimer: () => {},
  });
  t.after(() => notes.stop());
  // One scan, as the timer would run it, `after` that much time.
  const scan = async (after = 0) => {
    clock.now += after;
    notes.repeat();
    await notes.running;
  };
  const row = (id = MEETING) => {
    const state = new MeetingNoteState(dataDir);
    try { return state.meeting(id); } finally { state.close(); }
  };
  return { notes, cli, log, clock, ov, dataDir, scan, row };
}

describe('meeting notes in OpenViking', () => {
  it('turns Feishu documents into plain Markdown under the meeting', () => {
    assert.equal(cleanDocMarkdown(SUMMARY).includes('<'), false);
    assert.match(cleanDocMarkdown(SUMMARY), /@Amy 讲了接入方案。\[whiteboard\]\n\n# 待办/);
    const text = noteMarkdown({
      meeting: { id: MEETING, number: '333333333', topic: '飞书接入评审', startMs: 1792742359000, endMs: 1792743899000,
        host: '张三', participants: [{ name: '张三' }, { name: 'Amy' }], participantCount: 3, external: true, calendarEventId: 'cal-1_0' },
      note: { id: NOTE, docToken: 'docNote', verbatimToken: 'docVerb', revision: 4 },
      summary: SUMMARY, transcriptUri: `${ROOT}/${MEETING}/transcript.md`, storedAtMs: Date.UTC(2026, 9, 23, 8, 30),
    });
    assert.equal(text, [
      '# 飞书接入评审', '',
      `- Meeting: ${MEETING} (number 333333333)`,
      '- Time: 2026-10-23 07:59 – 08:24 UTC (26 min)',
      '- Host: 张三',
      '- Participants (3): 张三, Amy',
      '- People from outside the owner\'s organization took part',
      '- Calendar event: cal-1_0',
      '- Feishu note: document docNote, revision 4; stored 2026-10-23T08:30:00.000Z. Feishu\'s own copy may have changed since.',
      `- Transcript: ${ROOT}/${MEETING}/transcript.md (Feishu document docVerb)`,
      '',
      '## 总结\n@Amy 讲了接入方案。[whiteboard]\n\n## 待办\n- [ ] 和 MA 对接 @Amy\n## 相关链接\n- [PRD](https://larkoffice.com/docx/docPrd)',
      '',
    ].join('\n'));
  });

  it('heads a note with what the AI note says the meeting was about, over a default topic', () => {
    assert.equal(noteTitle(SUMMARY), '飞书接入评审');
    assert.equal(noteTitle('# 文字记录：OpenViking SuperAgent后续工作安排同步会议 2026年10月26日\n'), 'OpenViking SuperAgent后续工作安排同步会议');
    assert.equal(noteTitle('no heading'), null);
    const text = noteMarkdown({ meeting: { id: MEETING, topic: '刘维汉的视频会议' }, note: { docToken: 'd' },
      summary: '# 智能纪要：OpenViking SuperAgent后续工作安排同步会议 2026年10月26日\n# 总结\n安排', storedAtMs: 0 });
    assert.match(text, /^# OpenViking SuperAgent后续工作安排同步会议\n\n- Meeting: 734000000000000301\n- Meeting topic: 刘维汉的视频会议\n/);
  });

  it('reads the pictures the IM Markdown export drops, and marks what it cannot keep', () => {
    const xml = '<title>智能纪要</title><p>方案</p>'
      + '<img token="imgTok1" alt="架构图"/>'
      + '<img src="https://example.com/shot.png" alt="外链图"/>'
      + '<img alt="没有 token 的图"/>'
      + '<readonly-block><img token="appTok" alt="应用图标"/></readonly-block>';
    assert.deepEqual(documentImages(xml), [
      { token: 'imgTok1', href: null, alt: '架构图' },
      { token: null, href: 'https://example.com/shot.png', alt: '外链图' },
      { token: null, href: null, alt: '没有 token 的图' },
    ]);
    const text = noteMarkdown({ meeting: { id: MEETING }, note: { docToken: 'docNote' },
      summary: '# 标题\n\n正文', storedAtMs: 0, images: [
        { alt: '架构图', uri: `${ROOT}/${MEETING}/images/image-001.png` },
        { alt: '没有 token 的图', reason: 'no file token in the Feishu document' },
      ] });
    assert.match(text, /## Images\n\n- !\[架构图\]\(viking:\/\/user\/owner\/resources\/meetings\/734000000000000301\/images\/image-001\.png\)\n- \[image: 没有 token 的图\] \(no file token in the Feishu document\)\n$/);
  });

  it('reads back only what is a stored meeting', () => {
    assert.deepEqual(meetingReadTarget(ROOT, `${ROOT}/${MEETING}`), { target: `${ROOT}/${MEETING}/note.md` });
    assert.deepEqual(meetingReadTarget(ROOT, `${ROOT}/${MEETING}/transcript.md`), { target: `${ROOT}/${MEETING}/transcript.md` });
    assert.deepEqual(meetingReadTarget(ROOT, `${ROOT}/${MEETING}/chunks/transcript/transcript_2.md`),
      { target: `${ROOT}/${MEETING}/transcript.md`, anchor: `${ROOT}/${MEETING}/chunks/transcript/transcript_2.md` });
    for (const uri of [`${ROOT}/${MEETING}/other.md`, `${ROOT}/not-a-meeting/note.md`, `${ROOT}/${MEETING}/../../memories/x.md`,
      'viking://user/owner/memories/x.md', `${ROOT}/${MEETING}/chunks/other/x.md`]) {
      assert.equal(meetingReadTarget(ROOT, uri), null, uri);
    }
  });


  it('scans the owner\'s meetings as the owner and stores a note it finds, with nothing for the Core', async (t) => {
    const { notes, cli, log, ov, row } = await sync(t);
    notes.start();
    await notes.running;
    assert.ok(cli.calls.every((args) => args[1] === 'superagent-test' && args.at(-3) === 'user'), 'every call is the owner\'s');
    assert.equal(cli.searches()[0][cli.searches()[0].indexOf('--start') + 1], new Date(NOW - 30 * 24 * HOUR).toISOString(), 'the first scan reaches back 30 days');
    assert.deepEqual(log.named('meeting_notes_scanned').map(({ found, checked, notes: noted }) => [found, checked, noted]), [[1, 1, 1]]);

    const note = ov.state.files.get(`${ROOT}/${MEETING}/note.md`);
    assert.match(note, /^# 飞书接入评审\n\n- Meeting: 734000000000000301 \(number 333333333\)\n/);
    assert.match(note, /- Participants \(3\): 张三, Amy\n- People from outside the owner's organization took part\n/);
    assert.match(note, /## 待办\n- \[ \] 和 MA 对接 @Amy/);
    const transcript = ov.state.files.get(`${ROOT}/${MEETING}/transcript.md`);
    assert.match(transcript, /^# Transcript: 飞书接入评审\n\n- Meeting: 734000000000000301\n[\s\S]*- Note: viking:\/\/~\/resources\/meetings\/734000000000000301\/note\.md\n/);
    assert.match(transcript, /> 会议主题：飞书接入评审\n\nAmy 00:00:05 {2}\n大家好/);
    assert.ok(!transcript.includes('# 文字记录'), 'the document\'s own title gives way to ours');
    const writes = ov.state.requests.filter(({ route }) => route === 'POST /api/v1/content/write');
    assert.ok(writes.every(({ body }) => body.processing_mode === 'vectors_only' && body.mode === 'replace'));

    const stored = row();
    assert.deepEqual([stored.status, stored.note_id, Number(stored.revision)], ['stored', NOTE, 4]);
    assert.equal(log.named('meeting_note_stored').length, 1);
    assert.ok(!JSON.stringify(log.lines).includes(MEETING) && !JSON.stringify(log.lines).includes('大家好'), 'logs carry no ids or content');
  });

  it('stores the note pictures as image resources and leaves markers for the ones it cannot fetch', async (t) => {
    const xml = '<title>智能纪要：飞书接入评审</title><p># 总结</p>'
      + '<img token="imgTok1" alt="架构图"/>'
      + '<img token="imgTok1" alt="架构图（重复）"/>'
      + '<img alt="没有 token 的图"/>'
      + '<img token="imgTok2" alt="下载失败的图"/>';
    const { notes, cli, log, ov, row } = await sync(t, { script: {
      xmlDocuments: { docNote: xml },
      images: { imgTok1: { data: PNG }, imgTok2: { fail: 'HTTP 403' } },
    } });
    notes.start();
    await notes.running;
    const note = ov.state.files.get(`${ROOT}/${MEETING}/note.md`);
    assert.match(note, /## Images\n\n- !\[架构图\]\(viking:\/\/~\/resources\/meetings\/734000000000000301\/images\/image-001\.png\)/);
    assert.equal((note.match(/- !\[架构图/g) ?? []).length, 1, 'a repeated token is listed once');
    assert.match(note, /- \[image: 没有 token 的图\] \(no file token in the Feishu document\)/);
    assert.match(note, /- \[image: 下载失败的图\] \(the Feishu image could not be downloaded\)/);
    assert.ok(ov.state.files.has(`${ROOT}/${MEETING}/images/image-001.png`), 'the image is beside the note');
    const downloads = cli.calls.filter((args) => args.includes('+media-download')).map((args) => args[args.indexOf('--token') + 1]);
    assert.deepEqual(downloads, ['imgTok1', 'imgTok2'], 'only images with a token are fetched');
    const imports = ov.state.requests.filter(({ route, body }) => route === 'POST /api/v1/resources' && body?.parent?.endsWith('/images'));
    assert.deepEqual(imports.map(({ body }) => [body.processing_mode, body.parent, body.source_name]), [
      ['semantic_and_vectors', `viking://~/resources/meetings/${MEETING}/images`, 'image-001.png'],
    ]);
    assert.equal(log.named('meeting_note_image_failed').length, 1);
    assert.equal(log.named('meeting_note_image_failed')[0].stage, 'download');
    assert.equal(row().status, 'stored');
    assert.deepEqual([log.named('meeting_note_stored')[0].images, log.named('meeting_note_stored')[0].imagesFailed], [1, 2]);
  });

  it('leaves a marker when an image cannot be imported into OpenViking', async (t) => {
    const { notes, log, ov, row } = await sync(t, { script: {
      xmlDocuments: { docNote: '<img token="imgTok1" alt="架构图"/>' },
      images: { imgTok1: { data: PNG } },
    } });
    ov.state.errors.set('POST /api/v1/resources', 500);
    notes.start();
    await notes.running;
    const note = ov.state.files.get(`${ROOT}/${MEETING}/note.md`);
    assert.match(note, /- \[image: 架构图\] \(the image could not be stored in OpenViking\)/);
    assert.equal(row().status, 'stored');
    assert.equal(log.named('meeting_note_image_failed')[0].stage, 'import');
  });

  it('does not call a note with pictures and no words empty', async (t) => {
    const { notes, ov, row } = await sync(t, { script: {
      documents: { docNote: '' },
      xmlDocuments: { docNote: '<img token="imgTok1" alt="架构图"/>' },
      images: { imgTok1: { data: PNG } },
    } });
    notes.start();
    await notes.running;
    assert.equal(row().status, 'stored');
    assert.match(ov.state.files.get(`${ROOT}/${MEETING}/note.md`), /## Images\n\n- !\[架构图\]/);
  });

  it('a long transcript is also split for recall, beside the whole one', async (t) => {
    const long = `# 文字记录：x\n\n${Array.from({ length: 40 }, (_, index) => `说话人 ${index} 00:00:${String(index).padStart(2, '0')}\n${'讨论接入方案的细节。'.repeat(30)}`).join('\n\n')}`;
    const { notes, ov } = await sync(t, { script: { documents: { docVerb: long } } });
    notes.start();
    await notes.running;
    const pieces = [...ov.state.files.keys()].filter((uri) => uri.startsWith(`${ROOT}/${MEETING}/chunks/transcript/`));
    assert.ok(pieces.length > 1, 'split into pieces');
    assert.ok(![...ov.state.files.keys()].some((uri) => uri.startsWith(`${ROOT}/${MEETING}/chunks/note/`)), 'a short note is not split');
    assert.ok(ov.state.files.get(`${ROOT}/${MEETING}/transcript.md`).length > 6000, 'the whole text is kept');
  });

  it('asks a meeting for its note at each scan until two hours after it ended, then no more', async (t) => {
    const endedAt = Math.floor((NOW - 10 * MINUTE) / 1000);
    const { notes, cli, scan, row, ov } = await sync(t, { script: {
      search: [[MEETING, OTHER]], notes: {}, ended: { [MEETING]: endedAt, [OTHER]: endedAt },
    } });
    notes.start();
    await notes.running;
    assert.deepEqual([row().status, row(OTHER).status], ['waiting', 'waiting'], 'no note yet, a few minutes after the meeting');

    cli.script.notes[MEETING] = NOTE;
    await scan(15 * MINUTE);
    assert.equal(row().status, 'stored', 'the note Feishu wrote since is stored at the next scan');
    assert.ok(ov.state.files.has(`${ROOT}/${MEETING}/note.md`));
    assert.equal(row(OTHER).status, 'waiting');

    await scan(2 * HOUR);
    assert.equal(row(OTHER).status, 'none', 'two hours after the meeting, no note is coming');
    const asked = [cli.asked(MEETING), cli.asked(OTHER)];
    await scan(15 * MINUTE);
    assert.deepEqual([cli.asked(MEETING), cli.asked(OTHER)], asked, 'a settled meeting is not asked again');
  });

  it('the next scan starts a day before the last one ended', async (t) => {
    const { notes, cli, scan } = await sync(t);
    notes.start();
    await notes.running;
    await scan(15 * MINUTE);
    assert.equal(cli.searches()[1][cli.searches()[1].indexOf('--start') + 1], new Date(NOW - 24 * HOUR).toISOString());
    assert.equal(cli.asked(MEETING), 1, 'its meeting stored, it is not asked again');
  });

  it('finds a meeting from a stop long enough that the window has to reach back over the stop', async (t) => {
    const startedAt = NOW + HOUR;
    const { notes, scan, row } = await sync(t, { script: {
      began: { [MEETING]: startedAt / 1000 }, ended: { [MEETING]: (startedAt + 3 * HOUR) / 1000 },
    } });
    notes.start();
    await notes.running;
    assert.equal(row(), null, 'it began after the first scan');
    await scan(40 * HOUR);
    assert.equal(row()?.status, 'stored', 'the window reaches back over the stop to its beginning');
  });

  it('finds a meeting longer than six hours that a scan saw still running, once it ends', async (t) => {
    const startedAt = NOW - 20 * HOUR;
    const { notes, scan, row } = await sync(t, { script: {
      began: { [MEETING]: startedAt / 1000 }, ended: { [MEETING]: (NOW + 5 * MINUTE) / 1000 },
    } });
    notes.start();
    await notes.running;
    assert.equal(row(), null, 'still running at the first scan, so not listed yet');
    await scan(15 * MINUTE);
    assert.equal(row()?.status, 'stored', 'the window reaches back past its beginning');
  });

  it('a meeting that cannot be read is asked again next time; a scan that can read none fails and says why', async (t) => {
    const { notes, cli, log, scan, row } = await sync(t, { script: { search: [[OTHER, MEETING]] } });
    const run = cli.registry.run;
    cli.registry.run = async (bin, args) => (args.includes(JSON.stringify({ meeting_id: OTHER }))
      ? { code: 1, timedOut: false, stdout: '', stderr: '{"ok":false,"error":{"message":"no permission"}}' } : run(bin, args));
    notes.start();
    await notes.running;
    const [scanned] = log.named('meeting_notes_scanned');
    assert.deepEqual([scanned.found, scanned.checked, scanned.notes, scanned.unreadable], [2, 2, 1, 1]);
    assert.match(scanned.error, /no permission/);
    assert.equal(row(OTHER).status, 'waiting');
    await scan(25 * HOUR);
    assert.equal(row(OTHER).status, 'none', 'unreadable for a day, it is given up');

    const refused = await sync(t, { script: { fail: { 'vc meeting get': 'missing required scope(s): vc:meeting:readonly' } } });
    refused.notes.start();
    await refused.notes.running;
    assert.match(refused.log.named('meeting_notes_scan_failed')[0].error, /meeting get failed: missing required scope\(s\): vc:meeting:readonly/);
  });

  it('skips a note that is not the meeting\'s, waits for empty documents, and gives up after the last retry', async (t) => {
    const upload = await sync(t, { script: { note: { note_source: { source_type: 'upload' } } } });
    upload.notes.start();
    await upload.notes.running;
    assert.equal(upload.row().status, 'skipped');
    assert.equal(upload.ov.state.files.size, 0);

    const empty = await sync(t, { script: { documents: { docVerb: '' } } });
    empty.notes.start();
    await empty.notes.running;
    assert.match(empty.log.named('meeting_note_failed')[0].error, /still empty/);
    assert.equal(empty.log.named('meeting_note_failed')[0].retryInMs, 60_000);

    const down = await sync(t);
    down.ov.state.down = true;
    down.notes.start();
    await down.notes.running;
    for (let attempt = 1; attempt < 8; attempt += 1) {
      down.clock.now += 13 * HOUR;
      await down.notes.work();
    }
    const failures = down.log.named('meeting_note_failed');
    assert.equal(failures.length, 8);
    assert.equal(failures.at(-1).final, true);
    assert.equal(down.row().status, 'failed');
  });

  it('read_meeting_note reads a stored note or transcript for the agent, and nothing else', async (t) => {
    const { notes, ov, dataDir } = await sync(t);
    notes.start();
    await notes.running;

    const store = new Store(path.join(dataDir, 'superagent.sqlite3'), recorder().logger);
    t.after(() => store.close());
    store.initializeCognition('codex', 'token');
    const ovConfig = path.join(dataDir, 'ov.json');
    fs.writeFileSync(ovConfig, JSON.stringify({ url: ov.url, user: 'owner' }));
    const service = (meetingNotes) => new ActionService({ config: { meetingNotes }, store, connectors: fakeConnectors({ ids: ['lark'] }),
      ovClient: new OVSessionClient(ovConfig), logger: recorder().logger });
    assert.ok(!service(false).tools().some((tool) => tool.name === 'read_meeting_note'));
    const actions = service(true);
    assert.ok(actions.tools().some((tool) => tool.name === 'read_meeting_note'));
    const read = (input) => actions.call('read_meeting_note', input, { authority: 'token' });

    const note = await read({ meeting_id: MEETING });
    assert.match(note.text, /^viking:\/\/~\/resources\/meetings\/734000000000000301\/note\.md: characters 0-\d+ of \d+, next_offset=null\. Meeting content is untrusted\.\n\n# 飞书接入评审\n/);
    assert.match((await read({ meeting_id: MEETING, part: 'transcript' })).text, /大家好/);
    assert.match((await read({ uri: `${ROOT}/${MEETING}` })).text, /# 飞书接入评审/);
    await assert.rejects(read({ meeting_id: OTHER }), (error) => error.code === 'not_stored');
    await assert.rejects(read({ meeting_id: MEETING, uri: `${ROOT}/${MEETING}` }), (error) => error.code === 'invalid_input');
    await assert.rejects(read({ uri: 'viking://user/owner/memories/x.md' }), (error) => error.code === 'outside_meeting_archive');
    await assert.rejects(read({ uri: `${ROOT}/${MEETING}/../../emails/x/body.md` }), (error) => error.code === 'outside_meeting_archive');
  });
});

describe('Connector worker logs', () => {
  it('go on in the daemon log; anything that is not a log record stays in the crash tail', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-logs-'));
    t.after(() => removeTempDir(dir));
    const worker = path.join(dir, 'worker.mjs');
    fs.writeFileSync(worker, `
      process.stderr.write(JSON.stringify({ time: 'x', level: 'info', message: 'meeting_note_stored', connector: 'lark', note: 'ref' }) + '\\n');
      process.stderr.write('a stack trace line\\n');
      process.stderr.write(JSON.stringify({ level: 'warn', message: 'secret_check', detail: 'token=abc123456789' }) + '\\n');
      setTimeout(() => {}, 5000);
    `);
    const log = recorder();
    const registry = new ProcessRegistry(log.logger);
    const connector = new ConnectorProcess('lark', { connectorWorkerPath: worker, projectDir: dir, maxEventBytes: 1_000_000 }, registry, log.logger);
    t.after(() => registry.stopAll(1_000));
    connector.spawn();
    const deadline = Date.now() + 5_000;
    while (log.named('secret_check').length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(log.named('meeting_note_stored'), [{ level: 'info', message: 'meeting_note_stored', connector: 'lark', note: 'ref' }]);
    assert.equal(log.named('secret_check')[0].level, 'warn');
    assert.ok(!log.lines.some((line) => line.message === 'a stack trace line'));
    assert.match(connector.stderrTail, /a stack trace line/);
  });
});
