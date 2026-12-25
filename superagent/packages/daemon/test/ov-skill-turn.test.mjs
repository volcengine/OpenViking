import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deliveryItem, withTurnSkills } from '../src/runtime-input.mjs';
import { OVConnection } from '../src/ov-connection.mjs';
import { OVRecall } from '../src/ov-recall.mjs';
import { skillSummary } from '../src/ov-skills.mjs';
import { executeCommand, parseCommand, skillsCommandReply } from '../src/commands.mjs';
import { SessionLedger } from '../src/runtime/session-ledger.mjs';

test('SessionLedger.compose merges unique Skills across a batch and adds only unseen Skills on steer', () => {
  const ledger = new SessionLedger({
    runtime: 'codex',
    store: { cognitionJournalSeqForInbound: () => 0 },
    logger: { info() {}, warn() {} },
    epoch: 1,
    policyHash: 'hash',
  });
  const first = '<openviking_skills>\n- first: A viking://user/u/skills/first/SKILL.md\n</openviking_skills>';
  const later = '<openviking_skills>\n- first: A viking://user/u/skills/first/SKILL.md\n- later: B viking://user/u/skills/later/SKILL.md\n</openviking_skills>';
  const opened = ledger.compose([
    deliveryItem({ text: 'one', skills: first }),
    deliveryItem({ text: 'two', skills: first }),
  ], 0);
  assert.equal(opened.body, `one\ntwo\n${first}`);
  assert.deepEqual(opened.skillKeys, ['viking://user/u/skills/first/SKILL.md']);

  const seen = new Set(opened.skillKeys);
  const dupSteer = ledger.compose([deliveryItem({ text: 'dup', skills: first })], 0, { seenSkills: seen });
  assert.equal(dupSteer.body, 'dup');
  assert.deepEqual(dupSteer.skillKeys, []);

  const newGroupSteer = ledger.compose([deliveryItem({ text: 'group-b', skills: later })], 0, { seenSkills: seen });
  assert.equal(newGroupSteer.body, 'group-b\n<openviking_skills>\n- later: B viking://user/u/skills/later/SKILL.md\n</openviking_skills>');
  assert.deepEqual(newGroupSteer.skillKeys, ['viking://user/u/skills/later/SKILL.md']);

  const next = ledger.compose([deliveryItem({ text: 'next', skills: first })], 0);
  assert.equal(next.body, `next\n${first}`);
});

test('one Skill view survives batching and same-turn steering, then resets next turn', () => {
  const first = '<openviking_skills>\n- first\n</openviking_skills>';
  const later = '<openviking_skills>\n- later\n</openviking_skills>';
  const items = [{ text: 'input one', skills: first }, { text: 'input two', skills: first }];
  assert.equal(withTurnSkills(items), `input one\ninput two\n${first}`);
  assert.equal(withTurnSkills([{ text: 'input three', skills: first }], { seen: new Set(['- first']) }), 'input three');
  assert.equal(withTurnSkills([{ text: 'next turn', skills: later }]), `next turn\n${later}`);
  assert.equal(items[0].text, 'input one');
});

test('a turn that starts without Skills allows steered Skill views and deduplicates repeated Skills', () => {
  const ledger = new SessionLedger({
    runtime: 'codex',
    store: { cognitionJournalSeqForInbound: () => 0 },
    logger: { info() {}, warn() {} },
    epoch: 1,
    policyHash: 'hash',
  });
  const firstView = '<openviking_skills>\n- first-mid-turn: A viking://user/u/skills/first/SKILL.md\n</openviking_skills>';
  const secondView = '<openviking_skills>\n- second-mid-turn: B viking://user/u/skills/second/SKILL.md\n</openviking_skills>';
  const opened = ledger.compose([deliveryItem({ text: '好' })], 0);
  assert.equal(opened.body, '好');
  assert.equal(opened.hasSkills, false);
  const firstSteer = ledger.compose([deliveryItem({ text: 'later', skills: firstView })], 0, { seenSkills: new Set(opened.skillKeys) });
  assert.equal(firstSteer.body, `later\n${firstView}`);
  assert.equal(firstSteer.hasSkills, true);
  const repeatSteer = ledger.compose([deliveryItem({ text: 'again', skills: firstView })], 0, { seenSkills: new Set(firstSteer.skillKeys) });
  assert.equal(repeatSteer.body, 'again');
  assert.equal(repeatSteer.hasSkills, false);
  const secondSteer = ledger.compose([deliveryItem({ text: 'other-group', skills: secondView })], 0, { seenSkills: new Set(firstSteer.skillKeys) });
  assert.equal(secondSteer.body, `other-group\n${secondView}`);
  assert.equal(secondSteer.hasSkills, true);
});

test('Skill view assembly preserves inline and multiline tags quoted in authenticated user text', () => {
  const inline = '[chat=test event=input] explain <openviking_skills>example</openviking_skills> please';
  assert.equal(withTurnSkills([{ text: inline }]), inline);
  assert.equal(withTurnSkills([{ text: inline }], { seen: new Set(['- example']) }), inline);

  const multiline = '[chat=test event=input] debug:\n<openviking_skills>\n- quoted-skill\n</openviking_skills>';
  assert.equal(withTurnSkills([{ text: multiline }]), multiline);
  assert.equal(withTurnSkills([{ text: multiline }], { seen: new Set(['- quoted-skill']) }), multiline);
});

