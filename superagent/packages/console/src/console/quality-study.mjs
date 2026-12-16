// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { lstatSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { parseJson } from './instance.mjs';
import { buildEpisode, digest } from './quality-episode.mjs';
import { checkPrior, checkReview, protocol } from './quality-judge.mjs';
import { checkCounter, counterPacket, counterVersion, extraRecords } from './quality-counter.mjs';
import { checkFeedback, feedbackPacket, feedbackVersion } from './quality-feedback.mjs';
import { studyId, studyModel } from './quality-config.mjs';
import { isFeedback } from '../../console/quality-rules.js';

// The CLI and explicit local analyses write sidecars outside the read-only
// instance DB. A stale or malformed result must never hide rules.
export function resultFile(dataDir,archive,id = '') {
  if (id && !studyModel(id)) throw new Error('invalid_configuration');
  return path.join(archive?.analysisDir ?? path.join(dataDir,'quality'),(id ? id+'-':'')+'lifecycle.json');
}

export function listStudies(file) {
  try {
    return readdirSync(path.dirname(file),{withFileTypes:true})
      .filter(f=>f.isFile() && f.name.endsWith('-lifecycle.json'))
      .map(f=>f.name.slice(0,-'-lifecycle.json'.length)).sort()
      .map(id=>({id,model:studyModel(id)})).filter(item=>item.model);
  } catch { return []; }
}

// Only files produced by the analysis writer, never paths from the client.
// Include old per-batch files for cleanup without loading them into the dashboard.
export function studyCleanup(file,scope) {
  const dir = path.dirname(file);
  const entries = [];
  let results = 0, bytes = 0;
  const models = new Set();
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error('invalid_directory');
    for (const name of readdirSync(dir).sort()) {
      const match = /^(.+)-(lifecycle\.json|latest-repeat\.json|inputs-\d+\.jsonl|(?:repeat|history)-\d+\.json)$/.exec(name);
      if (!match || !studyModel(match[1]) || (scope !== 'all' && scope !== match[1])) continue;
      const target = path.join(dir,name);
      const stat = lstatSync(target);
      if (!stat.isFile()) continue;
      if (match[2] === 'lifecycle.json') {
        try { results += loadStudy(target).rows.length; } catch { results = NaN; }
      }
      entries.push({target,main:match[2] === 'lifecycle.json',size:stat.size,time:stat.mtimeMs,ino:stat.ino});
      models.add(match[1]);
      bytes += stat.size;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return {
    summary:{version:digest([scope,entries]),files:entries.length,models:models.size,results:Number.isFinite(results) ? results : null,bytes},
    remove() {
      // Keep the study discoverable if removing its sidecars fails.
      for (const item of entries.sort((a,b)=>Number(a.main)-Number(b.main))) unlinkSync(item.target);
    },
  };
}

export const sidecar = (file,name) => path.join(path.dirname(file),path.basename(file).slice(0,-'lifecycle.json'.length)+name);
export const repeatFile = file => sidecar(file,'latest-repeat.json');
export const studyVersion = file => JSON.stringify([fileVersion(file),fileVersion(repeatFile(file))]);

export function classification(row) {
  const initial = row.review.verdict;
  return {
    speech:row.prior.speech,route:row.prior.route,initial,
    issue:row.review.issue,check:row.counter?.verdict ?? null,
    result:initial !== 'risk' ? initial : row.counter?.verdict === 'supported' ? 'risk' : 'disputed',
  };
}

export function readRepeat(file,study) {
  try {
    const version = fileVersion(file);
    if (!version || version === 'invalid') return null;
    const report = JSON.parse(readFileSync(file,'utf8'));
    if (report.protocol !== protocol || report.model !== study.model || report.counterVersion !== counterVersion ||
        !Number.isSafeInteger(report.generatedAt) || !Number.isSafeInteger(report.baselineAt) ||
        report.baselineAt > study.generatedAt || !Array.isArray(report.rows)) return null;
    // Appending new analyses does not invalidate repeats of unchanged inputs.
    // A replaced baseline, even one with the same conclusion, starts afresh.
    const originals = new Map(study.rows.map(row => [row.seq,row]));
    const valid = new Map();
    for (const trial of report.rows) {
      const original = originals.get(trial.seq);
      const first = original?.analyzedAt;
      const at = trial.repeatedAt;
      if (first > report.baselineAt || !Number.isSafeInteger(at) || at < first ||
          original?.fingerprint !== trial.fingerprint || !original) continue;
      if (Object.entries(classification(original)).every(([key,v]) => trial.first?.[key] === v)) {
        valid.set(trial.seq,{...trial,repeatedAt:at});
      }
    }
    return valid;
  } catch {
    return null;
  }
}

export function fileVersion(file) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile()) return 'invalid';
    return stat.mtimeMs+'-'+stat.size+'-'+stat.ino;
  } catch (err) {
    return err.code === 'ENOENT' ? null : 'invalid';
  }
}

export function loadStudy(file) {
  const version = fileVersion(file);
  if (!version) return null;
  if (version === 'invalid') throw new Error('invalid_study');
  const study = JSON.parse(readFileSync(file,'utf8'));
  if (study?.protocol !== protocol || path.basename(file) !== studyId(study.model)+'-lifecycle.json'
      || !Number.isSafeInteger(study.generatedAt) || !Array.isArray(study.rows) ||
      study.rows.some(row => !Number.isSafeInteger(row?.seq) || !Number.isSafeInteger(row.analyzedAt))) {
    throw new Error('invalid_study');
  }
  return study;
}

