import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OVUnavailableError } from './ov-connection.mjs';
import { MAX_OCCURRENCE_CHECK_ATTEMPTS, OCCURRENCE_CHECK_RETENTION_MS, TimerSchedule } from './timers.mjs';

const SNAPSHOT_KEY = 'ov_timers_snapshot';
const WRITE_BACKOFF_MS = [500, 2_000];
const MAX_CONFLICTS = 3;
const UNSUPPORTED = 'Timers need OpenViking 0.5.4 or later: this server cannot write a file conditionally, so nothing was saved.';
const unsupportedError = () => Object.assign(new OVUnavailableError(UNSUPPORTED), { unsupported: true });

// OpenViking forbids fields it does not know instead of ignoring them.
const unknownFields = (error) => [400, 422].includes(error.httpStatus) && /Extra inputs are not permitted/i.test(error.message);

const digest = (content) => createHash('sha256').update(content, 'utf8').digest('hex');
function parseState(content) {
  const state = JSON.parse(content);
  if (!Array.isArray(state?.timers) || !Array.isArray(state.timer_occurrence_checks)
    || !state.timers.every((timer) => typeof timer?.timerId === 'string' && Number.isSafeInteger(timer.nextRunAtMs))
    || !state.timer_occurrence_checks.every((check) => typeof check?.occurrenceId === 'string'
      && Number.isSafeInteger(check.nextCheckAtMs))) throw new Error('Invalid timer state');
  return state;
}

function uncertainWrite(error) {
  const status = error.httpStatus;
  return !error.unsupported && (status === undefined || status === 408 || status >= 500 || (status >= 200 && status < 300));
}

export class OVTimerRepository {
  constructor(client, instanceId, { store = null, logger = null,
    sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(instanceId)) throw new Error('OV timers require a valid instance id');
    this.client = client;
    this.store = store;
    this.logger = logger;
    this.sleep = sleep;
    // OV resolves ~ using the authenticated identity, including API keys.
    // Keep the instance directory even when two instances choose to share a user.
    this.root = `viking://~/resources/superagent/${instanceId}`;
    this.uri = `${this.root}/timers-state.json`;
    this.state = { timers: [], timer_occurrence_checks: [] };
    // SHA-256 of the stored content this state came from. Null only while this
    // instance has never seen the file: that alone makes "not found" mean "empty".
    this.base = null;
    this.snapshotPersisted = false;
    this.missing = false;
    this.conditionsUnsupported = false;
    // OpenViking before `content/write` took conditions: only batch-write has them.
    this.batchOnly = false;
    this.needsRefresh = false;
    this.barrier = Promise.resolve();
  }

  // No state file was ever read or written here: "no timers" is what OV said,
  // not what this instance knows.
  get unconfirmed() { return this.base === null; }

  run(operation) {
    const work = this.barrier.then(operation);
    this.barrier = work.catch(() => {});
    return work;
  }

  load() {
    return this.run(() => this.readState());
  }

  accept(state, content, hash = digest(content)) {
    if (this.base !== hash) this.snapshotPersisted = false;
    this.state = state;
    this.base = hash;
    this.missing = false;
    this.needsRefresh = false;
    const namespace = this.client.namespace;
    if (!this.store || !namespace || this.snapshotPersisted) return;
    try {
      this.store.setMetaJson(SNAPSHOT_KEY, { uri: this.uri, namespace, content });
      this.snapshotPersisted = true;
    } catch {
      // Do not turn an acknowledged OV write into a failed mutation.
      this.logger?.warn?.('timer_snapshot_save_failed');
    }
  }

  // The local copy belongs to this backend and authenticated identity. It is
  // only evidence of prior state and is never used to write anything to OV.
  recall() {
    if (this.base !== null) return true;
    const namespace = this.client.namespace;
    if (!namespace) return false;
    const saved = this.store?.getMetaJson(SNAPSHOT_KEY);
    if (!saved || saved.uri !== this.uri || saved.namespace !== namespace) return false;
    try {
      this.state = parseState(saved.content);
      this.base = digest(saved.content);
      this.snapshotPersisted = true;
    } catch {
      this.logger?.warn?.('timer_snapshot_invalid');
    }
    // Even a damaged copy is evidence that there used to be a file here.
    return true;
  }

  async readState() {
    // Until this read settles, nothing may be written or fired from the state.
    this.needsRefresh = true;
    // The daemon may have started while OV was down: learn whose state this is first.
    if (this.client.namespace === null) await this.client.check();
    let content;
    try {
      content = (await this.client.json(`/api/v1/content/read?uri=${encodeURIComponent(this.uri)}&offset=0&limit=-1&raw=true`)).result;
    } catch (error) {
      if (error.httpStatus !== 404) throw error;
      if (!this.recall()) {
        await this.recheckConditions();
        this.needsRefresh = false;
        return this;
      }
      if (!this.missing) this.logger?.warn?.('timer_state_missing', { timers: this.state.timers.length, errorCode: error.ovCode ?? null });
      this.missing = true;
      // No httpStatus: to its callers this is an outage, not a refused request.
      throw Object.assign(new OVUnavailableError('OpenViking does not return the timer state this instance stored; timers are kept and paused'), {
        storageStatus: error.httpStatus,
      });
    }
    let state;
    try { state = parseState(content); } catch {
      this.recall();
      throw new OVUnavailableError('OV timer state is malformed; timers are paused');
    }
    await this.recheckConditions();
    this.accept(state, content);
    return this;
  }