test('oversized chunked downloads stop reading at the byte limit', async () => {
  let reads = 0;
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      reads += 1;
      if (reads <= 10) controller.enqueue(new Uint8Array(8));
      else controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const connection = new OVConnection({ url: 'http://ov.test' }, {
    fetch: async () => new Response(stream),
  });
  await assert.rejects(() => connection.bytes('/download', { maxBytes: 10 }));
  assert.equal(cancelled, true);
  assert.equal(reads, 2);
});

test('OVConnection.bytes allows 0-byte files such as __init__.py or .gitkeep', async () => {
  const emptyStream = new OVConnection({ url: 'http://ov.test' }, {
    fetch: async () => new Response(new Uint8Array(0)),
  });
  assert.deepEqual(await emptyStream.bytes('/download'), Buffer.alloc(0));

  const nullBody = new OVConnection({ url: 'http://ov.test' }, {
    fetch: async () => new Response(null, { status: 200 }),
  });
  assert.deepEqual(await nullBody.bytes('/download'), Buffer.alloc(0));
});

test('/skills slash command is private-chat only and filters out /skills root dir', async () => {
  assert.deepEqual(parseCommand('/skills'), { name: 'skills', arg: '' });
  assert.deepEqual(parseCommand('/sk'), { name: 'skills', arg: '' });
  const empty = skillsCommandReply({ skills: [], recallEnabled: true });
  assert.equal(empty.ok, true);
  assert.match(empty.text, /未安装任何 OpenViking Skill（自动推送：已开启）/);
  assert.ok(empty.card);
  // Off (the default), the card does not read as if Skills went unused.
  assert.match(skillsCommandReply({ skills: [] }).text, /自动推送：关闭（查记忆时按需发现）/);
  assert.match(JSON.stringify(skillsCommandReply({ skills: [] }).card), /查记忆时按需发现/);

  const listed = skillsCommandReply({
    skills: [{ name: 'mars-tax-calculator', description: 'Calculate Mars tax', root_uri: 'viking://user/default/skills/mars-tax-calculator' }],
    recallEnabled: true,
  });
  assert.equal(listed.ok, true);
  assert.match(listed.text, /mars-tax-calculator/);
  assert.match(listed.text, /viking:\/\/user\/default\/skills\/mars-tax-calculator\/SKILL\.md/);

  const privateOutcome = await executeCommand(parseCommand('/skills'), { snapshot: async () => ({}) }, {
    publicView: false,
    skills: () => listed,
  });
  assert.equal(privateOutcome.ok, true);
  assert.match(privateOutcome.text, /mars-tax-calculator/);

  const groupOutcome = await executeCommand(parseCommand('/skills'), { snapshot: async () => ({}) }, {
    publicView: true,
    skills: () => listed,
  });
  assert.equal(groupOutcome.ok, false);
  assert.doesNotMatch(groupOutcome.text, /mars-tax-calculator/);

  const recall = new OVRecall({
    fetchImpl: async () => new Response(JSON.stringify({
      status: 'ok',
      result: {
        root_uri: 'viking://user/default/skills',
        skills: [
          { name: 'skills', root_uri: 'viking://user/default/skills', description: '' },
          ...Array.from({ length: 10 }, (_, index) => ({
            name: `skill-${String(index).padStart(2, '0')}`,
            root_uri: `viking://user/default/skills/skill-${String(index).padStart(2, '0')}`,
            description: `Skill ${index}`,
          })),
        ],
      },
    })),
    logger: { debug() {} },
  });
  recall.connectionValue = new OVConnection({ url: 'http://ov.test' }, { fetch: recall.fetchImpl });
  const result = await recall.listSkills();
  assert.equal(result.skills.length, 10, '/skills list must not truncate at the 8-item recall limit');
  assert.equal(result.skills[0].name, 'skill-00');
  assert.equal(result.skills[9].name, 'skill-09');
  const summary = skillSummary([
    { name: 'skills', root_uri: 'viking://user/default/skills', description: '' },
    { name: 'mars-tax-calculator', root_uri: 'viking://user/default/skills/mars-tax-calculator', description: 'Calc' },
  ]);
  assert.doesNotMatch(summary, /- skills:/);
  assert.match(summary, /<openviking_skills>/);

  let skillFindCalls = 0;
  const scoped = new OVRecall({
    fetchImpl: async (url) => {
      if (String(url).includes('/api/v1/skills/find')) skillFindCalls += 1;
      return new Response(JSON.stringify({ status: 'ok', result: { skills: [] } }));
    },
    logger: { debug() {} },
  });
  scoped.connectionValue = new OVConnection({ url: 'http://ov.test' }, { fetch: scoped.fetchImpl });
  const skipped = await scoped.forEventResult({ eventId: 'e1', content: 'THUMBSUP' }, { owner: true, skills: false });
  assert.equal(skipped.skills, '');
  const short = await scoped.forEventResult({ eventId: 'e2', content: '好' }, { owner: true, skills: true });
  assert.equal(short.skills, '');
  assert.equal(skillFindCalls, 0);
});
