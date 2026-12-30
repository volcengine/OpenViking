// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Only emit counts, identifiers and elapsed times. Error summaries can contain
// command inputs, provider responses or credentials.
import { reportMessageSql, reportStatusSql, scopeOf, timedOut } from './quality-facts.mjs';

const minute = 60000;
const has = (columns,table,keys) => keys.every((k) => columns(table).has(k));

function failureKind(message) {
  if (/usage[_ ]limit|quota[_ ](?:exceeded|exhausted)|insufficient[_ ](?:quota|balance|credits?)|out of credits|hit your (?:\S+ )*limit|余额不足|欠费|(?:额度|配额)(?:已)?(?:用完|用尽|耗尽|不足)/i.test(message)) return 'quota';
  if (/\b429\b|rate[_ -]?limit|too many requests|限流/i.test(message)) return 'rateLimit';
  if (timedOut(message)) return 'timeout';
  if (/SIG(?:INT|TERM|KILL)|connection (?:lost|reset)|ECONNRESET|unexpected exit|exited (?:with|before)|aborted|中断/i.test(message)) return 'interrupted';
  if (/invalid api key|unauthorized|access token could not be refreshed|authentication failed|\b401\b/i.test(message)) return 'authFailure';
}

// Worker activities usually have no inbound_seq. Bind to the round that
// actually ran, never to the task's current (potentially reopened) origin.
function roundIndex({db,columns,start,end,flag,unavailable}) {
  const index = new Map();
  if (!has(columns,'task_rounds',['origin_seq','opened_at_ms','ended_at_ms','outcome','task_id','round'])) {
    unavailable.push('roundFailed','blocked','runningLong','reopened','reportUncertain','finalSlow','settingRefused');
    return index;
  }
  if (!columns('tasks').has('asked_refused')) unavailable.push('settingRefused');
  const state = has(columns,'tasks',['id','round','status']);
  const reports = has(columns,'task_reports',['id','round','task_id','state','created_at_ms'])
    && has(columns,'task_report_deliveries',['report_id','outbox_id','settled_by'])
    && has(columns,'outbox',['id','status','action','sent_at_ms']);
  if (!state) unavailable.push('runningLong');
  if (!reports) unavailable.push('reportUncertain','finalSlow');
  const rows = db.prepare(`SELECT r.task_id task,r.round,r.origin_seq seq,r.opened_at_ms opened,
    r.ended_at_ms ended,r.outcome,` + (state ? 't.status' : 'NULL AS status') + ' FROM task_rounds r '
    + (state ? 'LEFT JOIN tasks t ON t.id=r.task_id AND t.round=r.round ' : '')
    + 'WHERE r.opened_at_ms<? AND (r.ended_at_ms IS NULL OR r.ended_at_ms>=?) ORDER BY r.task_id,r.round');
  for (const r of rows.iterate(end,start)) {
    if (!index.has(r.task)) index.set(r.task,[]);
    const rounds = index.get(r.task);
    rounds.push(r);
    const evidence = {task:r.task,round:r.round};
    if (r.ended != null && r.ended < end) {
      if (r.outcome === 'failed') flag(r.seq,'roundFailed',evidence);
      if (r.outcome === 'blocked') flag(r.seq,'blocked',evidence);
    } else if (['running','queued','recovering'].includes(r.status) && end-r.opened >= 2*60*minute) {
      flag(r.seq,'runningLong',{...evidence,minutes:Math.floor((end-r.opened)/minute)});
    }
    if (r.round >= 3 && rounds.length >= 2 && rounds.at(-2).round === r.round-1
        && r.opened-rounds.at(-2).opened <= 30*minute) flag(r.seq,'reopened',evidence);
  }
  if (reports) {
    const reportRows = db.prepare(`SELECT p.task_id task,p.round,p.id report,p.created_at_ms created,
      d.outbox_id,${reportStatusSql(columns)} AS status,o.sent_at_ms sent,
      ${columns('outbox').has('created_at_ms') ? 'o.created_at_ms' : 'NULL'} queued
      FROM task_reports p JOIN task_report_deliveries d ON p.id=d.report_id
      LEFT JOIN outbox o ON o.id=d.outbox_id
      WHERE p.state='done' ${columns('task_report_deliveries').has('ready') ? 'AND d.ready=1' : ''}
        AND p.created_at_ms>=? AND p.created_at_ms<? ORDER BY p.id`);
    for (const p of reportRows.iterate(start,end)) {
      const r = index.get(p.task)?.find((v) => v.round === p.round);
      if (!r || r.outcome !== 'done' || r.ended == null || r.ended >= end) continue;
      const evidence = {task:r.task,round:r.round,report:p.report};
      // A later selected result can still be outstanding while an earlier
      // catch-up report has already reached the chat.
      r.created = p.created;
      r.sent = null;
      if (p.status === 'SENT' && Number.isFinite(p.sent) && p.sent >= p.created && p.sent < end) {
        r.sent = {id:p.outbox_id,at:p.sent,queued:p.queued};
        r.firstConfirmed = Math.min(r.firstConfirmed ?? p.sent,p.sent);
        // Report IDs order the handoffs. The connector may confirm
        // deliveries in a different order.
        if (!r.lastConfirmed || p.sent > r.lastConfirmed.at) r.lastConfirmed = r.sent;
      } else {
        r.incomplete = true;
      }
      if (p.status === 'UNCERTAIN') flag(r.seq,'reportUncertain',evidence);
    }
    if (has(columns,'task_report_parts',['report_id','outbox_id'])) {
      for (const p of db.prepare(`SELECT r.origin_seq seq,p.task_id task,p.round,p.id report
        FROM task_report_parts x JOIN task_reports p ON p.id=x.report_id
        JOIN task_rounds r USING(task_id,round) JOIN outbox o ON o.id=x.outbox_id
        WHERE p.created_at_ms>=? AND p.created_at_ms<? AND o.status='UNCERTAIN'
          AND ${reportMessageSql(columns)}`).iterate(start,end)) {
        flag(p.seq,'reportUncertain',{task:p.task,round:p.round,report:p.report});
      }
    }
  }
  return index;
}

