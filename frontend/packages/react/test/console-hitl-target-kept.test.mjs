import assert from 'node:assert/strict';
import test from 'node:test';

const { presentCard } = await import(
  `${process.env.OV_UI_TEST_HOOKS}/console-hitl-fields.js`
);

const recommended = 'viking://resources/team_wiki';
const typed = 'viking://resources/my-own-place';

const target = (initialValue) => ({
  id: 'target',
  cardType: 'compile_target',
  title: 'Target',
  request: { kind: 'text', question: 'Target', initialValue },
});

const present = (card, kept) =>
  presentCard(card, 'zh-CN', {}, [recommended], [], [], { kept }).request
    .initialValue;

test('the recommended directory fills an empty target card', () => {
  assert.equal(present(target(undefined)), recommended);
});

test('a recommended value the backend sent is kept', () => {
  assert.equal(present(target(recommended)), recommended);
});

test('a directory the user typed stays when they step back to it', () => {
  // `kept` is set when "previous" restored the card, so the value is the user's own.
  assert.equal(present(target(typed), true), typed);
});

test('without stepping back, the card follows the recommendation again', () => {
  // This is what makes the destination change when the output type does.
  assert.equal(present(target(typed), false), recommended);
});

test('returning to Skill preserves a custom choice outside the recommendations', () => {
  const card = {
    cardType: 'compile_skill',
    payload: { suggested_value: recommended },
    request: {
      kind: 'choice',
      options: [{ label: 'Recommended', value: recommended }],
      initialValue: typed,
    },
  };
  const request = (kept) =>
    presentCard(card, 'en-US', { client: {} }, [], [], [], { kept }).request;
  assert.equal(request(false).initialValue, recommended);
  assert.equal(request(true).initialValue, typed);
});
