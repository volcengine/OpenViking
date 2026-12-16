// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// A decision point has two clocks. A proposed action sees only what was
// available at ingress. The independent observation window follows the
// assigned rounds, even across a restart or another chat interrupting them.
import { addressedTo, fields, recordedAddress, taskFacts, toolName } from './quality-facts.mjs';
export { addressedTo } from './quality-facts.mjs';
import { createHash } from 'node:crypto';
import { clip, parseJson } from './instance.mjs';
import { outboxText, messageText } from './text.mjs';
import { redactSensitive } from '../../../daemon/src/logger.mjs';

const minute = 60_000;
const hour = 60 * minute;
export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const numeric = (v) => Number.isSafeInteger(v) && v > 0;
const token = (s) => typeof s === 'string' && /^[a-zA-Z0-9._-]{1,64}$/.test(s) ? s : 'unknown';

// No raw prompt, memory file, tool arguments, delivery error or model trace
// crosses the inference boundary. Redaction reduces risk, it is not anonymity.
export function maskText(value, limit = 300) {
  const s = String(value ?? '');
  if (/-----BEGIN [\w ]*PRIVATE KEY|(?:\b(?:AKLT|AKIA|ASIA)[A-Z0-9]{12,})|(?:密钥|口令|密码|令牌|secret|token|password|api[_ -]?key|access[_ -]?key)\s*[:=：]\s*["']?[^\s]{5,}/i.test(s)) return '[敏感片段已省略]';
  return clip(redactSensitive(s)
    .replace(/(?:https?|viking|ssh|file):\/\/[^\s）)\]】>]+/gi, '[链接]')
    .replace(/\/(?:Users|home|root|private|tmp|var|mnt|data)\/[^\s，。；]+/g, '[路径]')
    .replace(/[a-z]:\\[^\s]+/gi, '[路径]')
    .replace(/\b(?:om|oc|ou|on|omt|cli|img|file|u|ark|sk|ghp)[_-][A-Za-z0-9._-]{5,}/gi, '[标识]')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi, '[邮箱]')
    .replace(/\b(?:[a-z0-9-]+\.)+(?:cn|com|net|org|io|internal|ai|dev)\b(?:\/\S*)?/gi,'[域名]')
    .replace(/@(?:_user_\d+|[\p{L}\p{N}_.-]+)/gu, '@成员')
    .replace(/(?:Bearer|Basic)\s+[a-z0-9_+.=/-]+/gi,'[凭据]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b|\d{7,}|[a-z0-9+_=-]{28,}/gi, '[标识]')
    .replace(/[\u0000-\u001f\s]+/g, ' ').trim(), limit);
}

function describe(row,limit = 460) {
  // Leave mentions as anonymous placeholders, including in the current input.
  return maskText(messageText({...row, mentions_json:'[]'}, 2000), limit);
}

