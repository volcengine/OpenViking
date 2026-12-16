// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { Worker } from 'node:worker_threads';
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

// A scan may visit a month of logs. Keep SQLite off the request thread and
// coalesce concurrent reads. An immutable archive doesn't need a live TTL.
export function qualityReader(archive) {
  const cache = new Map();
  return (agent, range) => {
    const key = JSON.stringify([agent.dataDir,range]);
    const now = Date.now();
    const old = cache.get(key);
    if (old && now < old.expires) return old.result;
    const {availableEnd,availableStart,start,end} = qualityWindow(archive,range,now);
    const entry = { expires: Infinity };
    entry.result = qualityWorker({ dataDir: agent.dataDir, start, end, archive: Boolean(archive) }).then((data) => {
      if (!archive) entry.expires = Date.now() + 60000;
      return {...data,availableStart,availableEnd};
    }).catch((error) => {
      if (cache.get(key) === entry) cache.delete(key);
      throw error;
    });
    if (cache.size >= 6) cache.delete(cache.keys().next().value);
    cache.set(key, entry);
    return entry.result;
  };
}