  async recheckConditions() {
    if (!this.conditionsUnsupported) return;
    const supported = await this.supportsConditions();
    if (supported === false) throw unsupportedError();
    if (supported !== true) throw new OVUnavailableError('Could not verify OpenViking timer write support; timers are paused');
  }

  // The mutually exclusive conditions must fail request validation. Give the
  // probe no valid storage target even if a server ignores unknown fields.
  async supportsConditions() {
    try {
      await this.send('', { uri: '', content: '', mode: 'replace', if_absent: true, expected_sha256: '0'.repeat(64) });
    } catch (error) {
      if (error.unsupported) {
        this.conditionsUnsupported = true;
        this.needsRefresh = true;
        return false;
      }
      if ([400, 422].includes(error.httpStatus) && /if_absent cannot be combined with expected_sha256/i.test(error.message)) {
        this.conditionsUnsupported = false;
        return true;
      }
    }
    return null;
  }

  // The scheduler never searches this file. Do not hold the write lock for indexing.
  async send(root, operation) {
    if (!this.batchOnly) {
      try {
        return await this.client.json('/api/v1/content/write', { ...operation, defer_processing: true, wait: false });
      } catch (error) {
        if (!unknownFields(error)) throw error;
        // Refused with the request body, so nothing was written.
      }
    }
    const result = await this.sendBatch(root, operation);
    this.batchOnly = true;
    return result;
  }

  async sendBatch(root, operation) {
    try {
      return await this.client.json('/api/v1/content/batch-write', {
        root_uri: root, operations: [operation], defer_processing: true, wait: false,
      });
    } catch (error) {
      if (error.routeNotFound || unknownFields(error)) throw unsupportedError();
      throw error;
    }
  }

  async write(operation) {
    try {
      return await this.send(this.root, operation);
    } catch (error) {
      // Only batch-write needs an existing directory, and only a storage
      // NOT_FOUND on the first write warrants creating it.
      if (!operation.if_absent || error.httpStatus !== 404 || error.ovCode !== 'NOT_FOUND') throw error;
      await this.client.json('/api/v1/fs/mkdir', { uri: this.root }).catch((failure) => {
        if (failure.httpStatus !== 409) throw failure;
      });
      return this.send(this.root, operation);
    }
  }

  mutate(change) {
    return this.run(async () => {
      if (this.needsRefresh) await this.readState();
      // A lost response may have committed; do not run that change twice.
      const sent = new Map();
      let waits = 0;
      let conflicts = 0;
      let uncertain = false;
      rebase: while (true) {
        const state = structuredClone(this.state);
        const result = change(state);
        if (isDeepStrictEqual(state, this.state)) return result;
        const content = JSON.stringify(state);
        const hash = digest(content);
        const operation = { uri: this.uri, content, mode: 'replace',
          ...(this.base === null ? { if_absent: true } : { expected_sha256: this.base }) };
        sent.set(hash, result);
        while (true) {
          try {
            await this.write(operation);
            break;
          } catch (error) {
            const status = error.httpStatus;
            const conflict = status === 409 && error.conflictType !== 'path_busy';
            uncertain ||= uncertainWrite(error);
            if (conflict && conflicts < MAX_CONFLICTS) {
              conflicts += 1;
              await this.readState();
              if (sent.has(this.base)) return sent.get(this.base);
              continue rebase;
            }
            // Busy/retryable writes keep both the content and its condition.
            if (!conflict && (status === 409 || status === 429 || uncertainWrite(error)) && waits < WRITE_BACKOFF_MS.length) {
              await this.sleep(WRITE_BACKOFF_MS[waits++]);
              continue;
            }
            if (uncertain && !error.unsupported) {
              try { await this.readState(); } catch { /* keep the write failure */ }
              if (!this.needsRefresh && sent.has(this.base)) return sent.get(this.base);
            }
            if (error.unsupported) this.conditionsUnsupported = true;
            this.needsRefresh = true;
            throw error;
          }
        }
        this.accept(state, content, hash);
        return result;
      }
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
      // Already moved on, by an earlier attempt or another writer: never back.
      if (current.nextRunAtMs !== timer.nextRunAtMs) return current;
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
      if (check && check.status !== 'completed' && attempt >= check.attempt) Object.assign(check, {
        status: attempt >= MAX_OCCURRENCE_CHECK_ATTEMPTS ? 'exhausted' : 'pending', attempt, nextCheckAtMs,
      });
      return check ?? null;
    });
  }
}
