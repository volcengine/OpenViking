import test from 'node:test';
import assert from 'node:assert/strict';
import { assessScenario } from './scorer.mjs';
import { scenarioById } from './scenarios.mjs';

test('does not count twelve as both answers of the separate scenario', () => {
  const scenario = scenarioById('separate');
  const evidence = {
    toolCalls: scenario.expectedTools.map((input) => ({ tool: 'reply_message', input })),
    decisions: scenario.expectedDecisions,
    deliveries: [{ status: 'SENT', payload: { content: { text: '6+6 等于十二。' } } }],
  };
  assert.equal(assessScenario(scenario, evidence).passed, false);
  assert.equal(assessScenario(scenario, {
    ...evidence,
    deliveries: [{ status: 'SENT', payload: { content: { text: '5+5 等于十；6+6 等于十二。' } } }],
  }).passed, true);
});

test('rejects a running turn and a reply that omits an answer despite correct covers', () => {
  const scenario = scenarioById('combined');
  const evidence = {
    toolCalls: [{ tool: 'reply_message', input: scenario.expectedTool }],
    decisions: scenario.expectedDecisions,
    turnInProgressAtCapture: true,
    deliveries: [{ status: 'SENT', payload: { content: { text: '3+3=6' } } }],
  };
  assert.equal(assessScenario(scenario, evidence).passed, false);
  assert.equal(assessScenario(scenario, { ...evidence, turnInProgressAtCapture: false }).passed, false);
  assert.equal(assessScenario(scenario, {
    ...evidence, turnInProgressAtCapture: false,
    deliveries: [{ status: 'SENT', payload: { content: { text: '2+2=4；3+3=6' } } }],
  }).passed, true);
});

test('rejects a failed completed turn even after it delivered correct answers', () => {
  const scenario = scenarioById('combined');
  assert.equal(assessScenario(scenario, {
    toolCalls: [{ tool: 'reply_message', input: scenario.expectedTool }],
    decisions: scenario.expectedDecisions,
    deliveries: [{ status: 'SENT', payload: { content: { text: '2+2=4；3+3=6' } } }],
    activities: [{ kind: 'agent.turn_completed', status: 'failed' }],
  }).passed, false);
});

const events = {
  older: 'evt-om_e2e_older',
  newest: 'evt-om_e2e_newest',
};

test('accepts a newest fence that settles only the explicitly covered older input', () => {
  const result = assessScenario({
    id: 'older-only',
    expectedTool: {
      decision_id: events.newest,
      response_to_id: events.older,
      covers: [events.older],
    },
    expectedDecisions: [
      { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
    ],
    undecided: [events.newest],
  }, {
    toolCalls: [{
      tool: 'reply_message',
      input: {
        decision_id: events.newest,
        response_to_id: events.older,
        covers: [events.older],
      },
    }],
    decisions: [
      { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
    ],
  });

  assert.equal(result.passed, true);
  assert.deepEqual(result.checks.map(({ passed }) => passed), [true, true, true]);
});

test('rejects implicit settlement of the newest fence when only the older input was answered', () => {
  const result = assessScenario({
    id: 'older-only',
    expectedTool: {
      decision_id: events.newest,
      response_to_id: events.older,
      covers: [events.older],
    },
    expectedDecisions: [
      { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
    ],
    undecided: [events.newest],
  }, {
    toolCalls: [{
      tool: 'reply_message',
      input: {
        decision_id: events.newest,
        response_to_id: events.older,
      },
    }],
    decisions: [
      { event_id: events.newest, outcome: 'delivered', covered_by: null },
    ],
  });

  assert.equal(result.passed, false);
  assert.deepEqual(result.checks.filter(({ passed }) => !passed).map(({ name }) => name),
    ['tool-arguments', 'expected-decisions', 'undecided-inputs']);
});

test('requires stale rejection evidence before accepting a corrected retry', () => {
  const scenario = {
    id: 'stale-retry',
    expectedTool: {
      decision_id: events.newest,
      response_to_id: events.older,
      covers: [events.older],
    },
    expectedDecisions: [
      { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
    ],
    undecided: [events.newest],
    requireStaleDecision: events.older,
  };
  const baseEvidence = {
    toolCalls: [{
      tool: 'reply_message',
      input: {
        decision_id: events.newest,
        response_to_id: events.older,
        covers: [events.older],
      },
    }],
    decisions: [
      { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
    ],
  };

  assert.equal(assessScenario(scenario, { ...baseEvidence, staleDecisions: [] }).passed, false);
  assert.equal(assessScenario(scenario, {
    ...baseEvidence,
    staleDecisions: [{ event_id: events.older }],
  }).passed, true);
});

test('rejects otherwise correct evidence when the benchmark run timed out', () => {
  const result = assessScenario({
    id: 'timed-out',
    expectedTool: {
      decision_id: events.newest,
    },
    expectedDecisions: [
      { event_id: events.newest, outcome: 'delivered', covered_by: null },
    ],
    undecided: [],
  }, {
    error: 'Timed out waiting for pending outbox rows',
    toolCalls: [{
      tool: 'send_message',
      input: { decision_id: events.newest },
    }],
    decisions: [
      { event_id: events.newest, outcome: 'delivered', covered_by: null },
    ],
  });

  assert.equal(result.passed, false);
  assert.deepEqual(result.checks.filter(({ passed }) => !passed).map(({ name }) => name), ['run-completed']);
});

test('accepts protocol-equivalent tool and ledger alternatives', () => {
  const result = assessScenario({
    id: 'alternative',
    expectedTools: [
      {
        decision_id: events.newest,
        coversIncludes: [events.older],
      },
    ],
    expectedDecisionAlternatives: [
      [
        { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
        { event_id: events.newest, outcome: 'silent', covered_by: null },
      ],
      [
        { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
        { event_id: events.newest, outcome: 'delivered', covered_by: null },
      ],
    ],
    undecided: [],
  }, {
    toolCalls: [{
      tool: 'send_message',
      input: {
        decision_id: events.newest,
        covers: [events.older, events.newest],
      },
    }],
    decisions: [
      { event_id: events.older, outcome: 'delivered', covered_by: events.newest },
      { event_id: events.newest, outcome: 'delivered', covered_by: null },
    ],
  });

  assert.equal(result.passed, true);
});
