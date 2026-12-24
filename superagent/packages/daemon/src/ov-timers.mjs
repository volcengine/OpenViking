import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { MAX_OCCURRENCE_CHECK_ATTEMPTS, OCCURRENCE_CHECK_RETENTION_MS, TimerSchedule } from './timers.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A 409 means another writer holds the file during indexing; give it time to
// finish instead of hammering the same lock three times in a row.
const CONFLICT_RETRY_DELAY_MS = 250;

export class OVTimerRepository {
  constructor(client, instanceId) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(instanceId)) throw new Error('OV timers require a valid instance id');
    this.client = client;
    // OV resolves ~ using the authenticated identity, including API keys.
    // Keep the instance directory even when two instances choose to share a user.
    this.uri = `viking://~/resources/superagent/${instanceId}/timers-state.json`;
    this.state = { timers: [], timer_occurrence_checks: [] };
    this.needsRefresh = false;
    this.barrier = Promise.resolve();
    this.retryDelayMs = CONFLICT_RETRY_DELAY_MS;
  }

  run(operation) {
    const work = this.barrier.then(operation);
    this.barrier = work.catch(() => {});
    return work;
  }

  load() {
    return this.run(() => this.readState());
  }

  async readState() {
    let content;
    try {
      content = (await this.client.json(`/api/v1/content/read?uri=${encodeURIComponent(this.uri)}&offset=0&limit=-1&raw=true`)).result;
    } catch (error) {
      if (error.httpStatus === 404) {
        this.state = { timers: [], timer_occurrence_checks: [] };
        this.needsRefresh = false;
        return this;
      }
      this.needsRefresh = true;
      throw error;
    }
    try {
      const state = JSON.parse(content);
      if (!Array.isArray(state.timers) || !Array.isArray(state.timer_occurrence_checks)) throw new Error();
      this.state = state;
      this.needsRefresh = false;
    } catch {
      throw new Error('OV timer state is malformed');
    }
    return this;
  }

  mutate(change) {
    return this.run(async () => {
      let failure;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        // A 409 means another writer changed the file under us, so the snapshot
        // we cloned is stale. Retrying it verbatim can only conflict again.
        if (this.needsRefresh) await this.readState();
        const state = structuredClone(this.state);
        const result = change(state);
        if (isDeepStrictEqual(state, this.state)) return result;
        try {
          await this.client.json('/api/v1/content/write', {
            uri: this.uri, content: JSON.stringify(state), mode: 'replace',
            wait: true, processing_mode: 'vectors_only',
          });
          this.state = state;
          return result;
        } catch (error) {
          failure = error;
          if (error.httpStatus !== 409) continue;
          this.needsRefresh = true;
          if (attempt < 2) await sleep(this.retryDelayMs * (attempt + 1));
        }
      }
      this.needsRefresh = true;
      throw failure;
    });
  }

  get(timerId) {
    return this.state.timers.find((timer) => timer.timerId === timerId) ?? null;
  }

  findByDecision(source, eventId) {
    return this.state.timers.find((timer) => timer.createdFromSource === source && timer.createdFromEventId === eventId) ?? null;
  }

  listActive() {
    return [...this.state.timers].sort((left, right) => left.nextRunAtMs - right.nextRunAtMs || left.createdAtMs - right.createdAtMs);
  }

  nextActive() { return this.listActive()[0] ?? null; }
  nextDue(nowMs = Date.now()) { return this.listActive().find((timer) => timer.nextRunAtMs <= nowMs) ?? null; }

  getOccurrenceCheck(occurrenceId) {
    return this.state.timer_occurrence_checks.find((check) => check.occurrenceId === occurrenceId) ?? null;
  }

  nextOccurrenceCheck() {
    return this.state.timer_occurrence_checks.filter((check) => check.status !== 'exhausted')
      .sort((left, right) => left.nextCheckAtMs - right.nextCheckAtMs)[0] ?? null;
  }

  nextDueOccurrenceCheck(nowMs = Date.now()) {
    const check = this.nextOccurrenceCheck();
    return check && check.nextCheckAtMs <= nowMs ? check : null;
  }

  nextWakeAtMs() {
    const values = [this.nextActive()?.nextRunAtMs, this.nextOccurrenceCheck()?.nextCheckAtMs, this.nextOccurrenceCleanupAtMs()]
      .filter((value) => Number.isSafeInteger(value));
    return values.length ? Math.min(...values) : null;
  }

  nextOccurrenceCleanupAtMs() {
    const values = this.state.timer_occurrence_checks.filter((check) => check.status === 'exhausted')
      .map((check) => check.nextCheckAtMs + OCCURRENCE_CHECK_RETENTION_MS + 1);
    return values.length ? Math.min(...values) : null;
  }

  pruneOccurrenceChecks(nowMs) {
    return this.mutate((state) => {
      state.timer_occurrence_checks = state.timer_occurrence_checks.filter((check) =>
        check.status !== 'exhausted' || check.nextCheckAtMs >= nowMs - OCCURRENCE_CHECK_RETENTION_MS);
    });
  }

  create(input) {
    return this.mutate((state) => this.insertTimer(state, input));
  }

  insertTimer(state, { timerId = `tm_${randomUUID().replaceAll('-', '').slice(0, 24)}`, createdAtMs = Date.now(), ...input }) {
    const existing = state.timers.find((timer) =>
      timer.createdFromSource === input.createdFromSource && timer.createdFromEventId === input.createdFromEventId);
    if (existing) return existing;
    if (state.timers.some((timer) => timer.timerId === timerId)) throw new Error('Timer id already exists');
    const timer = { ...input, timerId, createdAtMs, lastRunAtMs: null, runCount: 0 };
    state.timers.push(timer);
    return timer;
  }

  defer(occurrenceId, input) {
    return this.mutate((state) => {
      const check = state.timer_occurrence_checks.find((item) => item.occurrenceId === occurrenceId);
      if (!check || check.status === 'completed') throw new Error('The reminder occurrence is no longer pending.');
      const previous = check.event.data.timer.deferred_timer;
      const timer = previous ?? this.insertTimer(state, input);
      check.event.data.timer.deferred_timer = timer;
      return { timer, duplicate: Boolean(previous) };
    });
  }

  cancel(timerId, keepOccurrence = null) {
    return this.mutate((state) => {
      const count = state.timers.length;
      const checks = state.timer_occurrence_checks.length;
      state.timers = state.timers.filter((timer) => timer.timerId !== timerId);
      state.timer_occurrence_checks = state.timer_occurrence_checks.filter((check) => check.occurrenceId === keepOccurrence || !check.occurrenceId.startsWith(`${timerId}:`));
      return state.timers.length < count || state.timer_occurrence_checks.length < checks;
    });
  }

  finishOccurrence(timer, { scheduledTimeMs, completedAtMs, runCount }) {
    return this.mutate((state) => {
      const current = state.timers.find((entry) => entry.timerId === timer.timerId);
      if (!current) return null;
      const nextRunAtMs = timer.maxRuns !== null && runCount >= timer.maxRuns
        ? null : TimerSchedule.nextAfter(timer.schedule, completedAtMs);
      if (nextRunAtMs === null) {
        state.timers = state.timers.filter((entry) => entry.timerId !== timer.timerId);
        return null;
      }
      Object.assign(current, { nextRunAtMs, lastRunAtMs: scheduledTimeMs, runCount });
      return current;
    });
  }

  createOccurrenceCheck({ occurrenceId, eventId, nextCheckAtMs, event, timer = null }) {
    return this.mutate((state) => {
      if (timer && !state.timers.some((current) =>
        current.timerId === timer.timerId && current.nextRunAtMs === timer.nextRunAtMs)) return null;
      let check = state.timer_occurrence_checks.find((entry) => entry.occurrenceId === occurrenceId);
      if (!check) {
        check = { occurrenceId, eventId, nextCheckAtMs, event, status: 'pending', attempt: 0 };
        state.timer_occurrence_checks.push(check);
      }
      return check;
    });
  }

  markOccurrenceCompleted(occurrenceId) {
    return this.mutate((state) => {
      const check = state.timer_occurrence_checks.find((entry) => entry.occurrenceId === occurrenceId);
      if (check) check.status = 'completed';
      return check ?? null;
    });
  }

  deleteOccurrenceCheck(occurrenceId) {
    return this.mutate((state) => {
      const count = state.timer_occurrence_checks.length;
      state.timer_occurrence_checks = state.timer_occurrence_checks.filter((check) => check.occurrenceId !== occurrenceId);
      return state.timer_occurrence_checks.length < count;
    });
  }

  rescheduleOccurrenceCheck(occurrenceId, { attempt, nextCheckAtMs }) {
    return this.mutate((state) => {
      const check = state.timer_occurrence_checks.find((entry) => entry.occurrenceId === occurrenceId);
      if (check && check.status !== 'completed') Object.assign(check, {
        status: attempt >= MAX_OCCURRENCE_CHECK_ATTEMPTS ? 'exhausted' : 'pending', attempt, nextCheckAtMs,
      });
      return check ?? null;
    });
  }
}