// A Worker can incorporate a change without restating it in the public reply.
// Keep only one bounded, matching statement, never a draft or a full report.
export function reportExcerpt(summary, text) {
  if (typeof summary !== 'string' || /<memory\b|\[daemon |\[chat=|-----BEGIN/i.test(summary)) return null;
  const words = new Set(text.toLowerCase().match(/#\d{2,}|[a-z][\w.-]{3,}|\p{Script=Han}{3,}/gu) ?? []);
  for (const word of [...words]) {
    if (/^\p{Script=Han}/u.test(word) && word.length > 3) {
      for (let i=0; i<=word.length-3; i++) words.add(word.slice(i,i+3));
    }
  }
  let best = '', score = 0;
  for (const part of summary.slice(0,3000).split(/[\n。！？]/)) {
    const line = part.toLowerCase();
    const hits = [...words].filter(w => line.includes(w));
    const relevance = hits.reduce((n,w) => n+Math.min(10,w.length),0);
    if (relevance <= score || !/[a-z0-9\p{Script=Han}]/iu.test(part)) continue;
    const start = Math.max(0,line.indexOf(hits[0])-65);
    best = maskText((start ? '…' : '')+part.slice(start),160);
    score = relevance;
  }
  return best && best !== '[敏感片段已省略]' ? best : null;
}

// Absolute timestamps, tenant, chat IDs, event IDs, actor IDs and sequence
// numbers are local join keys. Model references are unique only in a packet.
export function episodeInput(episode, observed = false) {
  const line = ({id,type,at,text,actor,task,round,state}) => ({
    id, type, seconds:Math.floor((at-episode.at)/1000), actor, task, round, state, text,
  });
  return {
    chat:episode.chat, addressed:episode.addressed, before:episode.before.map(line), message:line(episode.anchor),
    ...(observed ? {observedSeconds:Math.floor((episode.until-episode.at)/1000),
      actionsForM:episode.after.filter(e => e.type !== 'followup').map(line),
      otherMessages:episode.after.filter(e => e.type === 'followup').map(line), incomplete:episode.incomplete} : {}),
  };
}

const messageFields = 'seq, message_id, received_at_ms AS at, sender_id, sender_type, message_type, content, mentions_json';
const sameThread = "connector_instance=? AND tenant_key IS ? AND chat_id=? AND thread_id IS ? AND kind='message.created'";
const sameScope = sameThread+' AND scope_key=?';
const sentAction = "action IN ('message.reply','message.send')";
const aliases = new WeakMap();
// The only information taken from the wider chat is a local denylist for
// masking untagged names. Never use later aliases to condition an earlier input.
export function knownNames(reader, m) {
  if (!aliases.has(reader)) aliases.set(reader,new Map());
  const cache = aliases.get(reader);
  const key = JSON.stringify([m.connector_instance,m.tenant_key,m.chat_id]);
  if (!cache.has(key)) {
    const mentions = reader.all("SELECT e.received_at_ms AS at,e.mentions_json FROM connector_events e "+
      "WHERE connector_instance=? AND tenant_key IS ? AND chat_id=? AND mentions_json IS NOT NULL AND mentions_json!='[]' "+
      "ORDER BY received_at_ms DESC LIMIT 30000",m.connector_instance,m.tenant_key,m.chat_id);
    const first = new Map();
    for (const row of mentions) {
      const entries = parseJson(row.mentions_json);
      if (Array.isArray(entries)) for (const entry of entries) {
        const name = entry?.name;
        if (typeof name === 'string' && name.length >= 2 && name.length < 50) first.set(name,row.at);
      }
    }
    cache.set(key,[...first].sort(([a],[b]) => b.length-a.length));
  }
  return cache.get(key).filter(([,at]) => at <= m.at).map(([name]) => name);
}

// The count in the analysis form needs the same message and redaction checks
// as the preview, without assembling a timeline for every message.
export function episodeInputAt(reader, seq, end) {
  // Never widen the context to the entire chat because an archive lacks
  // a field needed to enforce the original tenant and thread boundary.
  const events = fields(reader,'connector_events');
  if (!['tenant_key','thread_id','scope_key','conv_key','sender_id','parent_id','message_id'].every(k=>events.has(k))) return null;
  const m = reader.get('SELECT '+messageFields+',event_id,connector_instance,tenant_key,chat_id,thread_id,scope_key,conv_key,chat_type,parent_id FROM connector_events ' +
    "WHERE seq=? AND kind='message.created' AND received_at_ms<?",seq,end);
  if (!m?.chat_id || !m.scope_key || !m.event_id || !numeric(m.at)) return null;
  return {message:m,text:describe(m)};
}

export function buildEpisode(reader, seq, end, input = episodeInputAt(reader,seq,end)) {
  if (!input) return null;
  const {message:m,text} = input;
  const tasks = taskFacts(reader);
  const scope = [m.connector_instance,m.tenant_key,m.chat_id,m.thread_id,m.scope_key];
  const at = m.at, until = Math.min(end,at+24*hour);
  const before = [], after = [];
  const actors = new Map();
  const actor = (row) => {
    if (row.sender_type === 'bot') return 'bot';
    if (!row.sender_id) return 'unknown';
    if (!actors.has(row.sender_id)) actors.set(row.sender_id,'user'+(actors.size+1));
    return actors.get(row.sender_id);
  };
  const message = (row,type,limit) => ({type,at:row.at,seq:row.seq,actor:actor(row),text:describe(row,limit)});
  const names = knownNames(reader,m);
  const anchor = {type:'input',at,seq,actor:actor(m),text,id:'M'};
  const preceding = reader.all('SELECT '+messageFields+' FROM connector_events WHERE '+sameScope+
    ' AND received_at_ms>=? AND received_at_ms<? AND seq<? ORDER BY seq DESC LIMIT 6', ...scope,at-2*hour,at,seq);
  // Include an explicit parent even after a long gap, never a sibling thread.
  if (m.parent_id && !preceding.some(r => r.message_id === m.parent_id)) {
    const parent = reader.get('SELECT '+messageFields+' FROM connector_events WHERE '+sameScope+
      ' AND message_id=? AND received_at_ms<? AND seq<? ORDER BY seq DESC LIMIT 1',...scope,m.parent_id,at,seq);
    if (parent) preceding.push(parent);
  }
  for (const p of preceding) {
    const row = message(p,p.message_id === m.parent_id ? 'parent' : 'history',180);
    if (tasks.rounds) {
      const assignment = reader.get("SELECT task_id AS task,round FROM task_inputs WHERE seq=? AND role='owner' AND created_at_ms<? ORDER BY created_at_ms DESC,id DESC LIMIT 1",p.seq,at);
      if (/^t\d{1,8}$/.test(assignment?.task) && numeric(assignment.round)) Object.assign(row,assignment);
    }
    before.push(row);
  }
  if (m.conv_key) {
    const prior = reader.all('SELECT o.id,o.sent_at_ms AS at,o.payload_json FROM outbox o '+
      'JOIN connector_events e ON o.inbound_seq=e.seq WHERE o.connector=? AND o.chat_id=? AND o.conv_key=? AND o.created_at_ms>=? AND o.created_at_ms<? '+
      'AND e.connector_instance=? AND e.tenant_key IS ? AND e.chat_id=? AND e.thread_id IS ? AND e.scope_key=? '+
      "AND o.status='SENT' AND "+sentAction+' AND o.sent_at_ms>=e.received_at_ms '+
      'AND o.sent_at_ms>=? AND o.sent_at_ms<? ORDER BY o.sent_at_ms DESC,o.id DESC LIMIT 3',
      m.connector_instance,m.chat_id,m.conv_key,at-3*hour,at,...scope,at-2*hour,at);
    for (const o of prior) before.push({type:'previousReply',at:o.at,outbox:o.id,text:maskText(outboxText(parseJson(o.payload_json)),210)});
  }

  const covered = fields(reader,'decisions').has('covered_by') ? 'covered_by' : 'NULL AS covered_by';
  const decision = reader.get('SELECT outcome,'+covered+',decided_at_ms AS at FROM decisions '+
    'WHERE seq=? AND connector_instance=? AND event_id=? AND decided_at_ms>=? AND decided_at_ms<?',
    seq,m.connector_instance,m.event_id,at,until);
  if (decision) after.push({type:decision.covered_by ? 'sharedDecision' : 'decision',
    at:decision.at,state:token(decision.outcome)});
  const receipt = reader.get("SELECT detail_json FROM activities WHERE inbound_seq=? AND kind='message.received' "+
    "AND occurred_at_ms>=? AND occurred_at_ms<? ORDER BY id LIMIT 1",seq,at,until);
  let addressed = recordedAddress(parseJson(receipt?.detail_json))?.target;
  // Use the bounded time index, not a full scan of the two most common kinds.
  const prompts = addressed ? [] : reader.all("SELECT inbound_seq,detail_json FROM activities WHERE +kind IN ('agent.turn_started','agent.steered') "+
    'AND occurred_at_ms>=? AND occurred_at_ms<=? AND instr(detail_json,?)>0 ORDER BY occurred_at_ms,id LIMIT 4',
    at,Math.min(until-1,decision?.at ?? at+5*minute),m.event_id);
  for (const p of prompts) {
    const d = parseJson(p.detail_json);
    if (p.inbound_seq !== seq && !(Array.isArray(d?.inboundSeqs) && d.inboundSeqs.includes(seq))) continue;
    addressed = addressedTo(d?.input,m.event_id);
    if (addressed) break;
  }
  const signals = reader.all("SELECT id,kind,status,occurred_at_ms AS at,detail_json FROM activities WHERE inbound_seq=? "+
    "AND kind IN ('delivery.blocked','agent.decision_missing','agent.tool_completed','agent.tool','agent.turn_completed') "+
    'AND occurred_at_ms>=? AND occurred_at_ms<? ORDER BY occurred_at_ms,id LIMIT 101',seq,at,until);
  let incomplete = signals.length > 100;
  const actions = [];
  for (const a of signals) {
    const d = parseJson(a.detail_json) ?? {};
    const tool = token(toolName(d.toolName));
    const event = {at:a.at,activity:a.id};
    if (a.kind === 'delivery.blocked') actions.push({...event,type:'blocked',state:token(d.code)});
    else if (a.kind === 'agent.decision_missing') actions.push({...event,type:'decisionNotice',state:token(a.status)});
    else if (a.kind === 'agent.turn_completed' && a.status === 'failed') actions.push({...event,type:'runtimeFailure'});
    else if (a.kind.startsWith('agent.tool') && (a.status === 'FAILED' || /^openviking_/.test(tool))) {
      actions.push({...event,type:'tool',state:token(a.status),text:tool});
    }
  }
  after.push(...actions.slice(0,6));
  incomplete ||= actions.length > 6;
  const assignments = tasks.origin ? reader.all(
    'SELECT i.task_id AS task,i.round,i.created_at_ms AS at,'+
    (tasks.handback ? 'i.handed_back_at_ms' : 'NULL')+' AS returned,r.origin_seq AS origin '+
    'FROM task_inputs i JOIN task_rounds r ON i.task_id=r.task_id AND i.round=r.round '+
    "WHERE i.seq=? AND i.role='owner' AND i.created_at_ms>=? AND i.created_at_ms<? ORDER BY i.created_at_ms,i.id LIMIT 6",seq,at,until) : [];
  incomplete ||= assignments.length > 5;
  const linked = new Map();
  for (const assignment of assignments.slice(0,5)) {
    const {task,round,returned,origin} = assignment;
    if (!/^t\d{1,8}$/.test(task) || !numeric(round)) continue;
    const link = {task,round};
    const wasReturned = returned >= assignment.at && returned < until;
    after.push({...link,type:origin !== seq ? 'route' : round > 1 ? 'reopen' : 'create',at:assignment.at});
    if (wasReturned) {
      // One activity may describe multiple inputs handed back together.
      // Require the exact same task, round, handback and conversation.
      const reason = reader.get("SELECT a.id,a.summary FROM activities a JOIN task_inputs i ON i.seq=a.inbound_seq "+
        "JOIN connector_events e ON e.seq=i.seq WHERE a.kind='task.handed_back' AND i.task_id=? AND i.round=? "+
        "AND i.handed_back_at_ms=? AND a.occurred_at_ms>=? AND a.occurred_at_ms<? "+
        "AND e.connector_instance=? AND e.tenant_key IS ? AND e.chat_id=? AND e.thread_id IS ? AND e.scope_key=? "+
        "AND a.summary LIKE ? ORDER BY a.occurred_at_ms,a.id LIMIT 1",
        task,round,returned,returned,Math.min(until,returned+1000),...scope,task+' handed back %');
      after.push({...link,type:'handback',at:returned,...(reason ? {activity:reason.id,
        text:maskText(reason.summary.replace(/^t\d+ handed back \d+:\s*/,''),140)} : {})});
    }
    // The task may have switched settings again since then. Only keep the
    // kind of refusal recorded for this input's round, never the CLI error.
    if (origin === seq) {
      const refused = reader.all("SELECT id,occurred_at_ms AS at,detail_json FROM activities "+
        "WHERE kind='task.asked_refused' AND occurred_at_ms>=? AND occurred_at_ms<? ORDER BY id",
        assignment.at,wasReturned ? returned : until);
      for (const event of refused) {
        const d = parseJson(event.detail_json);
        if (d?.task === task && d.round === round && ['model','effort'].includes(d.what)) {
          after.push({...link,type:'settingRefused',activity:event.id,at:event.at,state:d.what});
        }
      }
    }
    // A round's report may cover another input. Do not count it as an answer
    // to M, and never copy Worker drafts or the contents of another scope.
    if (!tasks.reportText) continue;
    const inScope = origin === seq || reader.get('SELECT 1 FROM connector_events WHERE seq=? AND '+sameScope,origin,...scope);
    const reports = reader.all('SELECT p.id,p.state,p.created_at_ms AS at,d.outbox_id AS outbox,substr(p.summary,1,3000) AS summary FROM task_reports p '+
      'LEFT JOIN task_report_deliveries d ON p.id=d.report_id WHERE p.task_id=? AND p.round=? '+
      'AND p.created_at_ms>=? AND p.created_at_ms<? ORDER BY p.created_at_ms DESC,p.id DESC LIMIT 4',
      task,round,assignment.at,wasReturned ? returned : until);
    incomplete ||= reports.length > 3;
    for (const r of reports.slice(0,3)) {
      const excerpt = inScope && r.state !== 'progress' ? reportExcerpt(r.summary,anchor.text) : null;
      after.push({...link,type:'report',state:token(r.state),at:r.at,report:r.id,...(excerpt ? {text:excerpt} : {})});
      if (r.outbox) linked.set(r.outbox,link);
    }
  }
  const deliveries = reader.all('SELECT id,action,status,sent_at_ms,created_at_ms,updated_at_ms,payload_json,conv_key,chat_id,connector '+
    "FROM outbox WHERE inbound_seq=? AND action IN ('message.reply','message.send','message.react') AND created_at_ms>=? AND created_at_ms<? ORDER BY id LIMIT 11",seq,at,until);
  incomplete ||= deliveries.length > 10;
  for (const o of deliveries.slice(0,10)) {
    const payload = parseJson(o.payload_json);
    const time = o.status === 'SENT' ? o.sent_at_ms : o.updated_at_ms;
    if (!numeric(time) || time < at || time >= until) continue;
    const direct = o.connector === m.connector_instance && o.chat_id === m.chat_id &&
      (payload?.message_id ? payload.message_id === m.message_id : m.conv_key && o.conv_key === m.conv_key);
    const sent = direct && o.status === 'SENT' && o.action !== 'message.react';
    after.push({at:time,outbox:o.id,...linked.get(o.id),type:!direct ? 'otherTarget' : o.action === 'message.react' ? 'reaction' : 'send',
      state:token(o.status),...(sent ? {text:maskText(outboxText(payload),380)} : {})});
  }
  for (const [outbox,link] of linked) {
    if (!m.conv_key || deliveries.some(o => o.id === outbox)) continue;
    // A reply on another input can be relevant, but only when both its
    // destination and the input that it quotes are in this exact scope.
    const other = reader.get('SELECT o.sent_at_ms AS at,o.inbound_seq AS seq,o.payload_json,e.message_id '+
      "FROM outbox o JOIN connector_events e ON o.inbound_seq=e.seq WHERE o.id=? AND o.inbound_seq!=? "+
      "AND o.connector=? AND o.chat_id=? AND o.conv_key=? AND o.status='SENT' AND "+sentAction+
      " AND o.sent_at_ms>=e.received_at_ms AND o.sent_at_ms>=? AND o.sent_at_ms<? AND e.connector_instance=? AND e.tenant_key IS ? AND e.chat_id=? "+
      "AND e.thread_id IS ? AND e.scope_key=? LIMIT 1",outbox,seq,m.connector_instance,m.chat_id,m.conv_key,at,until,...scope);
    if (!other) {
      const sent = reader.get("SELECT sent_at_ms AS at FROM outbox WHERE id=? AND status='SENT' "+
        ' AND '+sentAction+' AND sent_at_ms>=? AND sent_at_ms<?',outbox,at,until);
      if (sent) after.push({...link,type:'unverifiedTarget',outbox,at:sent.at,state:'SENT'});
      continue;
    }
    const payload = parseJson(other.payload_json);
    if (payload?.message_id && payload.message_id !== other.message_id) continue;
    after.push({...link,type:'roundSend',outbox,at:other.at,seq:other.seq,state:'SENT',text:maskText(outboxText(payload),280)});
  }
  // covered_by points to the deciding input. It is **not** a receipt or an
  // outbox id. Expose nearby sends as context without attributing them to M.
  if (m.conv_key && decision?.covered_by && decision.outcome === 'delivered') {
    const shared = reader.all('SELECT o.id,o.sent_at_ms AS at,o.payload_json,e.seq,e.message_id '+
      'FROM connector_events e JOIN outbox o ON o.inbound_seq=e.seq WHERE e.event_id=? '+
      'AND e.connector_instance=? AND e.tenant_key IS ? AND e.chat_id=? AND e.thread_id IS ? AND e.scope_key=? '+
      "AND e.kind='message.created' AND o.connector=? AND o.chat_id=? AND o.conv_key=? AND o.status='SENT' AND "+sentAction+
      ' AND o.sent_at_ms>=e.received_at_ms AND o.sent_at_ms>=? AND o.sent_at_ms<? ORDER BY o.sent_at_ms,o.id LIMIT 2',
      decision.covered_by,...scope,m.connector_instance,m.chat_id,m.conv_key,at,Math.min(until,decision.at+minute));
    for (const o of shared) {
      const payload = parseJson(o.payload_json);
      if (after.some(e => e.outbox === o.id) || (payload?.message_id && ![m.message_id,o.message_id].includes(payload.message_id))) continue;
      after.push({type:'sharedSend',at:o.at,seq:o.seq,outbox:o.id,state:'SENT',text:maskText(outboxText(payload),220)});
    }
  }
  if (m.sender_id && m.sender_type === 'user') {
    // On long-lived group threads a sender may never reply. Favor the bounded
    // time index over scanning the rest of that thread for five matches.
    const feedback = reader.all('SELECT '+messageFields+' FROM connector_events WHERE '+sameThread+' AND likely(scope_key=?)'+
      ' AND sender_id=? AND sender_type=? AND received_at_ms>=? AND received_at_ms<? AND seq>? ORDER BY seq LIMIT 5',
      ...scope,m.sender_id,m.sender_type,at,Math.min(until,at+45*minute),seq);
    for (const r of feedback.slice(0,4)) after.push(message(r,'followup',190));
    incomplete ||= feedback.length > 4;
  }

  const timeline = (rows, prefix) => rows.sort((a,b) => a.at-b.at).map((r,i) => ({...r,id:prefix+(i+1)}));
  const chat = m.chat_type === 'group' ? (m.thread_id ? 'thread' : 'group') : m.chat_type === 'p2p' ? 'private' : 'unknown';
  const episode = {at,until,chat,
    addressed:addressed ?? 'unknown',before:timeline(before,'P'),anchor,after:timeline(after,'E'),incomplete};
  for (const item of [...episode.before,anchor,...episode.after]) {
    if (item.text && item.type !== 'tool') for (const name of names) item.text = item.text.replaceAll(name,'[成员]');
  }
  if (addressed === 'me') anchor.text = anchor.text.replaceAll('@成员','@本助手');
  const identity = digest([scope,seq,m.event_id]);
  return {...episode, identity, group:digest(scope), fingerprint:digest([identity,episode])};
}
