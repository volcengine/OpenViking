import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const output = process.env.OV_UI_TEST_HOOKS;
const { prepareWikiManualConflictSave } = await import(
  pathToFileURL(join(output, 'wiki-manual-conflict-save.js'))
);
const { parseWikiFileConflicts } = await import(
  pathToFileURL(join(output, 'wiki-conflicts.js'))
);
const first = {
  match_text: 'Original claim.',
  problem_description: 'Claim differs',
  reason: 'Sources disagree',
  severity: 'medium',
  state: 'unfixed',
  begin_time: 100,
  fix_time: null,
  fix_plan: '',
  resolution_basis: '',
};
const second = { ...first, match_text: 'Another claim.' };
const marker = '<!-- CONFLICTS_CONTENT';
const baseline = `Original claim.\nAnother claim.\n${marker}\n${JSON.stringify(first)},\n${JSON.stringify(second)}\n-->`;
const selected = parseWikiFileConflicts(baseline).records[0];
const block = (record) => `${marker}\n${JSON.stringify(record)}\n-->`;

test('preserves ordered conflict records in adjacent comments when a separator is needed', () => {
  const original = 'Original claim.\nAnother claim.\n\n';
  const legacy = `${original}${block(first)}\n\n${block(second)}`;
  const draft = '- Revised claim';
  const before = parseWikiFileConflicts(legacy);
  assert.equal(before.document, original);
  const saved = prepareWikiManualConflictSave(
    legacy,
    draft,
    before.records[1].id,
    101,
  );
  const reopened = parseWikiFileConflicts(saved);
  assert.equal(reopened.document, draft);
  assert.deepEqual(
    reopened.records.map(({ matchText, state }) => [matchText, state]),
    [
      [first.match_text, 'unfixed'],
      [second.match_text, 'fixed'],
    ],
  );
  assert.ok(saved.includes(block(first)));
});

test('reads earlier adjacent comments when only the last block has a separator', () => {
  const original = 'Original claim.\nAnother claim.\n\n';
  const saved = `${original}${block(first)}\n<!-- OPENVIKING_WIKI_BODY_SEPARATOR v1 -->\n${block(second)}`;
  const result = parseWikiFileConflicts(saved);
  assert.equal(result.document, original);
  assert.deepEqual(
    result.records.map(({ matchText }) => matchText),
    [first.match_text, second.match_text],
  );
});

test('normalizes a legacy separator between comments when the edited body ends in an open fence', () => {
  const separator = '<!-- OPENVIKING_WIKI_BODY_SEPARATOR v1 -->';
  const original = 'Original claim.\nAnother claim.\n\n';
  const mixedFooter = `${block(first)}\n${separator}\n${block(second)}`;
  const legacy = original + mixedFooter;
  const draft = 'Another claim.\n\n```markdown\nUpdated';
  const before = parseWikiFileConflicts(legacy);
  const alreadySaved = parseWikiFileConflicts(
    `${draft}\n${separator}\n${mixedFooter}`,
  );
  assert.equal(alreadySaved.document, draft);
  assert.deepEqual(
    alreadySaved.records.map(({ matchText }) => matchText),
    [first.match_text, second.match_text],
  );

  const saved = prepareWikiManualConflictSave(
    legacy,
    draft,
    before.records[1].id,
    101,
  );
  assert.equal(saved.split(separator).length, 2);
  const reopened = parseWikiFileConflicts(saved);
  assert.equal(reopened.document, draft);
  assert.deepEqual(
    reopened.records.map(({ matchText, state }) => [matchText, state]),
    [
      [first.match_text, 'unfixed'],
      [second.match_text, 'fixed'],
    ],
  );
});

for (const draft of [
  'a',
  'a'.repeat(300),
  'a\n',
  'a\n\n',
  'Edited body.    ',
  'Edited body.\n\n    ',
  'Escaped ending\\',
  '- Revised claim',
  'Edited body.\n\n```html\n<!-- OPENVIKING_WIKI_BODY_SEPARATOR v1 -->',
]) {
  test(`manual conflict save round-trips ${JSON.stringify(draft)} and keeps the other record pending`, () => {
    const saved = prepareWikiManualConflictSave(
      baseline,
      draft,
      selected.id,
      101,
    );
    const reopened = parseWikiFileConflicts(saved);
    assert.equal(reopened.document, draft);
    assert.equal(reopened.records[0].state, 'fixed');
    assert.equal(reopened.records[1].state, 'unfixed');
    assert.ok(saved.endsWith(`${JSON.stringify(second)}\n-->`));
  });
}
