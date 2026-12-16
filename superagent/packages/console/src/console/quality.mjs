// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { Worker } from 'node:worker_threads';
import { listStudies, resultFile, studyVersion } from './quality-study.mjs';
import { InstanceUnavailable } from './instance.mjs';

export function qualityWorker(workerData) {
  return new Promise((resolve,reject) => {
    const worker = new Worker(new URL('./quality-worker.mjs', import.meta.url),{workerData});
    worker.once('message',({error,data}) => error ? reject(new InstanceUnavailable(error)) : resolve(data));
    worker.once('error',reject);
    worker.once('exit',() => reject(new InstanceUnavailable('database_unreadable')));
  });
}

export function qualityWindow(archive,range,now=Date.now()) {
  const availableEnd = archive?.end ?? now;
  const availableStart = archive?.start ?? 0;
  const clamp = ms => Math.min(availableEnd,Math.max(availableStart,ms));
  const rolling = typeof range === 'number';
  const end = rolling ? availableEnd : clamp(range.end);
  const start = clamp(rolling ? end - range * 86400000 : range.start);
  return {availableEnd,availableStart,start,end};
}

// The overview and expanded results share the same validated scan. Send
// only what's needed to count and label rows until a result is opened.
export function qualityOverview(data) {
  const study = data.lifecycleStudy;
  if (!study) return data;
  const verdict = value => value && {verdict:value.verdict};
  const rows = study.rows.map(({seq,flags,review,counter,feedback}) => ({
    seq, flags, review:verdict(review), counter:verdict(counter), feedback:verdict(feedback),
  }));
  return {...data,lifecycleStudy:{...study,rows}};
}

// A scan may visit a month of logs. Keep SQLite off the request thread and
// coalesce concurrent reads. An immutable archive doesn't need a live TTL.
export function qualityReader(archive) {
  const cache = new Map();
  const read = (agent, range, study = '', rulesOnly = false) => {
    const original = resultFile(agent.dataDir,archive);
    const studies = rulesOnly ? [] : listStudies(original);
    // Browsing a saved endpoint never configures a new inference.
    if (!study && studies.length) study = studies[0].id;
    const file = !rulesOnly && study ? resultFile(agent.dataDir,archive,study) : null;
    const key = JSON.stringify([original,studies,range,study,file && studyVersion(file)]);
    const now = Date.now();
    const old = cache.get(key);
    if (old && now < old.expires) return old.result;
    const {availableEnd,availableStart,start,end} = qualityWindow(archive,range,now);
    const entry = { expires: Infinity };
    entry.result = qualityWorker({ dataDir: agent.dataDir, file, start, end, availableEnd, archive: Boolean(archive) }).then((data) => {
      if (!archive) entry.expires = Date.now() + 60000;
      return {...data,availableStart,availableEnd,study,studies};
    }).catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
    if (cache.size >= 6) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
    return entry.result;
  };
  read.clear = () => cache.clear();
  return read;
}