// Stage samples are per round. User-facing milestones are per request,
// so a split assignment cannot multiply a slow response or hide a missing
// result. No synthetic zeroes for missing events or reversed timestamps.
function latency(index,messages) {
  const stages = { dispatch:[],queue:[],execution:[],relay:[],transport:[],firstReply:[],firstResult:[],complete:[] };
  const requests = new Map();
  function add(name,from,to) {
    if (Number.isFinite(from) && Number.isFinite(to) && to >= from) stages[name].push(to-from);
  }
  for (const rounds of index.values()) for (const r of rounds) {
    const m = messages.get(r.seq);
    if (!m || m.sender_type !== 'user' || r.outcome === 'handed_back') continue;
    if (!requests.has(r.seq)) requests.set(r.seq,[]);
    requests.get(r.seq).push(r);
    add('dispatch',m.received,r.opened);
    add('queue',r.opened,r.started);
    add('execution',r.started,r.created);
    add('relay',r.created,r.sent?.queued);
    add('transport',r.sent?.queued,r.sent?.at);
  }
  for (const [seq,rows] of requests) {
    const m = messages.get(seq);
    const confirmed = rows.filter(r => r.firstConfirmed >= m.received);
    add('firstReply',m.received,m.firstContent?.at);
    if (confirmed.length) add('firstResult',m.received,Math.min(...confirmed.map(r => r.firstConfirmed)));
    if (confirmed.length === rows.length && rows.every(r => !r.incomplete)) {
      add('complete',m.received,Math.max(...rows.map(r => r.lastConfirmed.at)));
    }
  }
  const summary = {requests:requests.size};
  for (const [name,values] of Object.entries(stages)) {
    values.sort((a,b) => a-b);
    const p = q => values[Math.ceil(values.length*q)-1] ?? null;
    summary[name] = {count:values.length,p50:p(.5),p95:p(.95)};
  }
  return summary;
}

