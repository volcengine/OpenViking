// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// An instance as a process: what pm2 says about it, the release it runs next
// to the one installed, its log files, and starting, stopping, restarting and
// upgrading it. Nothing here asks the instance's daemon for anything: pm2 and
// the release directory are the console's own ground, and the four actions are
// the jobs `ovsa restart` and `ovsa upgrade` already hand to this process
// (../server.mjs), run one at a time.

import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { loadWorkerProfiles, validateWorkerProfiles } from '../../../daemon/src/worker-profiles.mjs';
import { getRuntimeDefinition, RUNTIME_IDS } from '../../../daemon/src/runtime-catalog.mjs';
import { updateManifest } from '../../../daemon/src/deployment-manifest.mjs';
import * as platform from '../../../daemon/src/platform/index.mjs';
import { redactSensitive } from '../../../daemon/src/logger.mjs';
import { cleanPm2ControlEnv, pm2Processes, releaseOfRunningProcess } from '../pm2.mjs';
import { currentRelease, readReleaseMetadata } from '../publisher.mjs';
import { defaultReleaseLink } from '../targets.mjs';

const execFile = promisify(platform.execFile);
const require = createRequire(import.meta.url);
const { resolveDeploymentManifestPath, SCHEDULERS } = require('../../../../deployment-config.cjs');

// What one read of a log returns at most: the end of the file, whole lines.
const LOG_BYTES = 128 * 1024;
const LOG_LINES = 400;
const LINE_CHARS = 4_000;
const ERROR_CHARS = 600;
const PM2_LIST_MS = 500;
const PM2_IDLE_LIST_MS = 3_000;
const LOG_PATH_TTL_MS = 30_000;
const STREAMS = { out: 'pm_out_log_path', err: 'pm_err_log_path' };
// pm2's own states, and two of ours: the app is not in pm2's list (`absent`),
// or pm2 could not be asked (`unknown`).
const STATES = new Set(['online', 'stopped', 'stopping', 'launching', 'errored', 'one-launch-status', 'waiting restart']);
export const SERVICE_ACTIONS = ['start', 'stop', 'restart', 'upgrade'];

// The API answers with this status and code.
export class ServiceError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

const profileRevision = (profiles) => createHash('sha256').update(JSON.stringify(profiles)).digest('hex');

export function workerProfileSettings(agent, writable, restartAvailable) {
  const profiles = agent.workerProfiles;
  const editable = writable && restartAvailable && agent.scheduler === 'workers';
  return {
    writable, editable,
    profiles: writable ? profiles : profiles.map(({ id, description, runtime, model, effort }) =>
      ({ id, description, runtime, model, effort })),
    revision: editable ? profileRevision(profiles) : null,
    runtimes: RUNTIME_IDS.map((id) => getRuntimeDefinition(id)).filter((def) => def.capabilities.worker)
      .map(({ id, models, efforts }) => ({ id, models, efforts })),
  };
}

const appOf = (agent) => `superagent-${agent.id}`;

// A release's version as its metadata names it, else its directory's name.
async function versionOf(release) {
  if (!release) return null;
  return (await readReleaseMetadata(release).catch(() => null))?.version || path.basename(release);
}

// A job as the page shows it. The record's result names apps and release
// paths; the page needs how it went for this instance.
function jobView(job, app) {
  const result = job.result ?? {};
  return {
    id: job.id,
    action: job.action,
    all: job.target === 'all',
    status: job.status,
    phase: job.status === 'running' ? job.phase ?? null : null,
    createdAt: Date.parse(job.createdAt),
    finishedAt: job.finishedAt ? Date.parse(job.finishedAt) : null,
    // pm2's own words, without where its log file is: the page shows the log itself.
    error: job.error ? redactSensitive(job.error).replace(/,?\s*error_log=[^,)]*/g, '').slice(0, ERROR_CHARS) : null,
    result: job.status === 'succeeded' ? {
      version: result.version ?? null,
      // Already running (start) or already on the release (upgrade): left alone.
      unchanged: (result.skipped ?? []).includes(app),
      published: result.published === true,
      skippedOlder: result.skippedOlder === true,
      staleVersion: result.staleVersion ?? null,
      restartsConsole: result.restartsConsole === true,
      // The agent CLIs an upgrade updated on the way.
      runtimes: (result.runtimes ?? []).map(({ label, from, version }) => `${label} ${from} → ${version}`),
    } : null,
  };
}