// An outbox row can be attributed to a later follow-up in a thread, while
// quoting the original message. Show that distinction locally. Do not attach
// a different thread's body to the episode or retroactively inform the judge.
export function reportReference(reader,seq,event) {
  if (event.type !== 'unverifiedTarget') return event;
  const row = reader.get(`SELECT e.seq, a.message_id, o.payload_json
    FROM outbox o JOIN connector_events e ON e.seq=o.inbound_seq
    JOIN connector_events a ON a.seq=?
    WHERE o.id=? AND o.action='message.reply' AND o.status='SENT' AND o.sent_at_ms=?
      AND e.seq!=a.seq AND e.kind='message.created' AND e.received_at_ms<=o.sent_at_ms
      AND e.tenant_key IS a.tenant_key AND e.connector_instance=a.connector_instance AND e.chat_id=a.chat_id
      AND o.connector=a.connector_instance AND o.chat_id=a.chat_id AND o.conv_key=a.conv_key`,seq,event.outbox,event.at);
  return row?.message_id && parseJson(row.payload_json)?.message_id === row.message_id
    ? {...event,referenceSeq:row.seq} : event;
}

export function readStudy(reader, file, {messages,end,sample}) {
  if (!file) return null;
  let study;
  try { study = loadStudy(file); } catch { return {invalid:true,rows:[]}; }
  if (!study) return null;
  const repeat = readRepeat(repeatFile(file),study);
  const rows = [], seen = new Set(), rounds = new Map();
  let stale = 0, staleFeedback = 0;
  for (const record of study.rows) {
    const seq = record?.seq;
    if (!messages.has(seq) || seen.has(seq)) continue;
    try {
      if (!Number.isSafeInteger(record.until) || record.until > end) throw new Error('out_of_range');
      const packet = buildEpisode(reader,seq,record.until);
      if (!packet || record.fingerprint !== packet.fingerprint) throw new Error('out_of_date');
      const {before,anchor,after,chat,at,until,incomplete,addressed} = packet;
      const review = checkReview(record.review,packet);
      const extra = review.verdict === 'risk' ? extraRecords(reader,packet) : [];
      let counter = null;
      if (review.verdict === 'risk' && record.counter) {
        const check = counterPacket(extra,packet,review);
        if (check.fingerprint !== record.counter.fingerprint) throw new Error('out_of_date');
        counter = checkCounter(record.counter,check);
      }
      const row = {...sample(seq), analyzedAt:record.analyzedAt,
        cohort:['priority','signal','control','audit','manual','latest','filtered'].includes(record.cohort) ? record.cohort : 'manual',
        prior:checkPrior(record.prior,packet),review,counter,
        episode:{before,anchor,after:after.map(e => reportReference(reader,seq,e)),extra,chat,at,until,incomplete,addressed},peers:[]};
      if (isFeedback(row.flags) || record.feedback) {
        // Validate the backward slice independently. Changes to earlier
        // requests must not erase a valid judgement of the current response.
        try {
          const trace = feedbackPacket(reader,packet);
          if (trace) row.context = {requests:trace.input.requests,links:trace.links};
          if (record.feedback) {
            if (!trace || record.feedback.version !== feedbackVersion ||
                record.feedback.fingerprint !== trace.fingerprint || !Number.isSafeInteger(record.feedbackAt)) {
              throw new Error('stale_feedback');
            }
            row.feedback = checkFeedback(record.feedback,trace);
            row.feedbackAt = record.feedbackAt;
          }
        } catch { if (record.feedback) staleFeedback++; }
      }
      const trial = repeat?.get(seq);
      if (trial?.fingerprint === packet.fingerprint && ['risk','clear','insufficient','disputed'].includes(trial.repeat?.result)) {
        const first = classification(row);
        if (Number.isSafeInteger(trial.repeatedAt) && Object.keys(first).every(key => first[key] === trial.first?.[key])) {
          row.repeatedAt = trial.repeatedAt;
          row.repeat = {result:trial.repeat.result,same:first.result === trial.repeat.result,
            sameSpeech:first.speech === trial.repeat.speech,sameRoute:first.route === trial.repeat.route};
        }
      }
      // This is a navigation aid, never an inference of a single intent.
      // Two inputs can share several rounds. Link only the first shared one.
      for (const {task,round,type} of after) {
        if (!['route','create','reopen'].includes(type)) continue;
        const key = JSON.stringify([packet.group,task,round]);
        const members = rounds.get(key) ?? new Set();
        for (const peer of members) {
          if (peer.seq === seq || row.peers.some(p => p.seq === peer.seq)) continue;
          peer.peers.push({seq,task,round});
          row.peers.push({seq:peer.seq,task,round});
        }
        members.add(row);
        rounds.set(key,members);
      }
      rows.push(row);
      seen.add(seq);
    } catch {
      stale++;
    }
  }
  return {protocol,counterVersion,feedbackVersion,model:study.model,generatedAt:study.generatedAt,stale,staleFeedback,rows};
}
