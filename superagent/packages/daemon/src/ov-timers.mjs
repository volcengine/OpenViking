import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { OVUnavailableError } from './ov-connection.mjs';
import { MAX_OCCURRENCE_CHECK_ATTEMPTS, OCCURRENCE_CHECK_RETENTION_MS, TimerSchedule } from './timers.mjs';

const SNAPSHOT_KEY = 'ov_timers_snapshot';
const WRITE_BACKOFF_MS = [500, 2_000];
const MAX_CONFLICTS = 3;
const WRITE_ROUTE = '/api/v1/content/write';
const VERSION_CONFLICT = 'timestamp_version_mismatch';
// Beyond the supported millisecond timestamp range. A probe must never replace content.
const ABSENCE_PROBE_VERSION = Number.MAX_SAFE_INTEGER;
const UNSUPPORTED = 'Conditional timer writes need OpenViking 0.5.9 or later. Upgrade OpenViking or turn off OV_SUPERAGENT_OV_TIMER_CAS.';
const unsupportedError = () => Object.assign(new OVUnavailableError(UNSUPPORTED), { unsupported: true });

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
  constructor(client, instanceId, { store = null, logger = null, cas = false,
    sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); }) } = {}) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(instanceId)) throw new Error('OV timers require a valid instance id');
    this.client = client;
    this.store = store;
    this.logger = logger;
    this.sleep = sleep;
    // OV resolves ~ using the authenticated identity, including API keys.
    // Keep the instance directory even when two instances choose to share a user.
    this.uri = `viking://~/resources/superagent/${instanceId}/timers-state.json`;
    this.state = { timers: [], timer_occurrence_checks: [] };
    // SHA-256 of the stored content this state came from. Null only while this
    // instance has never seen the file: that alone makes "not found" mean "empty".
    this.base = null;
    this.snapshotPersisted = false;
    this.missing = false;
    this.cas = cas;
    this.timestampVersion = null;
    this.casVerified = false;
    this.writeProcessing = { defer_processing: true };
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

  accept(state, content, hash = digest(content), timestampVersion = null) {
    if (this.base !== hash) this.snapshotPersisted = false;
    this.state = state;
    this.base = hash;
    this.missing = false;
    this.timestampVersion = timestampVersion;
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
    let response;
    try {
      const meta = this.cas ? '&with_meta=true' : '';
      response = await this.client.json(`/api/v1/content/read?uri=${encodeURIComponent(this.uri)}&offset=0&limit=-1&raw=true${meta}`);
    } catch (error) {
      if (error.httpStatus !== 404) throw error;
      if (!this.recall()) {
        await this.verifyCas();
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
    const { result: content, meta } = response;
    let state;
    try { state = parseState(content); } catch {
      this.recall();
      throw new OVUnavailableError('OV timer state is malformed; timers are paused');
    }
    const version = meta?.timestamp_version;
    const validVersion = Number.isSafeInteger(version) && version >= 0 && version < ABSENCE_PROBE_VERSION;
    this.accept(state, content, digest(content), validVersion ? version : null);
    await this.verifyCas();
    if (this.cas && !validVersion) throw new OVUnavailableError('OV timer state has no usable timestamp version; timers are paused');
    this.needsRefresh = false;
    return this;
  }

  async verifyCas() {
    if (!this.cas || this.casVerified) return;
    // Invalid version and no storage target, even if a server ignores unknown fields.
    try {
      await this.client.json(WRITE_ROUTE, { uri: '', content: '', expected_timestamp_version: -1 });
    } catch (error) {
      if ([400, 422].includes(error.httpStatus)) {
        if (error.timestampVersionError === 'extra_forbidden') throw unsupportedError();
        if (error.timestampVersionError === 'greater_than_equal') {
          this.casVerified = true;
          return;
        }
      }
      if ([401, 403].includes(error.httpStatus)) {
        // A denial of the empty-URI probe blocks only conditional timers.
        throw new OVUnavailableError(`OpenViking rejected the timer CAS probe (HTTP ${error.httpStatus}); timers are paused`);
      }
      if (error.httpStatus !== 404 && ![400, 422].includes(error.httpStatus)) throw error;
    }
    throw new OVUnavailableError('Could not verify OpenViking timestamp writes; timers are paused');
  }

  async sendWrite(operation) {
    // Keep semantic summaries off when falling back from deferred processing.
    // Drop each option only when OV explicitly rejects it, and never wait for indexing.
    while (true) {
      const payload = { ...operation, wait: false, ...this.writeProcessing };
      try {
        return await this.client.json(WRITE_ROUTE, payload);
      } catch (error) {
        if (![400, 422].includes(error.httpStatus)) throw error;
        if (error.timestampVersionError === 'extra_forbidden') throw unsupportedError();
        if (this.writeProcessing.defer_processing && error.deferProcessingError === 'extra_forbidden') {
          this.writeProcessing = { processing_mode: 'vectors_only' };
        } else if (this.writeProcessing.processing_mode && error.processingModeError === 'extra_forbidden') {
          this.writeProcessing = {};
        } else throw error;
      }
    }
  }

  async write(operation) {
    if (!this.cas || operation.expected_timestamp_version !== undefined) return this.sendWrite(operation);
    if (!this.unconfirmed) throw new OVUnavailableError('OV timer state has no usable timestamp version; timers are paused');
    // #9075 has no atomic create-if-absent. The guarded empty append is a
    // non-replacing probe; require both its explicit null and a fresh missing read.
    try {
      await this.sendWrite({ ...operation, mode: 'append', content: '', expected_timestamp_version: ABSENCE_PROBE_VERSION });
    } catch (error) {
      if (error.httpStatus !== 409 || error.conflictType !== VERSION_CONFLICT || error.actualTimestampVersion !== null) throw error;
      await this.readState();
      if (!this.unconfirmed) throw error;
      return this.sendWrite(operation);
    }
    throw new OVUnavailableError('Could not confirm OV timer state is absent; nothing was replaced');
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
        const before = this.base;
        const conditional = this.cas && this.timestampVersion !== null;
        const operation = { uri: this.uri, content, mode: 'replace',
          ...(conditional ? { expected_timestamp_version: this.timestampVersion } : {}) };
        sent.set(hash, result);
        while (true) {
          try {
            await this.write(operation);
            break;
          } catch (error) {
            const status = error.httpStatus;
            const conflict = this.cas && status === 409 && error.conflictType === VERSION_CONFLICT;
            const ambiguous = uncertainWrite(error);
            uncertain ||= ambiguous;
            if (conflict && conflicts < MAX_CONFLICTS) {
              conflicts += 1;
              await this.readState();
              if (sent.has(this.base)) return sent.get(this.base);
              continue rebase;
            }
            // A busy write was rejected, and a conditional retry still checks its original version.
            const busy = status === 429 || (status === 409 && (!error.conflictType || error.conflictType === 'path_busy'));
            const canRetry = (busy || ambiguous) && waits < WRITE_BACKOFF_MS.length;
            if (canRetry && (conditional || (busy && (this.cas || !uncertain)))) {
              await this.sleep(WRITE_BACKOFF_MS[waits++]);
              continue;
            }
            if (uncertain && !error.unsupported) {
              // Once a legacy write is ambiguous, read after each backoff before resending.
              // Unreadable state (including a 404 at first creation) is not a known base.
              const retryAfterRead = canRetry && !this.cas && before !== null;
              if (retryAfterRead) await this.sleep(WRITE_BACKOFF_MS[waits++]);
              try { await this.readState(); } catch { /* keep the write failure */ }
              if (!this.needsRefresh) {
                if (sent.has(this.base)) return sent.get(this.base);
                if (retryAfterRead && this.base === before) continue;
              }
            }
            if (error.unsupported) this.casVerified = false;
            this.needsRefresh = true;
            throw error;
          }
        }
        this.accept(state, content, hash);
        if (this.cas) {
          // Acknowledged writes stay successful even when the version read fails.
          try { await this.readState(); } catch { /* stays paused until the next read */ }
        } else {
          this.needsRefresh = false;
        }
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

  saveProgress(occurrenceId, progress) {
    return this.mutate((state) => {
      const check = state.timer_occurrence_checks.find((entry) => entry.occurrenceId === occurrenceId);
      if (!check || check.status === 'completed' || (check.progress?.version ?? 0) !== progress.version - 1) return false;
      check.progress = progress;
      return true;
    });
  }

  markOccurrenceCompleted(occurrenceId, version) {
    return this.mutate((state) => {
      const check = state.timer_occurrence_checks.find((entry) => entry.occurrenceId === occurrenceId);
      if (version !== undefined && check?.progress?.version !== version) return null;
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