export function lifecycleSignals(ctx) {
  const {messages,flag,unavailable} = ctx;
  const index = roundIndex(ctx);
  const runs = new Map();
  const counters = { routerUnlinked:0,workerUnlinked:0,compactions:0 };
  const switched = new Map();
  function observe(a,d) {
    if (a.kind === 'agent.context_compacted') counters.compactions++;
    if (a.kind === 'agent.loop_stopped') flag(a.seq,'loopStopped',a.id);
    if (a.kind === 'agent.fallback' && a.status === 'FAILED') flag(a.seq,'fallbackFailed',a.id);
    const worker = a.kind.startsWith('task.');
    if (a.kind === 'task.turn_started') {
      const round = index.get(d.task)?.find(r => r.round === d.round);
      if (round && a.at >= round.opened && (round.ended == null || a.at <= round.ended)) round.started ??= a.at;
      return;
    }
    if (!a.kind.endsWith('.turn_completed') && a.kind !== 'task.runtime_switched' && a.kind !== 'task.asked_refused') return;
    const round = worker && index.get(d.task)?.findLast((r) => d.round != null ? r.round === d.round
      : r.opened <= a.at && (r.ended == null || a.at <= r.ended));
    if (a.kind === 'task.asked_refused') {
      if (round && d.round === round.round && (d.what === 'model' || d.what === 'effort')) {
        flag(round.seq,'settingRefused',{id:a.id,task:d.task,round:d.round,what:d.what});
      }
      return;
    }
    const seqs = worker ? [round?.seq ?? a.seq] : [...new Set([a.seq,...(Array.isArray(d.inboundSeqs) ? d.inboundSeqs : [])])];
    const linked = seqs.filter((s) => messages.has(s));
    const evidence = worker ? {id:a.id,task:d.task,round:round?.round} : {id:a.id};
    if (a.kind === 'task.runtime_switched') {
      if (!d.task) return;
      const last = switched.get(d.task);
      if (last && a.at-last <= 30*minute) flag(linked[0],'switches',evidence);
      switched.set(d.task,a.at);
      return;
    }
    const key = worker ? JSON.stringify([d.task,round?.round]) : 'router/'+d.runtime;
    if (a.status !== 'failed') { runs.delete(key); return; }
    if (!linked.length) counters[worker ? 'workerUnlinked' : 'routerUnlinked']++;
    const cause = failureKind(a.summary || d.error || '');
    const prev = runs.get(key);
    const count = prev && a.at-prev.at <= 10*minute ? prev.count+1 : 1;
    runs.set(key,{at:a.at,count});
    for (const seq of linked) {
      flag(seq,worker ? 'workerFailure' : 'routerFailure',evidence);
      if (cause) flag(seq,cause,evidence);
      if (count >= 2) flag(seq,'failureRun',{...evidence,count});
      if (worker && count >= 3) flag(seq,'restarts',{...evidence,count});
    }
  }
  // A completed report is evidence for its origin only. A send for the
  // owner or for some other input in a batch is not a response to this user.
  function timings() {
    for (const rounds of index.values()) {
      for (const r of rounds) {
        const m = messages.get(r.seq);
        const last = r.lastConfirmed;
        if (!m || !last || m.received > last.at) continue;
        if (last.at-m.received >= 30*minute) flag(r.seq,'finalSlow',{task:r.task,round:r.round,
          outbox:last.id,minutes:Math.floor((last.at-m.received)/minute)});
      }
    }
    const corrections = new Map();
    for (const m of messages.values()) {
      if (m.sender_type !== 'user') continue;
      const first = m.firstContent;
      if (first && first.at - m.received >= 2*minute) {
        flag(m.seq,'firstSlow',{outbox:first.id,seconds:Math.floor((first.at-m.received)/1000)});
      }
      if (!(m.mention || m.chat_type === 'p2p' || m.repliesToBot)) continue;
      const text = String(m.text ?? '').replace(/^(@\S+\s*)+/, '').trim();
      if (/你(?:又|还是)?(?:搞错|弄错|理解错|看错|答错|说错|记错|理解反)|我说的是|我指的是|我的意思是|不是让你|不是这个意思|不对[，,。！!]|that's not what i (?:meant|asked)/i.test(text)) {
        flag(m.seq,'correction',true);
        if (m.sender_id && m.scope_key) {
          const key = scopeOf(m);
          const prev = corrections.get(key);
          if (prev && m.received >= prev.received && m.received-prev.received <= 30*minute) {
            flag(m.seq,'repeatCorrection',prev.seq);
          }
          corrections.set(key,m);
        }
      }
      if (/又错了|太离谱|胡说八道|瞎编|别再编|答非所问|太差了|听不懂|太烂了|没解决|完全没用|very disappointed|not helpful/i.test(text)) flag(m.seq,'complaint',true);
      if (/我自己来|我来接手|我手动处理|不用你了|不要继续了|停止执行|i['’]ll take over/i.test(text)) flag(m.seq,'takeover',true);
    }
    if (!has(ctx.columns,'outbox',['caller','payload_json','connector'])) unavailable.push('firstSlow');
    if (!counters.compactions) unavailable.push('compactRepeat');
  }
  return {observe,timings,counters,latency:() => latency(index,messages)};
}
