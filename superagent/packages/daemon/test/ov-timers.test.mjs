import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OVTimerRepository } from '../src/ov-timers.mjs';
import { OVConnection, OVUnavailableError } from '../src/ov-connection.mjs';
import { TimerConnector } from '../src/timers.mjs';
import { fakeOV } from './ov-server-fixture.mjs';
import { ActionService } from '../src/actions/service.mjs';
import { Store } from '../src/store.mjs';
import { chatEvent } from './event-fixture.mjs';
import { fakeConnectors } from './action-fixture.mjs';

const nowMs = 1_790_000_000_000;
const input = {
  timerId: 'tm_test', title: 'Reminder', text: 'Check PR', timezone: 'UTC',
  schedule: { type: 'interval', interval_ms: 60_000, anchor_at_ms: nowMs },
  nextRunAtMs: nowMs, maxRuns: 2, delivery: { mode: 'owner' },
  createdFromSource: 'lark', createdFromEventId: 'evt-test', createdAtMs: nowMs,
};

const stateUri = 'viking://user/alice/resources/superagent/primary/timers-state.json';
const readRoute = '/api/v1/content/read';
const writeRoute = '/api/v1/content/write';
const logger = { info() {}, warn() {}, debug() {}, error() {} };

async function setup(context, options) {
  const server = await fakeOV(context);
  const client = new OVConnection({ url: server.url, user: 'alice' });
  const repository = await new OVTimerRepository(client, 'primary', options).load();
  return { ...server, client, repository };
}