// A log line as the page shows it. The daemon writes one JSON record a line
// (logger.mjs); anything else (a stack trace, a runtime's own output) is text.
function logLine(text) {
  const clean = redactSensitive(text.replace(/\r$/, '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, ''));
  if (clean.startsWith('{')) {
    try {
      const { time, level, message, ...fields } = JSON.parse(clean);
      if (typeof message === 'string') {
        const rest = Object.keys(fields).length ? JSON.stringify(fields) : '';
        return {
          at: Date.parse(time) || null,
          level: typeof level === 'string' ? level : null,
          text: message.slice(0, LINE_CHARS),
          detail: rest.length > LINE_CHARS ? `${rest.slice(0, LINE_CHARS)}…` : rest,
        };
      }
    } catch {}
  }
  const line = { at: null, level: null, text: clean, detail: '' };
  if (clean.length > LINE_CHARS) {
    line.text = `${clean.slice(0, LINE_CHARS)}…`;
    if (clean.trimStart().startsWith('[')) {
      try { line.jsonArray = Array.isArray(JSON.parse(clean)); } catch {}
    }
  }
  return line;
}

// A bounded window of complete lines. Cursors point to byte boundaries so
// pages do not duplicate or split multibyte text when prepending history.
async function readTail(file, after, before) {
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    if (error?.code === 'ENOENT') return { missing: true, continues: false, previous: null, next: 0, lines: [] };
    throw new ServiceError(503, 'log_unreadable');
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ServiceError(503, 'log_unreadable');
    const { size } = info;
    if (before !== null && before > size) throw new ServiceError(409, 'log_cursor_stale');
    const end = before ?? size;
    const continues = before === null && after !== null && after <= size && size - after <= LOG_BYTES;
    const start = continues ? after : Math.max(0, end - LOG_BYTES);
    // Look back one byte to preserve the first line when start is aligned.
    const offset = !continues && start > 0 ? start - 1 : start;
    const buffer = Buffer.alloc(end - offset);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
    const data = buffer.subarray(0, bytesRead);
    const first = offset === start ? 0 : (data.indexOf(10) + 1 || bytesRead);
    const positions = [];
    let endOfLine = data.indexOf(10, first);
    while (endOfLine !== -1) {
      positions.push(endOfLine + 1);
      endOfLine = data.indexOf(10, endOfLine + 1);
    }
    const next = continues && positions.length > LOG_LINES ? positions[LOG_LINES - 1] : positions.at(-1) ?? first;
    const from = !continues && positions.length > LOG_LINES ? positions[positions.length - LOG_LINES - 1] : first;
    const previous = positions.length ? offset + from : start;
    const lines = data.subarray(from, next).toString('utf8').split('\n').slice(0, -1);
    return { missing: false, continues, previous: previous > 0 ? previous : null, next: offset + next, lines };
  } finally {
    await handle.close();
  }
}

// `jobs`: the console's job runner (createUpgradeServer().jobs), or null in a
// console that only reads.
export function createService({
  env = process.env,
  jobs = null,
  releaseLink = env.OV_SUPERAGENT_CONSOLE_RELEASE_LINK || defaultReleaseLink(platform.homeDir(env) || undefined),
  pm2Bin = env.PM2_BIN || 'pm2',
  execFileImpl = execFile,
  listMs = undefined,
} = {}) {
  const baseDir = path.dirname(path.resolve(releaseLink));
  const explicitListMs = typeof listMs === 'number';
  const activeListMs = explicitListMs ? listMs : PM2_LIST_MS;
  const idleListMs = explicitListMs ? listMs : PM2_IDLE_LIST_MS;
  const logPathTtlMs = activeListMs === 0 ? 0 : Math.max(idleListMs, LOG_PATH_TTL_MS);
  // A page that follows a job asks every second, and every open page asks:
  // one `pm2 jlist` answers all of them for a moment (longer when idle).
  let listed = null;
  const logPaths = new Map(); // `${agent.id}:${stream}` -> { file, at, settledKey }
  const invalidateProcessCache = () => {
    listed = null;
    logPaths.clear();
  };
  const jobSettlementKey = () => {
    let count = 0;
    let latest = 0;
    for (const job of jobs?.list?.() ?? []) {
      const at = Date.parse(job?.finishedAt ?? '');
      if (Number.isFinite(at)) {
        count += 1;
        if (at > latest) latest = at;
      }
    }
    return `${count}:${latest}`;
  };
  const processes = () => {
    const busy = Boolean(jobs?.busy?.());
    const settledKey = jobSettlementKey();
    // Invalidate cached process and log-path snapshots whenever a job starts,
    // settles, or completes (including jobs started outside act/changeScheduler).
    if (listed && (listed.busy !== busy || listed.settledKey !== settledKey)) {
      invalidateProcessCache();
    }
    const ttl = busy ? activeListMs : idleListMs;
    if (!listed || Date.now() - listed.at >= ttl) {
      const entry = {
        at: Date.now(),
        busy,
        settledKey,
        list: pm2Processes({ pm2Bin, execFileImpl, pm2Env: cleanPm2ControlEnv(env) }).catch(() => null),
      };
      listed = entry;
      // Never retain a failed pm2 query for the idle TTL: let the next read retry.
      entry.list.then((result) => {
        if (result === null && listed === entry) listed = null;
      });
    }
    return listed.list;
  };
  const findProcess = async (agent) => {
    const list = await processes();
    return { asked: list !== null, info: list?.find((item) => item?.name === appOf(agent)) ?? null };
  };
  const fallbackLogPath = (agent, stream) => path.join(
    env.PM2_HOME || path.join(baseDir, 'pm2'), 'logs', `${appOf(agent)}-${stream === 'err' ? 'error' : 'out'}.log`,
  );

  function editAndRestart(agent, edit) {
    if (!jobs) throw new ServiceError(503, 'control_unavailable');
    const started = jobs.start('restart', agent.id, {
      beforeStart: () => {
        try {
          updateManifest(resolveDeploymentManifestPath(env), (value, deployment) => {
            const index = deployment.agents.findIndex(({ id }) => id === agent.id);
            if (index < 0) throw new ServiceError(404, 'instance_not_found');
            edit(value.agents[index], deployment.agents[index]);
          });
        } catch (error) {
          if (error instanceof ServiceError) throw error;
          throw new ServiceError(409, 'router_config_not_saved');
        }
      },
    });
    if (started.refused) throw new ServiceError(started.refused === 'busy' ? 409 : 503, started.refused === 'busy' ? 'busy' : 'console_restarting');
    invalidateProcessCache();
    return { job: jobView(started.job, appOf(agent)) };
  }

  return {
    // { writable, controllable, process, installed, job, busy }.
    async read(agent, { writable = false } = {}) {
      const app = appOf(agent);
      const { asked, info } = await findProcess(agent);
      const status = info?.pm2_env?.status;
      // pm2 names the script by the path the ecosystem file gave it, which is the
      // real one where the install directory is reached through a link (a linked home).
      const runs = await releaseOfRunningProcess(baseDir, info);
      const installed = await currentRelease(baseDir).catch(() => null);
      const mine = (jobs?.list() ?? []).filter((job) => job.target === agent.id || job.target === 'all');
      const job = mine.find((item) => item.status === 'running') ?? mine.at(-1) ?? null;
      const busy = jobs?.busy() ?? null;
      return {
        writable,
        // Process control is independent of automatic upgrades.
        controllable: Boolean(jobs),
        upgradeAvailable: Boolean(jobs) && jobs.upgradeAvailable !== false,
        process: {
          state: !asked ? 'unknown' : !info ? 'absent' : STATES.has(status) ? status : 'unknown',
          since: status === 'online' ? Number(info.pm2_env.pm_uptime) || null : null,
          restarts: Number(info?.pm2_env?.restart_time) || 0,
          // null when pm2 knows the app only through `current`.
          version: runs ? await versionOf(path.join(baseDir, 'releases', runs)) : null,
        },
        installed: { version: await versionOf(installed) },
        job: job ? jobView(job, app) : null,
        // What keeps an action from starting now: another instance's job
        // (`job`), the console updating itself or about to restart.
        busy: busy === null || busy === job?.id ? null : /^(updating|restarting)$/.test(busy) ? busy : 'job',
      };
    },

    // Starts the job; 409 `busy` while another runs.
    act(agent, action, { all = false } = {}) {
      if (!jobs) throw new ServiceError(503, 'control_unavailable');
      const started = jobs.start(action, all && action === 'upgrade' ? 'all' : agent.id);
      if (started.refused === 'upgrade_unavailable') throw new ServiceError(403, 'upgrade_unavailable');
      if (started.refused) throw new ServiceError(started.refused === 'busy' ? 409 : 503, started.refused === 'busy' ? 'busy' : 'console_restarting');
      invalidateProcessCache();
      return { job: jobView(started.job, appOf(agent)) };
    },

    changeScheduler(agent, { scheduler, expected }) {
      if (!SCHEDULERS.includes(scheduler) || !SCHEDULERS.includes(expected)) throw new ServiceError(400, 'invalid_body');
      return editAndRestart(agent, (entry, current) => {
        if (current.scheduler !== expected) throw new ServiceError(409, 'router_settings_changed');
        entry.scheduler = scheduler;
      });
    },

    changeWorkerProfiles(agent, { profiles, expected }) {
      return editAndRestart(agent, (entry, current) => {
        if (current.scheduler !== 'workers' || profileRevision(current.workerProfiles) !== expected) {
          throw new ServiceError(409, 'router_settings_changed');
        }
        try {
          validateWorkerProfiles(profiles);
        } catch {
          throw new ServiceError(400, 'invalid_worker_profiles');
        }
        // Only the local manifest may introduce file references. A web request
        // must never cause the daemon to read an arbitrary file as role text.
        for (const profile of profiles) {
          const prior = current.workerProfiles.find((item) => item.id === profile.id);
          if ((profile.instructionsFile && profile.instructionsFile !== prior?.instructionsFile)
            || profile.skills?.some((skill) => /[\\/]/.test(skill) && !prior?.skills?.includes(skill))) {
            throw new ServiceError(400, 'local_profile_path');
          }
        }
        try {
          loadWorkerProfiles(JSON.stringify(profiles));
        } catch {
          throw new ServiceError(400, 'worker_profile_files');
        }
        if (profiles.length) entry.workerProfiles = profiles;
        else delete entry.workerProfiles;
      });
    },

    // The end of one of the instance's two log files, or with `after` (the
    // `next` of the read before) what was written since.
    async logs(agent, { stream = 'out', after = null, before = null } = {}) {
      const key = `${agent.id}:${stream}`;
      const settledKey = jobSettlementKey();
      const cached = logPathTtlMs > 0 ? logPaths.get(key) : null;
      let tail = null;
      if (cached && cached.settledKey === settledKey && Date.now() - cached.at < logPathTtlMs) {
        tail = await readTail(cached.file, after, before);
        if (tail.missing) {
          logPaths.delete(key);
          tail = null;
        }
      }
      if (!tail) {
        const { info } = await findProcess(agent);
        // pm2 names the files; an app it does not list still has its last ones.
        const file = info?.pm2_env?.[STREAMS[stream]] ?? fallbackLogPath(agent, stream);
        tail = await readTail(file, after, before);
        if (logPathTtlMs > 0 && !tail.missing) {
          logPaths.set(key, { file, at: Date.now(), settledKey });
        }
      }
      return {
        stream,
        missing: tail.missing,
        // False when this is not what follows `after`: the page starts over.
        continues: tail.continues,
        // Whether the file holds more before these lines.
        earlier: tail.previous !== null,
        ...(tail.previous !== null && { previous: tail.previous }),
        next: tail.next,
        lines: tail.lines.filter((line) => line.trim()).map(logLine),
      };
    },
  };
}
