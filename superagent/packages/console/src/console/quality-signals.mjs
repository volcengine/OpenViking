// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { deliveriesFor, isSearch, promptSignals, reportStatusSql, sameDestination, scopeOf, timedOut } from './quality-facts.mjs';
import { toolName, toolOperation } from '../../console/tool-operation.js';
import { createHash } from 'node:crypto';
import { parseJson } from './instance.mjs';
import { BOT_SENDERS } from '../../../daemon/src/runtime-input.mjs';

const minute = 60000;
const digest = (text) => createHash('sha256').update(text).digest('hex');
const complete = (text) => !text.includes('[REDACTED]') && !text.endsWith('…');

// Compare complete JSON locally. Never persist tool arguments or fingerprints.
function fingerprint(args) {
  const sorted = JSON.stringify(args, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((key) => [key,v[key]])) : v);
  return complete(sorted) ? digest(sorted) : null;
}

// An OpenViking tool failure names its HTTP status or network cause, and is
// classified by that alone. The server's message after it is free text:
// "must be" or "timed out" in it says nothing about the kind of failure. A
// keyword search the backend cannot run is a 400, but no argument error.
function ovFailure(error) {
  const match = /^OpenViking request failed \((?:HTTP (\d{3})\)|network\): ([\w ]+))/.exec(error);
  if (!match) return null;
  const status = match[1] ? Number(match[1]) : null;
  const keywords = status === 400 && error.includes(' For semantic matches use openviking_find.');
  const timeout = status ? status === 408 || status === 504 : timedOut(match[2]);
  return {
    invalid: (status === 400 && !keywords) || status === 422,
    denied: status === 401 || status === 403,
    timeout,
    unavailable: !timeout && (!status || status === 429 || status >= 500),
  };
}

// Only use the provider's reply error. A number in a tool argument or
// another connector's response is not evidence of a withdrawn Lark message.
function withdrawnReply(o) {
  if (o.action !== 'message.reply' || !o.last_error || (o.connector && o.connector !== 'lark')) return false;
  if (o.last_error.startsWith('Lark rejected the reply (230011):')) return true;
  // Older versions stored the CLI failure, sometimes after an upload notice.
  if (!/^lark-cli send (?:message|card|attachment|video) failed:/.test(o.last_error)) return false;
  const result = parseJson(o.last_error.slice(o.last_error.indexOf('{')));
  return result?.ok === false && String(result.error?.code) === '230011';
}