describe('OV timer storage', () => {
  it('persists exactly one deferred task and keeps the current receipt on self-cancel', async (t) => {
    const { repository, client } = await setup(t, { sleep: async () => {} });
    await repository.create(input);
    const connector = new TimerConnector({ repository, now: () => nowMs, autoStart: false, submitEvent: async () => {} });
    await connector.fireDueOnce();
    const occurrence = input.timerId + ':' + nowMs;
    const followUp = { ...input, timerId: 'tm_next', createdFromSource: 'timer', createdFromEventId: 'timer:' + occurrence };
    const json = client.json.bind(client);
    let lost = false;
    t.mock.method(client, 'json', async (route, body) => {
      const response = await json(route, body);
      if (route === writeRoute && !lost) {
        lost = true;
        throw new Error('Deferred timer response lost');
      }
      return response;
    });
    const [first, second] = await Promise.all([repository.defer(occurrence, followUp), repository.defer(occurrence, followUp)]);
    assert.equal(lost, true);
    assert.equal(first.duplicate, false);
    assert.equal(second.duplicate, true);
    await repository.cancel(followUp.timerId);
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.equal((await restored.defer(occurrence, followUp)).duplicate, true);
    assert.equal(restored.get(followUp.timerId), null);
    assert.equal(await restored.cancel(input.timerId, occurrence), true);
    assert.equal(restored.getOccurrenceCheck(occurrence).status, 'pending');
    await restored.markOccurrenceCompleted(occurrence);
    await assert.rejects(restored.defer(occurrence, followUp), /no longer pending/);
  });

  it('uses the key identity and keeps shared users separated by instance', async (context) => {
    const { state, url } = await fakeOV(context, { apiKeys: { 'asd-key': 'owner.asd', 'manbo-key': 'owner.manbo' } });
    const asd = new OVConnection({ url, api_key: 'asd-key', user: 'owner' });
    const manbo = new OVConnection({ url, api_key: 'manbo-key' });
    const first = await new OVTimerRepository(asd, 'primary').load();
    const otherUser = await new OVTimerRepository(manbo, 'primary').load();
    const sharedUser = await new OVTimerRepository(asd, 'secondary').load();
    await first.create(input);
    await otherUser.create({ ...input, title: 'Another user' });
    await sharedUser.create({ ...input, title: 'Another instance' });
    assert.equal((await new OVTimerRepository(asd, 'primary').load()).get(input.timerId).title, 'Reminder');
    assert.equal((await new OVTimerRepository(manbo, 'primary').load()).get(input.timerId).title, 'Another user');
    assert.equal((await new OVTimerRepository(asd, 'secondary').load()).get(input.timerId).title, 'Another instance');
    assert.deepEqual([...state.files.keys()].sort(), [
      'viking://user/owner.asd/resources/superagent/primary/timers-state.json',
      'viking://user/owner.asd/resources/superagent/secondary/timers-state.json',
      'viking://user/owner.manbo/resources/superagent/primary/timers-state.json',
    ]);
    assert.ok(state.requests.filter(({ body }) => body?.uri).every(({ body }) => body.uri.startsWith('viking://~/')));
  });

  it('loads formatted JSON and writes a single unconditional replacement', async (context) => {
    const { client, state } = await setup(context);
    state.files.set(stateUri, `${JSON.stringify({
      timers: [{ ...input, runCount: 0, lastRunAtMs: null }], timer_occurrence_checks: [],
    }, null, 2)}\n`);
    const repository = await new OVTimerRepository(client, 'primary').load();
    const before = state.requests.length;
    assert.equal(repository.get(input.timerId)?.title, 'Reminder');
    assert.equal(await repository.cancel(input.timerId), true);
    assert.deepEqual(state.requests.slice(before).map(({ route }) => route), [`POST ${writeRoute}`]);
  });

  it('allows consecutive writes and immediate completion without waiting for indexing', async (context) => {
    const { client, repository } = await setup(context);
    await Promise.all([
      repository.create(input),
      repository.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' }),
    ]);
    const connector = new TimerConnector({
      repository, now: () => nowMs, autoStart: false, submitEvent: async () => {},
    });
    await connector.fireDueOnce();
    const occurrenceId = 'tm_test:1790000000000';
    await repository.markOccurrenceCompleted(occurrenceId);
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.equal(restored.get(input.timerId).runCount, 1);
    assert.equal(restored.getOccurrenceCheck(occurrenceId).status, 'completed');
    assert.equal(restored.listActive().length, 2);
  });

  it('does not write when timer or check state is unchanged', async (context) => {
    const { repository, state } = await setup(context);
    await repository.create(input);
    const occurrence = {
      occurrenceId: 'tm_test:1790000000000', eventId: 'timer:test', nextCheckAtMs: nowMs, event: {},
    };
    await repository.createOccurrenceCheck(occurrence);
    await repository.markOccurrenceCompleted(occurrence.occurrenceId);
    state.requests.length = 0;
    await repository.create(input);
    await repository.createOccurrenceCheck(occurrence);
    await repository.createOccurrenceCheck({ ...occurrence, timer: { ...input, nextRunAtMs: nowMs - 1 } });
    await repository.cancel('tm_missing');
    await repository.markOccurrenceCompleted(occurrence.occurrenceId);
    await repository.rescheduleOccurrenceCheck(occurrence.occurrenceId, { attempt: 1, nextCheckAtMs: nowMs + 300_000 });
    assert.equal(state.requests.filter(({ route }) => route.startsWith('POST /api/v1/content/')).length, 0);
  });

  it('expires exhausted checks after seven days even without active timers', async (context) => {
    const { client, repository } = await setup(context);
    const baseMs = Date.now();
    const checks = [
      { occurrenceId: 'tm_old:1', status: 'exhausted', nextCheckAtMs: baseMs - 604_800_001 },
      { occurrenceId: 'tm_legacy:1', status: 'exhausted', nextCheckAtMs: baseMs - 604_800_001 },
      { occurrenceId: 'tm_recent:1', status: 'exhausted', nextCheckAtMs: baseMs },
      { occurrenceId: 'tm_pending:1', status: 'pending', nextCheckAtMs: baseMs + 900_000_000 },
    ];
    for (const check of checks) {
      await repository.createOccurrenceCheck({ ...check, eventId: check.occurrenceId, event: {} });
    }
    await repository.mutate((state) => {
      for (const check of checks) Object.assign(state.timer_occurrence_checks.find((entry) => entry.occurrenceId === check.occurrenceId), check);
    });
    assert.ok(repository.nextWakeAtMs() <= baseMs);
    const connector = new TimerConnector({
      repository, now: () => baseMs, autoStart: false, submitEvent: async () => assert.fail('No reminder is due'),
    });
    await connector.fireDueOnce();
    let restored = await new OVTimerRepository(client, 'primary').load();
    assert.equal(restored.getOccurrenceCheck('tm_old:1'), null);
    assert.equal(restored.getOccurrenceCheck('tm_legacy:1'), null);
    assert.equal(restored.getOccurrenceCheck('tm_recent:1').status, 'exhausted');
    assert.equal(restored.getOccurrenceCheck('tm_pending:1').status, 'pending');
    assert.equal(repository.nextWakeAtMs(), baseMs + 604_800_001);
    connector.now = () => baseMs + 604_800_001;
    await connector.fireDueOnce();
    restored = await new OVTimerRepository(client, 'primary').load();
    assert.equal(restored.getOccurrenceCheck('tm_recent:1'), null);
    assert.equal(restored.getOccurrenceCheck('tm_pending:1').status, 'pending');
  });

  it('does not recreate checks when cancellation commits before queued scheduling', async (context) => {
    const { client, repository } = await setup(context);
    await repository.create(input);
    const json = client.json.bind(client);
    let release;
    let writeStarted;
    const started = new Promise((resolve) => { writeStarted = resolve; });
    const pending = new Promise((resolve) => { release = resolve; });
    let delayWrite = true;
    client.json = async (route, body) => {
      if (body && delayWrite) {
        delayWrite = false;
        writeStarted();
        await pending;
      }
      return json(route, body);
    };
    const submitted = [];
    const connector = new TimerConnector({
      repository, now: () => nowMs, autoStart: false,
      submitEvent: async (event) => submitted.push(event),
    });
    context.after(() => connector.stop());
    const cancelled = repository.cancel(input.timerId);
    await started;
    const firing = connector.fireDueOnce();
    release();
    assert.equal(await cancelled, true);
    await firing;
    for (let attempt = 1; attempt <= 6; attempt += 1) {
      connector.now = () => nowMs + attempt * 300_000;
      assert.equal(await connector.fireDueOnce(), false);
    }
    assert.equal(submitted.length, 0);
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.equal(restored.get(input.timerId), null);
    assert.equal(restored.getOccurrenceCheck(`${input.timerId}:${nowMs}`), null);
    assert.equal(restored.nextWakeAtMs(), null);
  });

  it('serializes a delayed refresh with new timer writes', async (context) => {
    const { client, repository } = await setup(context);
    await repository.create({ ...input, timerId: 'tm_existing', createdFromEventId: 'evt-existing' });
    const json = client.json.bind(client);
    let release;
    let readStarted;
    const started = new Promise((resolve) => { readStarted = resolve; });
    const pending = new Promise((resolve) => { release = resolve; });
    let delayRead = true;
    let refreshing = false;
    let wroteDuringRefresh = false;
    client.json = async (route, body) => {
      if (body && refreshing) wroteDuringRefresh = true;
      const result = await json(route, body);
      if (!body && delayRead) {
        delayRead = false;
        refreshing = true;
        readStarted();
        await pending;
        refreshing = false;
      }
      return result;
    };
    const refresh = repository.load();
    await started;
    const created = repository.create(input);
    await new Promise((resolve) => setImmediate(resolve));
    release();
    await Promise.all([refresh, created]);
    assert.equal(wroteDuringRefresh, false);
    assert.equal(repository.get(input.timerId)?.timerId, input.timerId);
    await repository.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' });
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.deepEqual(restored.listActive().map((timer) => timer.timerId), ['tm_existing', 'tm_test', 'tm_second']);
  });

  it('wakes an idle scheduler when a repeated create finds a loaded timer', async (context) => {
    const { repository } = await setup(context);
    await repository.create({ ...input, createdFromEventId: 'evt-create', nextRunAtMs: Date.now() + 3_600_000 });
    const logger = { info() {}, warn() {}, debug() {}, error() {} };
    const store = new Store(':memory:', logger);
    context.after(() => store.close());
    store.initializeCognition('codex', 'token');
    const { inbound } = store.ingest(chatEvent({ eventId: 'evt-create' }));
    const connector = new TimerConnector({ repository, autoStart: false, submitEvent: async () => {} });
    context.after(() => connector.stop());
    const service = new ActionService({
      config: { channel: 'lark' }, store, logger, timers: repository,
      hasTurnInput: (seq) => seq === inbound.seq,
      connectors: fakeConnectors({ owners: { lark: { id: 'ou-user', target: { user_id: 'ou-user' } } } }), onTimersChanged: () => connector.wake(),
    });
    const result = await service.call('timer', {
      action: 'create',
      decision_id: 'evt-create', title: 'Reminder', text: 'Check PR',
      schedule: { type: 'once', run_at_ms: Date.now() + 3_600_000 },
      delivery: { mode: 'owner' },
    }, { authority: 'token' });
    assert.equal(result.data.duplicate, true);
    assert.notEqual(connector.timer, null);
  });

  for (const operation of ['create', 'cancel']) {
    it(`settles ${operation} after losing its write response without a blind overwrite`, async (context) => {
      const { client, repository, state } = await setup(context);
      if (operation === 'cancel') await repository.create(input);
      const json = client.json.bind(client);
      let loseResponse = true;
      client.json = async (route, body) => {
        const result = await json(route, body);
        if (body && loseResponse) {
          loseResponse = false;
          throw new Error('Write response lost');
        }
        return result;
      };
      const requestCount = state.requests.length;
      const result = await (operation === 'create' ? repository.create(input) : repository.cancel(input.timerId));
      assert.equal(operation === 'create' ? result.timerId : result, operation === 'create' ? input.timerId : true);
      const writes = state.requests.slice(requestCount).filter((request) => request.route.startsWith('POST /api/v1/content/'));
      assert.equal(writes.length, 1);
      const [{ route, body }] = writes;
      assert.equal(route, `POST ${writeRoute}`);
      assert.equal(body.wait, false);
      assert.equal(body.defer_processing, true);
      assert.equal(body.expected_timestamp_version, undefined);
      const restored = await new OVTimerRepository(client, 'primary').load();
      assert.equal(Boolean(restored.get(input.timerId)), operation === 'create');
    });
  }

  it('wakes an idle scheduler after retrying a create whose response was lost', async (context) => {
    const { client, repository } = await setup(context);
    const logger = { info() {}, warn() {}, debug() {}, error() {} };
    const store = new Store(':memory:', logger);
    context.after(() => store.close());
    store.initializeCognition('codex', 'token');
    const { inbound } = store.ingest(chatEvent({ eventId: 'evt-create' }));
    const connector = new TimerConnector({ repository, autoStart: false, submitEvent: async () => {} });
    context.after(() => connector.stop());
    connector.wake();
    assert.equal(connector.timer, null);
    const service = new ActionService({
      config: { channel: 'lark' }, store, logger, timers: repository,
      hasTurnInput: (seq) => seq === inbound.seq,
      connectors: fakeConnectors({ owners: { lark: { id: 'ou-user', target: { user_id: 'ou-user' } } } }), onTimersChanged: () => connector.wake(),
    });
    const json = client.json.bind(client);
    let loseResponse = true;
    client.json = async (route, body) => {
      const result = await json(route, body);
      if (body && loseResponse) {
        loseResponse = false;
        throw new Error('Write response lost');
      }
      return result;
    };
    const request = {
      action: 'create',
      decision_id: 'evt-create', title: 'Reminder', text: 'Check PR',
      schedule: { type: 'once', run_at_ms: Date.now() + 3_600_000 },
      delivery: { mode: 'owner' },
    };
    const result = await service.call('timer', request, { authority: 'token' });
    assert.equal(result.data.duplicate, false);
    assert.notEqual(connector.timer, null);
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.deepEqual(restored.listActive().map((timer) => timer.timerId), [result.data.timer_id]);
  });

  it('reports success when every write response was lost but the content was saved', async (context) => {
    const { client, repository, state } = await setup(context);
    const json = client.json.bind(client);
    client.json = async (route, body) => {
      const result = await json(route, body);
      if (route === writeRoute) throw new Error('Write response lost');
      return result;
    };
    assert.equal((await repository.create(input)).timerId, input.timerId);
    assert.equal(repository.needsRefresh, false);
    const [content] = state.files.values();
    assert.equal(JSON.parse(content).timers.length, 1);
  });

  for (const failure of ['gateway error', 'disconnect']) {
    it(`retries a completion after a ${failure} only after reading unchanged state`, async (context) => {
      const { client, repository, state } = await setup(context, { sleep: async () => {} });
      const occurrenceId = `${input.timerId}:${nowMs}`;
      await repository.createOccurrenceCheck({ occurrenceId, eventId: 'timer:test', nextCheckAtMs: nowMs, event: {} });
      const fetch = client.fetch;
      const attempts = [];
      context.mock.method(client, 'fetch', async (url, options) => {
        attempts.push(options.body ?? 'read');
        if (attempts.length === 1) {
          if (failure === 'disconnect') throw new TypeError('fetch failed');
          return new Response('Bad Gateway', { status: 502 });
        }
        return fetch(url, options);
      });
      await repository.markOccurrenceCompleted(occurrenceId);
      assert.equal(attempts.length, 3);
      assert.equal(attempts[1], 'read');
      assert.equal(attempts[2], attempts[0]);
      assert.equal(JSON.parse(state.files.get(stateUri)).timer_occurrence_checks[0].status, 'completed');
    });
  }

  it('does not retry an ambiguous first write based only on a missing read', async (context) => {
    const { repository, state } = await setup(context, { sleep: async () => {} });
    state.errors.set(`POST ${writeRoute}`, 502);
    await assert.rejects(repository.create(input), /HTTP 502/);
    assert.equal(state.requests.filter(({ route }) => route === `POST ${writeRoute}`).length, 1);
    assert.equal(repository.needsRefresh, true);
  });

  it('does not replay an ambiguous legacy write when another writer has changed the file', async (context) => {
    const { client, repository, state } = await setup(context);
    await repository.create(input);
    const json = client.json.bind(client);
    let writes = 0;
    const external = JSON.stringify({ timers: [], timer_occurrence_checks: [] });
    client.json = async (route, body) => {
      if (route === writeRoute) {
        writes += 1;
        state.files.set(stateUri, external);
        throw new Error('Write response lost');
      }
      return json(route, body);
    };
    await assert.rejects(repository.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' }), /Write response lost/);
    assert.equal(writes, 1);
    assert.equal(state.files.get(stateUri), external);
    assert.equal(repository.needsRefresh, true);
  });

  it('rechecks the known base after a busy reply to an ambiguous write retry', async (context) => {
    const { client, repository, state } = await setup(context, { sleep: async () => {} });
    await repository.create(input);
    const external = JSON.stringify({ timers: [], timer_occurrence_checks: [] });
    const fetch = client.fetch;
    let writes = 0;
    context.mock.method(client, 'fetch', async (url, options) => {
      if (!url.endsWith(writeRoute)) return fetch(url, options);
      if (++writes === 1) return new Response('Bad Gateway', { status: 502 });
      if (writes === 2) {
        state.files.set(stateUri, external);
        return new Response('Busy', { status: 409 });
      }
      return fetch(url, options);
    });
    await assert.rejects(repository.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' }), /HTTP 409/);
    assert.equal(writes, 2);
    assert.equal(state.files.get(stateUri), external);
  });

  it('refreshes uncertain state before another mutation instead of losing a committed timer', async (context) => {
    const { client, repository } = await setup(context);
    const json = client.json.bind(client);
    client.json = async (route, body) => {
      if (body) {
        await json(route, body);
        throw new Error('Write response lost');
      }
      throw new Error('Read unavailable');
    };
    await assert.rejects(repository.create(input));
    client.json = json;
    await repository.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' });
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.deepEqual(restored.listActive().map((timer) => timer.timerId), ['tm_test', 'tm_second']);
  });

  it('does not fire a cancelled timer while its write result remains uncertain', async (context) => {
    const { client, repository } = await setup(context);
    await repository.create(input);
    const json = client.json.bind(client);
    client.json = async (route, body) => {
      if (body) {
        await json(route, body);
        throw new Error('Write response lost');
      }
      throw new Error('Read unavailable');
    };
    await assert.rejects(repository.cancel(input.timerId));
    const submitted = [];
    const connector = new TimerConnector({
      repository, now: () => nowMs, autoStart: false,
      submitEvent: async (event) => submitted.push(event),
    });
    context.after(() => connector.stop());
    await assert.rejects(connector.fireDueOnce());
    assert.equal(submitted.length, 0);
    client.json = json;
    assert.equal(await connector.fireDueOnce(), false);
  });

  it('keeps polling an uncertain first create and fires it after OV recovers', async (context) => {
    const { client, repository } = await setup(context);
    const logger = { info() {}, warn() {}, debug() {}, error() {} };
    const store = new Store(':memory:', logger);
    context.after(() => store.close());
    store.initializeCognition('codex', 'token');
    const { inbound } = store.ingest(chatEvent({ eventId: 'evt-create' }));
    const submitted = [];
    const connector = new TimerConnector({
      repository, now: () => nowMs, autoStart: false,
      submitEvent: async (event) => submitted.push(event),
    });
    context.after(() => connector.stop());
    const service = new ActionService({
      config: { channel: 'lark' }, store, logger, timers: repository, clock: () => nowMs,
      hasTurnInput: (seq) => seq === inbound.seq,
      connectors: fakeConnectors({ owners: { lark: { id: 'ou-user', target: { user_id: 'ou-user' } } } }), onTimersChanged: () => connector.wake(),
    });
    const json = client.json.bind(client);
    let reads = 0;
    client.json = async (route, body) => {
      if (body) {
        await json(route, body);
        throw new Error('Write response lost');
      }
      if (reads++ === 0) return json(route); // the state is looked up before the first create
      throw new Error('Read unavailable');
    };
    await assert.rejects(service.call('timer', {
      action: 'create',
      decision_id: 'evt-create', title: 'Reminder', text: 'Check PR',
      schedule: { type: 'once', run_at_ms: nowMs }, delivery: { mode: 'owner' },
    }, { authority: 'token' }));
    assert.equal(repository.needsRefresh, true);
    assert.notEqual(connector.timer, null);
    await connector.tick();
    assert.equal(submitted.length, 0);
    assert.notEqual(connector.timer, null);
    client.json = json;
    await connector.tick();
    assert.equal(submitted.length, 1);
    assert.equal(repository.needsRefresh, false);
  });

  it('persists timers and completion checks and restores them for the same instance', async (context) => {
    const { client, repository } = await setup(context);
    await repository.create(input);
    const connector = new TimerConnector({
      repository, now: () => nowMs, autoStart: false,
      submitEvent: async () => {},
    });
    await connector.fireDueOnce();
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.equal(restored.get('tm_test').runCount, 1);
    assert.equal(restored.nextWakeAtMs(), nowMs + 60_000);
    assert.equal(restored.getOccurrenceCheck('tm_test:1790000000000').status, 'pending');
    await restored.markOccurrenceCompleted('tm_test:1790000000000');
    const completed = await new OVTimerRepository(client, 'primary').load();
    assert.equal(completed.getOccurrenceCheck('tm_test:1790000000000').status, 'completed');
    connector.repository = completed;
    connector.now = () => nowMs + 300_000;
    await connector.fireDueOnce();
    assert.equal(completed.get('tm_test'), null);
    await connector.fireDueOnce();
    assert.equal(completed.getOccurrenceCheck('tm_test:1790000000000'), null);
    await completed.cancel('tm_test');
  });

  it('keeps cached queries local and recalls a missing file only for its namespace and URI', async (context) => {
    const store = new Store(':memory:', logger);
    context.after(() => store.close());
    const { client, repository, state, url } = await setup(context, { store });
    client.namespace = 'alice-test';
    await repository.create(input);
    assert.equal(repository.findByDecision('lark', 'evt-test').timerId, 'tm_test');
    assert.equal((await new OVTimerRepository(client, 'work', { store }).load()).listActive().length, 0);
    const bob = Object.assign(new OVConnection({ url, user: 'bob' }), { namespace: 'bob-test' });
    assert.equal((await new OVTimerRepository(bob, 'primary', { store }).load()).listActive().length, 0);
    client.namespace = null;
    context.mock.method(client, 'check', async () => { client.namespace = 'alice-test'; });
    state.files.delete(stateUri);
    const restarted = new OVTimerRepository(client, 'primary', { store });
    await assert.rejects(restarted.load(), /kept and paused/);
    const before = state.requests.length;
    assert.equal(restarted.listActive()[0].timerId, input.timerId);
    assert.equal(restarted.nextDue(nowMs - 1), null);
    assert.equal(state.requests.length, before);
  });

  it('does not retry a committed write when saving the local snapshot fails', async (context) => {
    const store = new Store(':memory:', logger);
    context.after(() => store.close());
    const { client, repository, state } = await setup(context, { store });
    client.namespace = 'alice-test';
    await repository.create(input);
    context.mock.method(store, 'setMetaJson', () => { throw new Error('Local I/O error'); });
    const before = state.requests.length;
    assert.equal(await repository.cancel(input.timerId), true);
    assert.deepEqual(state.requests.slice(before).map(({ route }) => route), [`POST ${writeRoute}`]);
    assert.equal(repository.listActive().length, 0);
  });

  it('serializes concurrent writes and does not publish a failed mutation', async (context) => {
    const { client, repository, state } = await setup(context);
    await Promise.all([
      repository.create(input),
      repository.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' }),
    ]);
    assert.equal((await new OVTimerRepository(client, 'primary').load()).listActive().length, 2);
    state.down = true;
    await assert.rejects(repository.cancel('tm_test'), /HTTP 503/);
    assert.equal(repository.get('tm_test').timerId, 'tm_test');
    state.down = false;
    assert.equal(await repository.cancel('tm_test'), true);
    assert.equal((await new OVTimerRepository(client, 'primary').load()).listActive().length, 1);
  });

  it('keeps the last valid state paused when a conflict leads to malformed content', async (context) => {
    const { repository, state } = await setup(context, { cas: true });
    await repository.create(input);
    state.files.set(stateUri, '{broken');
    state.versions.set(stateUri, state.versions.get(stateUri) + 1);
    await assert.rejects(repository.cancel(input.timerId), /malformed/);
    assert.equal(repository.needsRefresh, true);
    assert.equal(repository.listActive()[0].timerId, input.timerId);
    assert.equal(state.files.get(stateUri), '{broken');
  });

  it('rejects a first write over an existing file even after a false 404', async (context) => {
    const { client, repository, state } = await setup(context, { cas: true });
    await repository.create(input);
    state.errors.set(`GET ${readRoute}`, 404);
    const fresh = await new OVTimerRepository(client, 'primary', { cas: true }).load();
    assert.equal(fresh.listActive().length, 0);
    const version = state.versions.get(stateUri);
    const before = state.requests.length;
    await fresh.create({ ...input, timerId: 'tm_second', createdFromEventId: 'evt-second' });
    const sent = state.requests.slice(before).filter(({ route }) => route === `POST ${writeRoute}`);
    assert.deepEqual(sent.map(({ body }) => body.mode), ['append', 'replace']);
    assert.equal(sent[0].body.content, '');
    assert.equal(sent[1].body.expected_timestamp_version, version);
    assert.deepEqual(JSON.parse(state.files.get(stateUri)).timers.map(({ timerId }) => timerId), ['tm_test', 'tm_second']);
  });

  it('retries the same busy write and reapplies it after a separate content conflict', async (context) => {
    const { client, repository, state } = await setup(context, { cas: true, sleep: async () => {} });
    await repository.create(input);
    const other = await new OVTimerRepository(client, 'primary', { cas: true }).load();
    await other.create({ ...input, timerId: 'tm_other', createdFromEventId: 'evt-other' });
    const fetch = client.fetch;
    const sent = [];
    context.mock.method(client, 'fetch', (url, options) => {
      if (url.endsWith(writeRoute)) {
        sent.push(JSON.parse(options.body));
        if (sent.length <= 2) return new Response(JSON.stringify({ status: 'error', error: {
          code: 'CONFLICT', message: 'File is busy', details: { conflict_type: 'path_busy' },
        } }), { status: 409 });
      }
      return fetch(url, options);
    });
    const { timerId: _id, ...newTimer } = { ...input, createdFromEventId: 'evt-new' };
    const created = await repository.create(newTimer);
    assert.deepEqual(sent.slice(0, 3), [sent[0], sent[0], sent[0]]);
    assert.notEqual(sent.at(-1).expected_timestamp_version, sent[0].expected_timestamp_version);
    assert.deepEqual(JSON.parse(state.files.get(stateUri)).timers.map(({ timerId }) => timerId),
      ['tm_test', 'tm_other', created.timerId]);
  });

  it('bounds repeated content conflicts without overwriting remote state', async (context) => {
    const { client, repository, state } = await setup(context, { cas: true });
    await repository.create(input);
    const json = client.json.bind(client);
    let revision = 0;
    context.mock.method(client, 'json', (route, body) => {
      if (route === writeRoute) {
        state.files.set(stateUri, JSON.stringify({ ...JSON.parse(state.files.get(stateUri)), revision: ++revision }));
        state.versions.set(stateUri, state.versions.get(stateUri) + 1);
      }
      return json(route, body);
    });
    await assert.rejects(repository.cancel(input.timerId), /Timestamp version changed/);
    assert.equal(repository.needsRefresh, true);
    assert.equal(JSON.parse(state.files.get(stateUri)).timers[0].timerId, input.timerId);
  });

  for (const rejectProcessingMode of [false, true]) {
    it(`uses legacy OV writes ${rejectProcessingMode ? 'without processing options' : 'with vector-only processing'}`, async (context) => {
      const { repository, state } = await setup(context);
      state.legacyWrites = true;
      state.rejectProcessingMode = rejectProcessingMode;
      await repository.create(input);
      await repository.cancel(input.timerId);
      const writes = state.requests.filter(({ route }) => route.startsWith('POST /api/v1/content/'));
      const vectorOnly = { processing_mode: 'vectors_only' };
      assert.deepEqual(writes.map(({ route, body }) => {
        const { uri: _uri, mode: _mode, content: _content, wait, ...processing } = body;
        assert.equal(route, `POST ${writeRoute}`);
        assert.equal(wait, false);
        return processing;
      }), [{ defer_processing: true }, vectorOnly, ...(rejectProcessingMode ? [{}, {}] : [vectorOnly])]);
      assert.equal(state.requests.some(({ query }) => 'with_meta' in query), false);
    });
  }

  it('pauses instead of writing without CAS on an older server, and recovers after upgrade', async (context) => {
    const { client, repository, state } = await setup(context);
    await repository.create(input);
    const saved = state.files.get(stateUri);
    state.legacyWrites = true;
    const optIn = new OVTimerRepository(client, 'primary', { cas: true });
    const before = state.requests.length;
    await assert.rejects(optIn.load(), /0\.5\.9 or later/);
    await assert.rejects(optIn.cancel(input.timerId), /0\.5\.9 or later/);
    assert.equal(optIn.needsRefresh, true);
    assert.equal(state.files.get(stateUri), saved);
    assert.ok(state.requests.slice(before).filter(({ route }) => route === `POST ${writeRoute}`)
      .every(({ body }) => body.uri === ''));
    state.legacyWrites = false;
    assert.equal(await optIn.cancel(input.timerId), true);
  });

  it('keeps valid tasks paused when CAS metadata is unusable', async (context) => {
    const { repository, state } = await setup(context, { cas: true });
    await repository.create(input);
    state.versions.set(stateUri, null);
    const before = state.requests.length;
    await assert.rejects(repository.load(), /no usable timestamp version/);
    await assert.rejects(repository.cancel(input.timerId), /no usable timestamp version/);
    assert.equal(repository.get(input.timerId).title, input.title);
    assert.equal(state.requests.slice(before).some(({ route }) => route === `POST ${writeRoute}`), false);
  });

  it('keeps acknowledged CAS writes successful when refreshing the new version fails', async (context) => {
    const { client, repository, state } = await setup(context, { cas: true });
    await repository.create(input);
    const json = client.json.bind(client);
    let hideRead = true;
    context.mock.method(client, 'json', async (route, body) => {
      const result = await json(route, body);
      if (route === writeRoute && hideRead) state.errors.set(`GET ${readRoute}`, 503);
      return result;
    });
    assert.equal(await repository.cancel(input.timerId), true);
    assert.equal(repository.needsRefresh, true);
    hideRead = false;
    assert.equal((await repository.create(input)).timerId, input.timerId);
    assert.equal(repository.needsRefresh, false);
  });

  it('does not treat a generic single-file write 404 as a directory error', async (context) => {
    const { client, repository, state } = await setup(context);
    const fetch = client.fetch;
    context.mock.method(client, 'fetch', (url, init) => url.endsWith(writeRoute)
      ? new Response('<html>404</html>', { status: 404 }) : fetch(url, init));
    await assert.rejects(repository.create(input), /HTTP 404/);
    assert.equal(state.requests.some(({ route }) => route === 'POST /api/v1/fs/mkdir'), false);
  });

  it('keeps a completed check completed when a concurrent reminder advances its check time', async (context) => {
    const { repository } = await setup(context);
    await repository.createOccurrenceCheck({
      occurrenceId: 'tm_test:1790000000000', eventId: 'timer:test', nextCheckAtMs: nowMs, event: {},
    });
    await Promise.all([
      repository.markOccurrenceCompleted('tm_test:1790000000000'),
      repository.rescheduleOccurrenceCheck('tm_test:1790000000000', { attempt: 1, nextCheckAtMs: nowMs + 300_000 }),
    ]);
    assert.equal(repository.getOccurrenceCheck('tm_test:1790000000000').status, 'completed');
  });

  it('keeps a due timer and keeps polling when a failed write is followed by a gateway 404', async (context) => {
    const { client, repository, state } = await setup(context, { sleep: async () => {} });
    await repository.create(input);
    const saved = state.files.get(stateUri);
    const submitted = [];
    const connector = new TimerConnector({ repository, now: () => nowMs, autoStart: false,
      submitEvent: async (event) => submitted.push(event) });
    context.after(() => connector.stop());
    state.down = true;
    await connector.tick();
    assert.equal(repository.needsRefresh, true);
    state.down = false;
    const fetch = client.fetch;
    let hidden = true;
    context.mock.method(client, 'fetch', (url, init) => hidden && url.includes(readRoute)
      ? new Response('<html>404</html>', { status: 404 }) : fetch(url, init));
    const before = state.requests.length;
    await connector.tick();
    await assert.rejects(repository.cancel(input.timerId), /kept and paused/);
    assert.notEqual(connector.timer, null);
    assert.equal(repository.listActive()[0].timerId, input.timerId);
    assert.equal(state.requests.length, before);
    assert.equal(state.files.get(stateUri), saved);
    assert.equal(submitted.length, 0);
    hidden = false;
    await connector.tick();
    assert.equal(repository.needsRefresh, false);
    assert.equal(submitted.length, 1);
  });

  it('does not move a schedule or an occurrence check backwards after a conflicting write', async (context) => {
    const { client, repository } = await setup(context, { cas: true });
    const due = await repository.create({ ...input, maxRuns: null });
    const occurrenceId = `${input.timerId}:${nowMs}`;
    await repository.createOccurrenceCheck({ occurrenceId, eventId: 'timer:test', nextCheckAtMs: nowMs, event: {} });
    const other = await new OVTimerRepository(client, 'primary', { cas: true }).load();
    const advanced = await other.finishOccurrence(due, { scheduledTimeMs: nowMs, completedAtMs: nowMs + 120_000, runCount: 2 });
    await other.rescheduleOccurrenceCheck(occurrenceId, { attempt: 2, nextCheckAtMs: nowMs + 120_000 });
    await repository.finishOccurrence(due, { scheduledTimeMs: nowMs, completedAtMs: nowMs, runCount: 1 });
    await repository.rescheduleOccurrenceCheck(occurrenceId, { attempt: 1, nextCheckAtMs: nowMs + 60_000 });
    assert.deepEqual(repository.get(input.timerId), advanced);
    assert.equal(repository.getOccurrenceCheck(occurrenceId).attempt, 2);
    assert.equal(repository.getOccurrenceCheck(occurrenceId).nextCheckAtMs, nowMs + 120_000);
  });

  it('keeps the local clock independent and recovers unconfirmed timers without breaking retry backoff', async (context) => {
    const { client, repository: remote, state } = await setup(context);
    await remote.create({ ...input, nextRunAtMs: nowMs + 300_000 });
    state.errors.set(`GET ${readRoute}`, 404);
    const repository = await new OVTimerRepository(client, 'primary').load();
    const store = new Store(':memory:', logger);
    context.after(() => store.close());
    store.initializeCognition('codex', 'token');
    const { inbound } = store.ingest(chatEvent({ eventId: 'evt-list' }));
    const connector = new TimerConnector({ repository, now: () => nowMs, autoStart: false, submitEvent: async () => {} });
    context.after(() => connector.stop());
    const service = new ActionService({ config: { channel: 'lark' }, store, logger, timers: repository, clock: () => nowMs,
      hasTurnInput: (seq) => seq === inbound.seq, onTimersChanged: () => connector.wakeForChange(),
      connectors: fakeConnectors({ owners: { lark: { id: 'ou-user', target: { user_id: 'ou-user' } } } }),
    });
    const call = (tool, args) => service.call(tool, args, { authority: 'token' });
    const list = () => call('timer', { action: 'list', decision_id: 'evt-list' });
    const time = async () => assert.equal((await call('get_time', {})).data.now_ms, nowMs);
    const before = state.requests.length;
    await time();
    assert.equal(state.requests.length, before);
    assert.equal(connector.timer, null);
    state.down = true;
    await assert.rejects(list(), { code: 'timer_unavailable' });
    const scheduledRetry = connector.timer;
    assert.notEqual(scheduledRetry, null);
    await time();
    await assert.rejects(list(), { code: 'timer_unavailable' });
    assert.equal(connector.timer, scheduledRetry);
    assert.deepEqual(state.requests.slice(before).map(({ route }) => route), [`GET ${readRoute}`, `GET ${readRoute}`]);
    state.down = false;
    assert.equal((await list()).data.timers[0].timer_id, input.timerId);
    assert.notEqual(connector.timer, scheduledRetry);
  });

  for (const oldWarning of [false, true]) {
    it(`starts a new outage after a timer list recovers an empty schedule ${oldWarning ? 'after' : 'before'} a warning`, async (context) => {
      const { repository, state } = await setup(context);
      await repository.create(input);
      await repository.cancel(input.timerId);
      const store = new Store(':memory:', logger);
      context.after(() => store.close());
      store.initializeCognition('codex', 'token');
      const { inbound } = store.ingest(chatEvent({ eventId: 'evt-list' }));
      const warnings = [];
      const warningDelay = 10 * 60_000;
      let clock = nowMs;
      const connector = new TimerConnector({ repository, now: () => clock, autoStart: false, submitEvent: async () => {},
        onStuck: async ({ since }) => { warnings.push(since); return true; },
      });
      context.after(() => connector.stop());
      const service = new ActionService({ config: { channel: 'lark' }, store, logger, timers: repository,
        hasTurnInput: (seq) => seq === inbound.seq, onTimersChanged: () => connector.wakeForChange(),
        connectors: fakeConnectors({ owners: { lark: { id: 'ou-user', target: { user_id: 'ou-user' } } } }),
      });
      const fail = async () => {
        state.down = true;
        await assert.rejects(repository.load(), /HTTP 503/);
        await connector.tick();
      };
      await fail();
      if (oldWarning) {
        clock += warningDelay;
        await connector.tick();
      }
      assert.deepEqual(warnings, oldWarning ? [nowMs] : []);
      state.down = false;
      const listed = await service.call('timer', { action: 'list', decision_id: 'evt-list' }, { authority: 'token' });
      assert.deepEqual(listed.data.timers, []);
      assert.equal(connector.timer, null);

      clock += 24 * 60 * 60_000;
      const since = clock;
      await fail();
      assert.deepEqual(warnings, oldWarning ? [nowMs] : []);
      clock += warningDelay;
      await connector.tick();
      await connector.tick();
      assert.deepEqual(warnings, oldWarning ? [nowMs, since] : [since]);
    });
  }

  it('persists createdBy attribution across reloads', async (context) => {
    const { client, repository } = await setup(context);
    const creator = { role: 'member', personId: '3dace6ed510e', source: 'lark', senderId: 'ou_alice' };
    await repository.create({ ...input, createdBy: creator });
    const restored = await new OVTimerRepository(client, 'primary').load();
    assert.deepEqual(restored.get(input.timerId).createdBy, creator);
  });
});
