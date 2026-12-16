// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { buildEpisode, digest, episodeInput, episodeInputAt } from './quality-episode.mjs';
import { checkPrior, checkReview, judgeEpisode, protocol } from './quality-judge.mjs';
import { classification, readRepeat, repeatFile, sidecar, studyVersion } from './quality-study.mjs';
import { checkCounter, counterPacket, counterVersion, extraRecords, judgeCounter } from './quality-counter.mjs';
import { feedbackPacket, judgeFeedback } from './quality-feedback.mjs';
import { isPriority } from '../../console/quality-rules.js';

const rank = row => digest([row.connector,row.event,row.seq]);

export function messagesInRange(reader,start,end) {
  return reader.all("SELECT seq,'latest' AS cohort FROM connector_events "+
    "WHERE kind='message.created' AND received_at_ms>=? AND received_at_ms<? "+
    "ORDER BY received_at_ms DESC,seq DESC",start,end);
}

// Balance rule hits, matched controls and audit samples without assuming labels.
export function selectCases(data, limit, pinned = []) {
  const seen = new Set(), selected = [];
  const add = (seq,cohort) => {
    if (seen.has(seq)) return;
    seen.add(seq);
    selected.push({seq,cohort});
  };
  for (const seq of pinned) add(seq,'manual');
  const controls = new Map(data.rows.filter(r => r.controlFor).map(r => [r.controlFor,r]));
  const remaining = data.rows.filter(r => !r.controlFor).map(row=>({row,key:rank(row)}))
    .sort((a,b) => a.key.localeCompare(b.key)).map(item=>item.row);
  const primary = remaining.filter(r => isPriority(r.flags));
  primary.sort((a,b) => Number(!!b.flags.redispatch)-Number(!!a.flags.redispatch));
  const others = remaining.filter(r => !isPriority(r.flags));
  // Round-robin by rule so a single frequent timing rule cannot take all slots.
  const buckets = new Map();
  for (const r of others) for (const k of Object.keys(r.flags)) {
    if (!buckets.has(k)) buckets.set(k,[]);
    buckets.get(k).push(r);
  }
  const diverse = [];
  for (const rows of buckets.values()) rows.reverse();
  while (buckets.size) for (const [k,rows] of buckets) {
    diverse.push(rows.pop());
    if (!rows.length) buckets.delete(k);
  }
  const queues = [
    [primary,'priority'],[primary.map(r => controls.get(r.seq)).filter(Boolean),'control'],
    [diverse,'signal'],[[...data.audit],'audit'],
  ];
  for (const [q] of queues) q.reverse();
  while (selected.length < limit && queues.some(([q]) => q.length)) {
    for (const [q,cohort] of queues) {
      while (q.length && seen.has(q.at(-1).seq)) q.pop();
      if (q.length && selected.length < limit) add(q.pop().seq,cohort);
    }
  }
  return selected;
}

async function save(file,body) {
  const tmp = file+'.'+randomUUID()+'.tmp';
  try {
    await writeFile(tmp,body,{mode:0o600,flag:'wx'});
    await rename(tmp,file);
  } finally {
    await rm(tmp,{force:true});
  }
}

export function evaluationSeed(episode, result, model) {
  // Keep outcomes, later messages and even selection labels out of
  // the replay input. Never train on the judge's guess as a human label.
  return {
    protocol,model,seq:result.seq,id:episode.identity,group:episode.group,
    input:episodeInput(episode),suggestion:result.prior,expected:null,
  };
}

// Repeatability is measured on identical evidence. A different study or
// changed input must never become a replicate. Do not replace the first run.
export function comparison(first,second) {
  return {seq:first.seq,fingerprint:first.fingerprint,first:classification(first),repeat:classification(second)};
}

function eligibleInput(reader,seq,start,end,includePrivate) {
  // Check the chat type before reading the body of an excluded direct message.
  const header = reader.get("SELECT chat_type,received_at_ms AS at FROM connector_events WHERE seq=? AND kind='message.created'",seq);
  if (!header || header.at < start || header.at >= end) return {reason:'missing'};
  if (!includePrivate && header.chat_type === 'p2p') return {reason:'private'};
  if (!['group','p2p'].includes(header.chat_type)) return {reason:'unknown'};
  const input = episodeInputAt(reader,seq,end);
  if (!input?.text) return {reason:'missing'};
  if (input.text === '[敏感片段已省略]') return {reason:'sensitive'};
  return input;
}