// The daemon may report just the field name. Runtime validators can
// return a list of paths. An unknown key alone doesn't identify its parent.
function timerArgumentErrors(error) {
  const fields = [...error.matchAll(/^\s*(?:-\s*)?(\w+)(?=[.:\[]| (?:must |is required|has an invalid format|is too |needs |allows ))/gm)]
    .map(match => match[1]);
  const schedule = /^(?:a once schedule needs run_at|weekly schedule needs day_of_week or days|timezone is invalid)$/m.test(error)
    || fields.some(key => ['schedule','type','run_at','run_at_ms','anchor_at','anchor_at_ms','interval_ms',
    'every_ms','time','timezone','days','days_of_week','day_of_week'].includes(key));
  const delivery = fields.some(key => ['delivery','mode','chat_id','source'].includes(key));
  return schedule || delivery ? {schedule,delivery} : null;
}

function toolSignals(messages, flag) {
  const pending = new Map(), failures = new Map(), streaks = new Map();
  const emptySearches = new Map(), completed = new Map(), compacted = new Map();
  return (a,d) => {
    if (a.kind === 'agent.context_compacted') {
      compacted.set(d.runtime,{id:a.id,at:a.at});
      return;
    }
    if (typeof d.toolName !== 'string' || !d.toolId) return;
    const tool = toolName(d.toolName);
    const key = JSON.stringify([d.runtime,d.toolName,d.toolId]);
    if (a.kind === 'agent.tool_called') {
      pending.delete(key);
      const m = messages.get(a.seq);
      if (!m) return;
      const args = typeof d.input === 'string' ? parseJson(d.input) : d.input;
      if (!args || typeof args !== 'object') return;
      const temporary = tool === 'openviking_remember' && typeof args.preference === 'string'
        && args.decision_id === m.event && /(?:仅限本次|只在这次|就这一次|只限这次|这次就|这一次就|仅这一次|这次先)/.test(m.text)
        && !/(?:以后|今后|每次|记住|长期|一律)/.test(m.text);
      pending.set(key,{ seq:a.seq, id:a.id, hash:fingerprint(args), temporary, operation:toolOperation(tool,args.action) });
      return;
    }
    const call = pending.get(key);
    pending.delete(key);
    // Steering can change the activity's latest sequence while a tool runs.
    const seq = call?.seq ?? a.seq;
    if (!messages.has(seq)) return;
    const signature = call?.hash && JSON.stringify([seq,d.runtime,d.toolName,call.hash]);
    if (isSearch(tool)) {
      if (a.status === 'FAILED') flag(seq,'searchFailed',a.id);
      if (a.status === 'COMPLETED' && /^(?:No matching context found|Found 0 item|No results? found|No grep matches found|No files matched)/i.test(String(d.output).trim())) {
        const prior = emptySearches.get(seq);
        if (prior && a.at-prior.at <= 5*minute) flag(seq,'searchEmpty',{first:prior.id,last:a.id});
        emptySearches.set(seq,a);
      } else emptySearches.delete(seq);
    }
    if (a.status === 'COMPLETED') {
      if (signature) {
        const compact = compacted.get(d.runtime), prior = completed.get(signature);
        if (compact && prior && prior.id < compact.id && compact.id < call.id &&
            compact.at-prior.at <= 5*minute && a.at-compact.at <= 5*minute) {
          flag(seq,'compactRepeat',{tool,first:prior.id,compact:compact.id,last:call.id});
        }
        completed.set(signature,{id:a.id,at:a.at});
      }
      if (call?.temporary) flag(seq,'temporary',{ id:call.id, completed:a.id });
      if (signature) failures.delete(signature);
      streaks.delete(seq);
      return;
    }
    if (a.status !== 'FAILED') return;
    const error = String(d.error ?? '').split(/Received arguments:|\n\s*at /)[0].slice(0,512);
    const evidence = {id:a.id,tool};
    if (!/^Delivery blocked:/i.test(error)) flag(seq,'toolFailure',evidence);
    const ov = ovFailure(error);
    const operation = call?.operation ?? tool;
    const timer = operation === 'create_timer' && timerArgumentErrors(error);
    const invalid = ov ? ov.invalid : Boolean(timer) || /^(?:Validation failed|Invalid (?:arguments|parameters|input)|OpenViking rejected the input)|must (?:be|not have)|schema validation|missing required (?:argument|parameter|field)/i.test(error);
    if (invalid) flag(seq,'toolArgs',evidence);
    if (timer?.schedule) flag(seq,'timerSchedule',evidence);
    if (timer?.delivery) flag(seq,'timerDelivery',evidence);
    // A range can start after the call. For messages, the CLI still names
    // the operation in its error. Reject a conflicting recorded operation.
    const query = /^lark-cli (list chat messages|list thread messages|search messages) (exceeded the output limit\.|returned invalid JSON\b)/.exec(error);
    if (query && (operation === 'messages' || operation === query[1].replaceAll(' ','_'))) {
      flag(seq,query[2].startsWith('exceeded') ? 'queryLimit' : 'queryJson',evidence);
    }
    if (ov ? ov.denied : /permission denied|access denied|unauthorized|forbidden|no permission|insufficient scope|lacks? (?:the )?permission|权限不足|无权限|EACCES|\b403\b/i.test(error)) flag(seq,'toolDenied',evidence);
    if (ov ? ov.unavailable : /tool (?:not found|unavailable|does not exist)|unknown tool|temporarily unavailable|command not found|ECONNREFUSED|MCP server.*disconnected/i.test(error)) flag(seq,'toolUnavailable',evidence);
    if (ov ? ov.timeout : timedOut(error)) flag(seq,'toolTimeout',evidence);
    if (/^You have used your own tools|tool budget (?:exhausted|exceeded)/i.test(error)) flag(seq,'toolBudget',evidence);
    if (invalid && isSearch(tool)) flag(seq,'searchArgs',evidence);
    if (['openviking_remember','openviking_write','openviking_add_resource','openviking_forget'].includes(tool)) flag(seq,'writeFailed',evidence);
    if (['openviking_read','openviking_list','read_openviking_session_context'].includes(tool)) flag(seq,'readFailed',evidence);
    // Tool events attach to the latest input of the turn. A run of failures
    // need not mean the tool was acting on that particular message.
    const last = streaks.get(seq);
    const run = last && a.at - last.start <= 2*minute ? last : { start:a.at, first:a.id, count:0 };
    streaks.set(seq,run);
    if (++run.count >= 3) flag(seq,'streak',{ count:run.count, first:run.first, last:a.id });
    if (!signature) return;
    const previous = failures.get(signature);
    if (previous && previous.id !== call.id && a.at - previous.at <= 5*minute) {
      flag(seq,'retry',{ tool, first:previous.id, last:call.id });
      if (isSearch(tool)) flag(seq,'searchRetry',{ first:previous.id, last:call.id });
    }
    failures.set(signature,{ id:call.id, at:a.at });
  };
}

export function activitySignals(messages,flag) {
  const stale = new Map();
  const tool = toolSignals(messages,flag);
  return (a,d) => {
    if (a.kind === 'agent.turn_started' || a.kind === 'agent.steered') promptSignals(messages,a,d);
    if (['agent.tool_called','agent.tool_completed','agent.context_compacted'].includes(a.kind)) tool(a,d);
    if (a.kind === 'delivery.silent' && a.status === 'SUPERSEDED') {
      const m = messages.get(d.decisionSeq ?? a.seq);
      if (m) m.superseded = true;
    }
    if (a.kind === 'delivery.blocked') {
      const seq = d.decisionSeq ?? a.seq;
      if (d.code === 'stale_decision') {
        const m = messages.get(seq);
        if (m && (d.tool === 'reply_message' || d.tool === 'send_message')) m.blockedReply = a.id;
        const count = (stale.get(seq) ?? 0)+1;
        stale.set(seq,count);
        if (count >= 2) flag(seq,'stale',{ count,id:a.id });
      }
      if (['attribution_rejected','covers_rejected','invalid_response_scope'].includes(d.code)) {
        flag(seq,'scope',{ code:d.code,id:a.id });
      }
    }
    if (a.kind === 'agent.turn_completed' && a.status === 'completed') {
      if (Array.isArray(d.inboundSeqs) && d.inboundSeqs.length > 1) {
        for (const seq of d.inboundSeqs) {
          const m = messages.get(seq);
          if (m?.mention) m.batch = {seqs:d.inboundSeqs,end:a.at};
        }
      }
      const batch = Array.isArray(d.inboundSeqs) ? d.inboundSeqs.length : 1;
      if (d.durationMs >= 5*minute) flag(a.seq,'slow',{ id:a.id, seconds:Math.round(d.durationMs/1000), batch });
    }
  };
}

export function taskSignals({db,columns,start,end,flag,tasks,reports,unavailable}) {
  const deliveries = columns('task_report_deliveries');
  // A delivered report may cover only part of a round. Mark the later
  // assignment for inspection, never use it alone to reject a new input.
  const delivered = tasks.size && reports && ['id','status','action','sent_at_ms'].every(k => columns('outbox').has(k))
    && db.prepare(`SELECT o.id,o.sent_at_ms AS sent FROM task_inputs i
    JOIN task_rounds tr USING(task_id,round)
    JOIN task_reports p USING(task_id,round)
    JOIN task_report_deliveries d ON d.report_id=p.id
    JOIN outbox o ON o.id=d.outbox_id
    WHERE i.seq=? AND i.task_id=? AND i.role='owner' AND tr.outcome='done'
    AND p.state='done' AND ${reportStatusSql(columns)}='SENT'
    AND i.created_at_ms<=p.created_at_ms AND p.created_at_ms<=o.sent_at_ms
    AND o.sent_at_ms<? ORDER BY o.sent_at_ms,o.id LIMIT 1`);
  for (const [seq,rows] of tasks) {
    const ids = [...new Set(rows.map(r=>r.task))];
    // Treat only a complete, distinct plan on this exact request as
    // intentional fan-out. Keep hand-backs and mixed legacy claims visible.
    const planned = rows.length === ids.length && rows.every(r => r.workKey && r.returned == null)
      && new Set(rows.map(r => r.workKey)).size === ids.length;
    if (planned) continue;
    if (ids.length > 1) {
      flag(seq,'multi',ids);
      if (delivered) for (const task of ids) {
        const report = delivered.get(seq,task,end);
        const next = report && rows.find(r => r.task !== task && r.assigned > report.sent);
        if (next) {
          flag(seq,'redispatch',{task,next:next.task,outbox:report.id,delay:next.assigned-report.sent});
          break;
        }
      }
    }
    const handoffs = [];
    for (const r of rows) {
      if (handoffs.at(-1)?.task === r.task) continue;
      handoffs.push(r);
      if (handoffs.length >= 3 && r.assigned-handoffs.at(-3).assigned <= 30*minute) {
        flag(seq,'handoffs',handoffs.slice(-3).map((item) => item.task));
      }
    }
    const counts = new Map();
    for (const r of rows) {
      if (!r.returned || r.returned >= end) continue;
      const next = rows.find(item => item.assigned > r.returned && item.task !== r.task);
      flag(seq,'returned',{task:r.task,next:next?.task});
      const count = (counts.get(r.task) ?? 0)+1;
      counts.set(r.task,count);
      if (count >= 2) flag(seq,'repeatReturn',{ task:r.task, count });
    }
  }
  // Current daemons insert a delivery only for a selected report. Older
  // databases also held candidates, gated by an explicit ready flag.
  const legacyReady = deliveries.has('ready');
  if ((legacyReady || (deliveries.has('inbox_id') && deliveries.has('created_at_ms')))
    && ['report_id','settled_by','settled_at_ms','outbox_id'].every(c => deliveries.has(c))
    && ['origin_seq','outcome','task_id','round'].every(c => columns('task_rounds').has(c))
    && ['id','task_id','round','state','created_at_ms'].every(c => columns('task_reports').has(c))) {
    // Late sends replace "unrelayed". Check the final report row, not a
    // historical warning. Explicit stay_silent is already a disposition.
    for (const r of db.prepare('SELECT tr.origin_seq AS seq,p.task_id AS task,p.id AS report,d.settled_by AS reason '
      + 'FROM task_reports p JOIN task_rounds tr USING(task_id,round) JOIN task_report_deliveries d ON d.report_id=p.id '
      + "WHERE p.state='done' AND tr.outcome='done' AND p.created_at_ms>=? AND p.created_at_ms<? AND d.outbox_id IS NULL "
      + "AND ((d.settled_by='unrelayed' AND d.settled_at_ms<?) OR (d.settled_at_ms IS NULL AND d.settled_by IS NULL AND "
      + (legacyReady ? 'd.ready=1 AND p.created_at_ms' : 'd.created_at_ms') + '<=?))').iterate(start,end,end,end-15*minute)) {
      flag(r.seq,'unrelayed',{ task:r.task,report:r.report,expired:r.reason === 'unrelayed' });
    }
  } else unavailable.push('unrelayed');
  const fields = columns('tasks');
  if (!['id','title','origin_scope','origin_seq','parent_id','created_at_ms'].every(c => fields.has(c))) {
    unavailable.push('sameTitle');
    return;
  }
  const titles = new Map();
  for (const r of db.prepare('SELECT id,title,origin_scope,origin_seq,created_at_ms AS at,'
    + (fields.has('work_key') ? 'work_key' : 'NULL AS work_key') + ' FROM tasks '
    + 'WHERE parent_id IS NULL AND origin_scope IS NOT NULL AND created_at_ms>=? AND created_at_ms<? ORDER BY created_at_ms,id').iterate(start,end)) {
    const title = r.title?.trim().replace(/\s+/g,' ').toLowerCase();
    if (!title || title.length < 6 || !r.origin_scope) continue;
    const key = JSON.stringify([r.origin_scope,title]);
    const prior = titles.get(key);
    const siblings = prior?.work_key && r.work_key && prior.work_key !== r.work_key && prior.origin_seq === r.origin_seq;
    if (prior && !siblings && r.at - prior.at <= 10*minute) flag(r.origin_seq,'sameTitle',{ first:prior.id, next:r.id });
    titles.set(key,r);
  }
}

// Only an explicit covered_by establishes shared handling. A reply to a
// neighbouring input can help a reviewer, but cannot settle this message.
function mentionSignals(messages,decisions,tasks,responded,end,flag) {
  for (const m of messages.values()) {
    if (!m.mention || m.chat_type !== 'group' || m.sender_type !== 'user' || end-m.received < 10*minute) continue;
    const decision = decisions.get(m.seq);
    if (m.shared) {
      flag(m.seq,'sharedMention',m.shared);
      continue;
    }
    if (m.superseded || responded.has(m.seq) || tasks.has(m.seq) || decision === 'delivered') continue;
    if (decision === 'silent') {
      flag(m.seq,'silentMention',m.mention);
      continue;
    }
    const later = m.batch?.seqs.find(seq => {
      const other = messages.get(seq);
      return seq > m.seq && other?.replyAt >= m.received && other.replyAt <= m.batch.end
        && m.conv_key && m.conv_key === other.conv_key && m.connector === other.connector;
    });
    flag(m.seq,m.blockedReply ? 'blockedReply' : 'unanswered',{id:m.blockedReply ?? m.mention,later});
  }
}

export function deliverySignals({db,columns,start,end,flag,messages,decisions,tasks,flags,blocks}) {
  function recordReply(message,o) {
    if (!o.textAction || o.caller !== 'agent' || o.ownerNotice) return;
    // Preserve the original slow-reply rule, including interim replies.
    message.first ??= {id:o.id,at:o.at};
    if (!o.acknowledgement) message.firstContentAt ??= o.at;
  }
  const sent = new Map(), responded = new Set(), duplicates = new Map();
  const targets = new Map();
  for (const [seq,a] of blocks) flag(seq,'thread',{id:a.id});
  for (const m of messages.values()) {
    if (m.message_id) targets.set(JSON.stringify([m.connector,m.message_id]),m);
  }
  for (const o of deliveriesFor(db,columns,start,end)) {
    const {textAction,payload} = o;
    const quoted = payload?.message_id && targets.get(JSON.stringify([o.connector,payload.message_id]));
    const target = sameDestination(o,quoted) ? quoted : null;
    const m = messages.get(o.seq);
    if ((o.status === 'FAILED' || o.status === 'UNCERTAIN') && withdrawnReply(o)) {
      flag(o.seq,'withdrawnReply',{outbox:o.id,status:o.status});
    }
    if (o.status === 'UNCERTAIN') {
      if (textAction) {
        flag(o.seq,'uncertain',o.id);
        if (sameDestination(o,m)) responded.add(o.seq);
        if (target) responded.add(target.seq);
      }
      continue;
    }
    if (o.status !== 'SENT' || o.at == null) continue;
    if (target && target.received <= o.at) {
      responded.add(target.seq);
      recordReply(target,o);
    }
    if (!sameDestination(o,m) || m.received > o.at) continue;
    responded.add(m.seq);
    if (!textAction) continue;
    if (!payload?.message_id && o.conv_key && o.conv_key === (m.conv_key ?? m.scope_key)) {
      recordReply(m,o);
    }
    const block = blocks.get(m.seq);
    if (block && o.at > block.at) {
      flag(m.seq,'thread',{id:block.id,sent:o.id});
      blocks.delete(m.seq);
    }
    if (o.caller === 'agent') m.replyAt ??= o.at;
    sent.set(m.seq,o.id);
    const text = payload?.content?.text;
    if (typeof text !== 'string' || !text.trim()) continue;
    if (m.noTable && target?.seq === m.seq && payload.content.type === 'markdown'
      && /^\s*\|.+\|\s*\r?\n\s*\|(?:\s*:?-{3,}:?\s*\|){2,}/m.test(text)) {
      flag(m.seq,'tablePreference',{ input:m.noTable,outbox:o.id });
    }
    if (!o.remote_message_id || !(payload.message_id || payload.chat_id)) continue;
    const key = JSON.stringify([m.seq,o.connector,o.conv_key,payload.message_id,payload.chat_id,payload.content.type,digest(text.trim())]);
    const prev = duplicates.get(key);
    if (prev && prev.remote !== o.remote_message_id && o.at-prev.at <= 2*minute) {
      flag(m.seq,'duplicate',{ first:prev.id, next:o.id });
    }
    duplicates.set(key,{ id:o.id, remote:o.remote_message_id, at:o.at });
  }
  mentionSignals(messages,decisions,tasks,responded,end,flag);
  const prior = new Map();
  for (const m of messages.values()) {
    const decision = decisions.get(m.seq);
    if (sent.has(m.seq) && (decision === 'missing' || flags.get(m.seq)?.missing)) flag(m.seq,'sentMissing',sent.get(m.seq));
    if (BOT_SENDERS.has(m.sender_type) && m.botDepth >= 3 && sent.has(m.seq)) flag(m.seq,'bots',m.botDepth);
    if (m.sender_type !== 'user') continue;
    if (!m.sender_id || !m.scope_key) continue;
    const key = scopeOf(m);
    const previous = prior.get(key);
    if (previous && m.received >= previous.received && m.received-previous.received <= 30*minute
        && (m.mention || m.chat_type === 'p2p') && /怎么(?:还)?没(?:有)?回|为什么不回|还没(?:回|好|完)|不理我|有进展吗|进度怎么样|好了[吗没]|催一下|再问一次|any update\b/i.test(m.text)) {
      flag(m.seq,'chase',previous.seq);
    }
    prior.set(key,m);
  }
}
