// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { parentPort, workerData } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { InstanceUnavailable, parseJson, withDatabase, clip } from './instance.mjs';
import { readStudy } from './quality-study.mjs';
import { collectEpisodes, countChecks, messagesInRange } from './quality-batch.mjs';
import { lifecycleSignals } from './quality-lifecycle.mjs';
import { auditLimit, isFeedback, isPriority, ruleCounts } from '../../console/quality-rules.js';
import { addressFact, isSearch, sourceFacts, routerInputUsage, toolName } from './quality-facts.mjs';
import { activitySignals, taskSignals, deliverySignals } from './quality-signals.mjs';
import { messageText } from './text.mjs';
import { redactSensitive } from '../../../daemon/src/logger.mjs';

const { start, end, availableEnd = end, archive } = workerData;

function summarize(turns) {
  return [...turns.values()].map(({ durations, ...stats }) => {
    durations.sort((a, b) => a - b);
    const p = (q) => durations[Math.ceil(durations.length * q) - 1] ?? null;
    return { ...stats, p50: p(.5), p95: p(.95) };
  });
}

function scan(reader) {
  const { db } = reader;
  db.exec('BEGIN');
  const {columns,messages,tasks,handback,reports,decisions,activities,unavailable} = sourceFacts(reader,start,end);
  const flags = new Map();
  function flag(seq, name, evidence) {
    if (!messages.has(seq)) return;
    if (!flags.has(seq)) flags.set(seq, {});
    flags.get(seq)[name] = evidence;
  }
  taskSignals({db,columns,start,end,flag,tasks,reports,unavailable});
  const lifecycle = lifecycleSignals({db,columns,start,end,flag,messages,unavailable});
  const observe = activitySignals(messages,flag);
  const nudges = new Map(), blocks = new Map(), turns = new Map();
  const search = { completed: 0, failed: 0 };
  const received = new Set();
  for (const a of activities) {
    const d = parseJson(a.detail_json) ?? {};
    if (a.kind === 'message.received') {
      received.add(a.seq);
      const m = messages.get(a.seq);
      if (m) addressFact(m,a,d);
      continue;
    }
    observe(a,d);
    lifecycle.observe(a,d);
    if (a.kind.endsWith('.turn_completed')) {
      const role = a.kind.startsWith('task.') ? 'Worker' : 'Router';
      const runtime = d.runtime ?? null;
      const key = JSON.stringify([role, runtime]);
      if (!turns.has(key)) turns.set(key, { role, runtime, total: 0, failed: 0, durations: [],
        input: 0, cached: 0, output: 0, measured: 0, tokenChecks: { eligible:0, lastCall:0, turn:0 } });
      const stats = turns.get(key);
      stats.total++;
      if (a.status === 'failed') stats.failed++;
      if (a.status === 'completed' && Number.isFinite(d.durationMs)) stats.durations.push(d.durationMs);
      if (role === 'Router' && a.status === 'completed' && messages.has(a.seq)) {
        const checks = stats.tokenChecks;
        checks.eligible++;
        const usage = routerInputUsage(d);
        if (usage) {
          checks[usage.scope]++;
          if (usage.fresh >= 100_000) {
            const batch = Array.isArray(d.inboundSeqs) ? d.inboundSeqs.length : 1;
            flag(a.seq,'tokens',{id:a.id, runtime, ...usage, batch});
          }
        }
      }
      if ([d.inputTokens,d.outputTokens,d.cachedInputTokens].every(Number.isFinite)) {
        stats.input += d.inputTokens;
        stats.output += d.outputTokens;
        stats.cached += d.cachedInputTokens;
        stats.measured++;
      }
    } else if (a.kind === 'agent.tool_completed' && isSearch(toolName(d.toolName))) {
      if (a.status === 'FAILED') search.failed++;
      if (a.status === 'COMPLETED') search.completed++;
    } else if (messages.has(a.seq)) {
      if (a.kind === 'agent.decision_missing') {
        if (a.status === 'MISSING') flag(a.seq,'missing',a.id);
        if (a.status === 'NUDGED') nudges.set(a.seq, (nudges.get(a.seq) ?? 0) + 1);
      }
      if (a.kind === 'delivery.blocked' && d.code === 'thread_target_mismatch'
          && !(blocks.get(a.seq)?.at > a.at)) blocks.set(a.seq,a);
    }
  }
  if (![...turns.values()].some(({tokenChecks:c}) => c.lastCall || c.turn)) unavailable.push('tokens');
  for (const [seq,n] of nudges) if (n > 1) flag(seq,'nudged',n);
  deliverySignals({db,columns,start,end,flag,messages,decisions,tasks,flags,blocks});

  lifecycle.timings();
  const address = { recorded:0, legacy:0, unknown:0 };
  for (const m of messages.values()) {
    if (m.chat_type === 'group' && m.sender_type === 'user') address[m.addressSource ?? 'unknown']++;
  }
  lifecycle.counters.address = address;

  // Match a disjoint comparison sample without inferring any ground truth.
  const priority = [...flags].filter(([,f]) => isPriority(f))
    .map(([seq]) => seq).sort((a,b) => a-b);
  const controls = new Map(), buckets = new Map();
  const bucket = (m) => JSON.stringify([m.connector,m.chat_type,m.threaded,m.sender_type,tasks.has(m.seq)]);
  if (priority.length) {
    for (const m of messages.values()) {
      if (flags.has(m.seq) || !received.has(m.seq) || !decisions.has(m.seq)) continue;
      const k = bucket(m);
      if (!buckets.has(k)) buckets.set(k,[]);
      buckets.get(k).push({ seq:m.seq, rank:createHash('sha256').update((archive ? end : Math.floor(end/86400000)) + '/' + m.event).digest('hex') });
    }
    for (const pool of buckets.values()) pool.sort((a,b) => a.rank.localeCompare(b.rank));
    for (const seq of priority) {
      const other = buckets.get(bucket(messages.get(seq)))?.pop();
      if (other) controls.set(other.seq,seq);
    }
  }
  const named = reader.has('chat_sources');
  const preview = db.prepare(`SELECT chat_id,create_time_ms,content,mentions_json,message_type,
      ${named ? "(CASE WHEN source='lark' THEN (SELECT name FROM chat_sources WHERE chat_id=e.chat_id) END)" : 'NULL'} AS name
      FROM connector_events e WHERE seq=?`);
  function sample(seq) {
    const m = messages.get(seq), row = preview.get(seq);
    return { seq, event:m.event, received:m.received, chatType:m.chat_type,
      addressSource:m.chat_type === 'p2p' ? 'private' : m.addressSource ?? 'unknown', at:row.create_time_ms || m.received, connector:m.connector,
      chat:row.chat_id, name:row.name, threaded:Boolean(m.threaded), trace:received.has(seq),
      text:clip(redactSensitive(messageText(row,1000)),180), decision:decisions.get(seq),
      flags:flags.get(seq) ?? {}, controlFor:controls.get(seq) };
  }
  const rows = [...flags.keys(),...controls.keys()].sort((a,b) => messages.get(b).received - messages.get(a).received || b-a)
    .map(sample);
  // Independent of the four matched-control rules. Use a stable daily seed
  // so reloading the same live view does not reshuffle the entire sample.
  const audit = [...messages.values()].filter((m) => !flags.has(m.seq) && !controls.has(m.seq))
    .map((m) => ({seq:m.seq,rank:createHash('sha256').update(Math.floor(end/86400000)+'/'+m.connector+'/'+(m.event ?? m.seq)).digest('hex')}))
    .sort((a,b) => a.rank.localeCompare(b.rank)).slice(0,auditLimit)
    .map(({seq}) => ({...sample(seq),audit:true}));
  // The date range selects input messages. An existing frozen evaluation can
  // legitimately include a reply the next day, up to the source cutoff.
  const lifecycleStudy = readStudy(reader,workerData.file,{messages,end:availableEnd,sample});
  const feedbackSeqs = [...flags].filter(([,hits])=>isFeedback(hits)).map(([seq])=>seq);
  const counts = ruleCounts(flags.values());
  return { start,end,archive,audit,lifecycleStudy,feedbackSeqs,coverage:lifecycle.counters,
    messages:messages.size,assigned:tasks.size,reminded:nudges.size,
    counts,candidates:flags.size,controls:controls.size,handback,reports,search,turns:summarize(turns),rows,
    // A persisted event is stronger evidence than a schema-version heuristic.
    unavailable:unavailable.filter(key => !counts[key]) };
}

function preview(reader) {
  const plan = workerData.plan;
  const targets = plan.targets ?? messagesInRange(reader,start,end);
  if (workerData.countsOnly) return countChecks(reader,{...plan,targets,start,end});
  return collectEpisodes(reader,{...plan,targets,start,end,availableEnd,extra:true});
}

try {
  let read=workerData.plan ? preview : scan;
  if (workerData.history) {
    const {prepareHistory}=await import('./history-source.mjs');
    read=reader=>prepareHistory(reader,workerData.history);
  }
  parentPort.postMessage({ data: withDatabase(workerData, read) });
} catch (error) {
  if (!(error instanceof InstanceUnavailable)) throw error;
  parentPort.postMessage({ error:error.code });
}