const matchesTrace = (mode,seq,signals) => mode === 'all' || (mode === 'auto' && signals.has(seq));

// Both options share the same input scan. The limit applies to the entire
// batch, including messages that only need a current-response assessment.
export function countChecks(reader,{targets,start,end,includePrivate,verified,feedbackSeqs,traced,limit = targets.length}) {
  reader.db.exec('BEGIN');
  const counts = {auto:{total:0,checked:0,pending:0},all:{total:0,checked:0,pending:0}};
  const used = {auto:0,all:0};
  for (const {seq} of targets) {
    const {message} = eligibleInput(reader,seq,start,end,includePrivate);
    if (!message) continue;
    for (const mode of ['auto','all']) {
      const matches = message.sender_type === 'user' && matchesTrace(mode,seq,feedbackSeqs);
      const needsCheck = matches && !traced.has(seq);
      if (matches) counts[mode].total++;
      if (matches && !needsCheck) counts[mode].checked++;
      if (used[mode] >= limit || (verified.has(seq) && !needsCheck)) continue;
      used[mode]++;
      if (needsCheck) counts[mode].pending++;
    }
  }
  return counts;
}

// Preview and execution use the very same redacted episodes. A moving
// live window cannot silently change what a user inspected before paying.
export function collectEpisodes(reader, {targets,rows,verified,start,end,availableEnd = end,includePrivate = false,
  frozen = false,extra = false,limit = targets.length,skipAnalyzed = false,
  trace = 'auto',feedbackSeqs = new Set(),traced = new Set()}) {
  reader.db.exec('BEGIN');
  const counts = {selected:targets.length,excluded:0,reused:0,analyzed:0,challenged:0,traced:0,failed:0,tokens:0};
  const episodes = [], skipped = {}, known = [];
  const exclude = key => { counts.excluded++; skipped[key] = (skipped[key] ?? 0)+1; };
  for (const {seq,cohort} of targets) {
    const baseline = rows.get(seq);
    const wantsTrace = !frozen && !traced.has(seq) && matchesTrace(trace,seq,feedbackSeqs);
    const traceOnly = !!(wantsTrace && baseline && verified.has(seq));
    if (skipAnalyzed && verified.has(seq) && !traceOnly) {
      known.push(seq);
      continue;
    }
    if (episodes.length >= limit) continue;
    if (frozen && (!baseline || !verified.has(seq))) { exclude('unverified'); continue; }
    const cutoff = (frozen || traceOnly) && baseline.until <= availableEnd ? baseline.until : availableEnd;
    const input = eligibleInput(reader,seq,start,Math.min(end,cutoff),includePrivate);
    if (input.reason) { exclude(input.reason); continue; }
    const episode = buildEpisode(reader,seq,cutoff,input);
    if ((frozen || traceOnly) && baseline.fingerprint !== episode.fingerprint) { exclude('unverified'); continue; }
    const feedback = wantsTrace ? feedbackPacket(reader,episode) : null;
    if (traceOnly && !feedback) { known.push(seq); continue; }
    episodes.push({seq,cohort,episode,traceOnly,feedback,extra:extra && !traceOnly ? extraRecords(reader,episode) : []});
  }
  return {episodes,counts,skipped,known};
}

function agreement(rows) {
  return Object.fromEntries(['speech','route','initial','result'].map(key =>
    [key,rows.filter(c => c.first[key] === c.repeat[key]).length]));
}

// Flush long runs periodically and on stop. A new preview can then skip
// completed work even after the CLI or Console is restarted.
const saveInterval = 256;
// A repeat adds a comparison, never a new baseline or an evaluation seed.
export async function executeBatch({file,existing,episodes,counts,judge,log = () => {},model,
  repeat = false,concurrency = 3,signal,version = studyVersion(file),progress = () => {}}) {
  const rows = new Map(existing?.rows.map(row => [row.seq,{...row}]));
  const seeds = [], comparisons = [], traced = [];
  let stopped = false, cursor = 0, consecutiveFailures = 0;
  async function processNext(end) {
    while (!stopped && !signal?.aborted && cursor < end) {
      const {seq,cohort,episode,extra,traceOnly,feedback} = episodes[cursor++];
      let result = rows.get(seq);
      let changed = false;
      try {
        if (!repeat && result?.fingerprint === episode.fingerprint) {
          result = {...result,prior:checkPrior(result.prior,episode),review:checkReview(result.review,episode)};
          counts.reused++;
        } else {
          const output = await judgeEpisode(episode,judge);
          result = {seq,cohort,until:episode.until,fingerprint:episode.fingerprint,...output};
          changed = true;
          counts.analyzed++;
          counts.tokens += output.tokens;
          if (counts.analyzed % 10 === 0) log(JSON.stringify({analyzed:counts.analyzed,failed:counts.failed,tokens:counts.tokens}));
        }
        if (!traceOnly && result.review.verdict === 'risk') {
          const packet = counterPacket(extra,episode,result.review);
          if (result.counter?.fingerprint !== packet.fingerprint) {
            const counter = await judgeCounter(packet,judge);
            result = {...result,counter};
            changed = true;
            counts.challenged++;
            counts.tokens += counter.tokens;
          } else checkCounter(result.counter,packet);
        }
        if (repeat) comparisons.push(comparison(rows.get(seq),result));
        else if (changed) {
          rows.delete(seq);
          rows.set(seq,result);
          seeds.push(evaluationSeed(episode,result,model));
        }
        // A failed backward pass cannot erase a successful observation.
        // The next preview will offer only the missing pass, even for clear.
        if (!repeat && feedback) {
          const attribution = await judgeFeedback(feedback,judge);
          rows.set(seq,{...result,feedback:attribution});
          traced.push(seq);
          counts.traced++;
          counts.tokens += attribution.tokens;
        }
        consecutiveFailures = 0;
        progress({seq});
      } catch (error) {
        if (signal?.aborted) return;
        counts.failed++;
        const reason = error.name === 'TimeoutError' ? 'request_timeout' :
          /^(?:http_\d\d\d|invalid_assessment)$/.test(error.message) ? error.message : 'request_failed';
        log('#'+seq+' '+reason);
        progress({seq,reason,observed:changed && rows.get(seq) === result});
        if (/^http_(400|401|403|404|429)$/.test(reason) || ++consecutiveFailures >= 5) stopped = true;
      }
    }
  }
  const checkVersion = () => {
    if (studyVersion(file) !== version) throw new Error('study_changed');
  };
  const dir = path.dirname(file);
  const saved = new Set();
  while (cursor < episodes.length && !stopped && !signal?.aborted) {
    const end = Math.min(cursor+saveInterval,episodes.length);
    await Promise.all(Array.from({length:Math.min(concurrency,end-cursor)},()=>processNext(end)));
    if (!seeds.length && !traced.length && !comparisons.length) continue;
    const generatedAt = Math.max(Date.now(),(counts.batchAt ?? existing?.generatedAt ?? 0)+1);
    checkVersion();
    if (comparisons.length) {
      const report = {protocol,counterVersion,model,generatedAt,baselineAt:existing.generatedAt,
        agreement:agreement(comparisons),rows:comparisons.sort((a,b) => a.seq-b.seq)};
      const latest = readRepeat(repeatFile(file),existing) ?? new Map();
      for (const trial of comparisons) latest.set(trial.seq,{...trial,repeatedAt:generatedAt});
      const combined = [...latest.values()];
      await save(sidecar(file,'repeat-'+generatedAt+'.json'),JSON.stringify(report)+'\n');
      checkVersion();
      await save(repeatFile(file),JSON.stringify({...report,rows:combined,agreement:agreement(combined)})+'\n');
      log(JSON.stringify({repeated:comparisons.length,agreement:report.agreement}));
    }
    if (seeds.length || traced.length) {
      for (const {seq} of seeds) rows.get(seq).analyzedAt = generatedAt;
      for (const seq of traced) rows.get(seq).feedbackAt = generatedAt;
      await mkdir(dir,{recursive:true,mode:0o700});
      const body = JSON.stringify({protocol,model,generatedAt,rows:[...rows.values()]})+'\n';
      if (seeds.length) await save(sidecar(file,'inputs-'+generatedAt+'.jsonl'),
        seeds.sort((a,b) => a.seq-b.seq).map(row => JSON.stringify(row)).join('\n')+'\n');
      checkVersion();
      await save(file,body);
    }
    version = studyVersion(file);
    for (const {seq} of seeds) saved.add(seq);
    for (const {seq} of comparisons) saved.add(seq);
    for (const seq of traced) saved.add(seq);
    counts.saved = [...saved];
    counts.batchAt = generatedAt;
    seeds.length = comparisons.length = traced.length = 0;
  }
  log(JSON.stringify({...counts,saved:saved.size,skipped:episodes.length-cursor,stored:rows.size}));
  return counts;
}
