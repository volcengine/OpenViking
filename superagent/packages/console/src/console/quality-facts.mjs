// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Local Vika adapters. Never return a raw database row, prompt, tool
// arguments or delivery payload from the Console's public quality API.
import { parseJson } from './instance.mjs';

// Share schema checks within each rule scan or task history read.
const schemas = new WeakMap();
export function fields(reader,table) {
  if (!schemas.has(reader)) schemas.set(reader,new Map());
  const schema = schemas.get(reader);
  if (!schema.has(table)) schema.set(table,new Set(reader.all('PRAGMA table_info('+table+')').map(r=>r.name)));
  return schema.get(table);
}

// Outbound metadata belongs to the reservation, not the provider payload.
function hasJournalDetail(columns) {
  const journal = columns('cognition_journal');
  return journal.has('dedupe_key') && journal.has('detail_json');
}

// Quality measures replies to the requester. Task history also shows private deliveries.
export function reportMessageSql(columns,{alias='o',final=false,timeline=false}={}) {
  const checks = [`coalesce(${alias}.action,'') IN ('message.reply','message.send')`];
  if (hasJournalDetail(columns)) {
    // A journaled numbered send cannot prove delivery without its binding.
    // Keep unknown or failed attempts visible even if the ledger is missing.
    let unbound = '';
    if (final) {
      const parts = columns('task_report_parts');
      const bound = parts.has('report_id') && parts.has('outbox_id')
        ? `EXISTS (SELECT 1 FROM task_report_parts x WHERE x.report_id=p.id AND x.outbox_id=${alias}.id)` : '0';
      unbound = `OR (${alias}.status='SENT' AND json_type(j.detail_json,'$.reportPart') IS NOT NULL AND NOT ${bound})`;
    }
    const owner = timeline ? '0' : "json_extract(j.detail_json,'$.notify')='owner'";
    checks.push(`NOT EXISTS (SELECT 1 FROM cognition_journal j WHERE j.dedupe_key='outbox:'||${alias}.id
      AND CASE WHEN json_valid(j.detail_json) THEN ${owner} ${unbound} END)`);
  }
  return checks.join(' AND ');
}

// Queries alias the report as p, delivery as d and final outbox row as o. A SENT
// final attempt proves a whole result only with every numbered receipt.
// Keep pre-parts databases readable without referencing a missing table.
export function reportStatusSql(columns,{timeline=false}={}) {
  const parts = columns('task_report_parts');
  const delivery = columns('task_report_deliveries');
  const invalid = ['o.sent_at_ms IS NULL OR p.created_at_ms IS NULL OR o.sent_at_ms<p.created_at_ms'];
  const owner = timeline ? " OR (coalesce(d.settled_by,'')='notify_owner' AND o.action='message.send')" : '';
  const route = delivery.has('settled_by')
    ? `coalesce(d.settled_by,'') IN ('reply_message','send_message')${owner}` : '1';
  if (delivery.has('ready')) invalid.push('d.ready IS NOT 1');
  if (parts.size) invalid.push(incompletePartsSql(parts,columns,timeline));
  return `CASE WHEN NOT (${route}) OR NOT (${reportMessageSql(columns,{final:true,timeline})}) THEN NULL
    WHEN o.status='SENT' AND (${invalid.join(' OR ')}) THEN NULL ELSE o.status END`;
}

function incompletePartsSql(parts,columns,timeline) {
  if (!parts.has('report_id')) return '1';
  const canVerify = ['part','total','outbox_id','destination'].every(field => parts.has(field));
  const incomplete = canVerify ? `LEFT JOIN outbox receipt ON receipt.id=x.outbox_id
    WHERE x.report_id=p.id GROUP BY x.report_id
    HAVING COUNT(*)<2 OR MIN(x.part)<>1 OR MAX(x.part)<>COUNT(*) OR COUNT(DISTINCT x.part)<>COUNT(*)
      OR SUM(CASE WHEN x.part=CAST(x.part AS INTEGER) THEN 1 ELSE 0 END)<>COUNT(*)
      OR COUNT(x.total)<>COUNT(*) OR MIN(x.total)<>COUNT(*) OR MAX(x.total)<>COUNT(*)
      OR COUNT(DISTINCT x.outbox_id)<>COUNT(*)
      OR COUNT(x.destination)<>COUNT(*) OR MIN(length(x.destination))=0 OR COUNT(DISTINCT x.destination)<>1
      OR COUNT(*)<>SUM(CASE WHEN receipt.status='SENT' AND ${reportMessageSql(columns,{alias:'receipt',timeline})}
        AND receipt.sent_at_ms BETWEEN p.created_at_ms AND o.sent_at_ms THEN 1 ELSE 0 END)
      OR MAX(CASE WHEN x.part=x.total THEN x.outbox_id END) IS NOT o.id` : 'WHERE x.report_id=p.id';
  return `EXISTS (SELECT 1 FROM task_report_parts x ${incomplete})`;
}

export function taskFacts(reader) {
  const has = (table,...keys) => keys.every(k=>fields(reader,table).has(k));
  const assigned = has('task_inputs','id','seq','role','task_id','created_at_ms');
  const rounds = assigned && has('task_inputs','round') && has('task_rounds','round','task_id');
  const reports = rounds && has('task_reports','id','round','task_id','state','created_at_ms') &&
    has('task_report_deliveries','report_id','outbox_id');
  return {assigned,rounds,handback:assigned && has('task_inputs','handed_back_at_ms'),
    reports:reports && has('task_rounds','outcome'),reportText:reports && has('task_reports','summary')};
}

export function sourceFacts(reader,start,end) {
  const {db} = reader;
  const columns = table => fields(reader,table);
  const eventFields = columns('connector_events');
  const extra = ['conv_key','scope_key','sender_id','message_id','tenant_key','chat_id','thread_id'].filter((key) => eventFields.has(key));
  const messages = new Map();
  for (const row of db.prepare(`SELECT seq, event_id AS event, connector_instance AS connector,
      ${extra.map((key) => key+',').join('')} substr(content,1,500) AS text, chat_type, sender_type,
      ${eventFields.has('thread_id') ? "thread_id IS NOT NULL AND thread_id != ''" : 'NULL'} AS threaded,
      received_at_ms AS received FROM connector_events
      WHERE kind='message.created' AND received_at_ms>=? AND received_at_ms<? ORDER BY seq`).iterate(start, end)) {
    messages.set(row.seq, row);
  }
  const tasks = new Map();
  const {assigned,handback,reports} = taskFacts(reader);
  if (assigned) {
    const keyed = ['id','origin_seq','work_key'].every(k => columns('tasks').has(k));
    for (const row of db.prepare(`SELECT seq,task_id AS task,created_at_ms AS assigned,
        ${keyed ? '(SELECT work_key FROM tasks t WHERE t.id=task_inputs.task_id AND t.origin_seq=task_inputs.seq)' : 'NULL'} AS workKey,
        ${handback ? 'handed_back_at_ms' : 'NULL'} AS returned FROM task_inputs
        WHERE role='owner' AND created_at_ms>=? AND created_at_ms<? ORDER BY created_at_ms,id`).iterate(start,end)) {
      if (!messages.has(row.seq)) continue;
      if (!tasks.has(row.seq)) tasks.set(row.seq, []);
      tasks.get(row.seq).push(row);
    }
  }
  const decisions = new Map();
  const covered = columns('decisions').has('covered_by') ? ',covered_by' : '';
  // A decision may use an edit or reaction as its event, outside the message index.
  const scope = ['tenant_key','chat_id','thread_id','scope_key'].filter(k=>eventFields.has(k));
  const link = covered && db.prepare(`SELECT seq FROM connector_events
    WHERE connector_instance=? AND event_id=? AND received_at_ms>=? AND received_at_ms<?
    ${scope.map(k=>'AND '+k+' IS ?').join(' ')}`);
  for (const row of db.prepare('SELECT seq,outcome'+covered+' FROM decisions WHERE decided_at_ms>=? AND decided_at_ms<?').iterate(start,end)) {
    decisions.set(row.seq,row.outcome);
    const m = messages.get(row.seq);
    if (m && row.covered_by) {
      m.shared = {decision:row.outcome,seq:link.get(m.connector,row.covered_by,start,end,...scope.map(k=>m[k]))?.seq};
    }
  }
  // Prefer the time index over the kind index. Otherwise SQLite scans each
  // kind's full history and sorts large input/tool payloads in a temp table.
  const activities = db.prepare(`SELECT id,kind,inbound_seq AS seq,status,occurred_at_ms AS at,detail_json,
      ${columns('activities').has('summary') ? "CASE WHEN status='failed' THEN substr(summary,1,1024) END" : 'NULL'} AS summary
      FROM activities WHERE occurred_at_ms>=? AND occurred_at_ms<? AND +kind IN
      ('agent.decision_missing','delivery.blocked','delivery.silent','agent.turn_completed','task.turn_completed','task.turn_started',
       'task.runtime_switched','task.asked_refused','agent.loop_stopped','agent.fallback','agent.context_compacted',
       'agent.tool_called','agent.tool_completed','message.received','agent.turn_started','agent.steered')
      ORDER BY occurred_at_ms,id`).iterate(start,end);
  const unavailable = [];
  if (!columns('outbox').has('last_error')) unavailable.push('withdrawnReply');
  if (!covered) unavailable.push('sharedMention');
  if (!assigned) unavailable.push('multi','handoffs');
  if (!eventFields.has('sender_id') || !eventFields.has('scope_key')) unavailable.push('chase','repeatCorrection');
  return {columns,messages,tasks,handback,reports,decisions,activities,unavailable};
}

export function* deliveriesFor(db,columns,start,end) {
  const fields = columns('outbox');
  if (!['id','action','status','sent_at_ms'].every(key => fields.has(key))) return;
  const optional = ['caller','chat_id','payload_json','remote_message_id','connector','conv_key'].map((key) =>
    fields.has(key) ? key : 'NULL AS '+key);
  if (fields.has('last_error')) optional.push("CASE WHEN action='message.reply' AND status IN ('FAILED','UNCERTAIN') THEN last_error END AS last_error");
  const timestamp = fields.has('created_at_ms') ? 'coalesce(sent_at_ms,created_at_ms)' : 'sent_at_ms';
  optional.push((fields.has('inbound_seq') ? 'inbound_seq' : 'NULL')+' AS seq');
  if (hasJournalDetail(columns)) {
    optional.push("(SELECT detail_json FROM cognition_journal WHERE dedupe_key='outbox:'||outbox.id) AS journal");
  }
  // The delivery ledger also identifies private sends when the journal is absent.
  const delivery = columns('task_report_deliveries');
  if (delivery.has('outbox_id') && delivery.has('settled_by')) {
    optional.push("EXISTS (SELECT 1 FROM task_report_deliveries d WHERE d.outbox_id=outbox.id AND d.settled_by='notify_owner') AS toOwner");
  }
  for (const o of db.prepare('SELECT id,action,status,sent_at_ms AS at,'+optional.join(',')
    + " FROM outbox WHERE action IN ('message.reply','message.send','message.react') AND "+timestamp+'>=? AND '+timestamp+'<? ORDER BY sent_at_ms,id').iterate(start,end)) {
    const metadata = o.journal && parseJson(o.journal);
    yield {...o,textAction:o.action !== 'message.react',payload:parseJson(o.payload_json),
      ownerNotice:!!o.toOwner || metadata?.notify === 'owner'};
  }
}

export const scopeOf = m => JSON.stringify([m.connector,m.tenant_key,m.chat_id,m.thread_id,m.scope_key,m.sender_id]);
export { toolName } from '../../console/tool-operation.js';
export const timedOut = text => /timed?[_ ]?out|ETIMEDOUT|deadline[_ ]exceeded|超时/i.test(text);
export const isSearch = name => name === 'openviking_search' || name === 'openviking_find';

// An outage notice to the owner may carry the triggering input's seq.
// Only the original destination can count as a response to that input.
export function sameDestination(outbox, message) {
  if (!message) return false;
  if (outbox.connector && outbox.connector !== message.connector) return false;
  if (outbox.chat_id && message.chat_id && outbox.chat_id !== message.chat_id) return false;
  // An explicit reply or reaction can be recorded under a different input's
  // conversation key. Its target message in the same chat is unambiguous.
  if (outbox.payload?.message_id && outbox.payload.message_id === message.message_id) return true;
  if (outbox.action === 'message.send' && outbox.caller && !outbox.conv_key &&
      (outbox.caller === 'daemon' || !outbox.chat_id)) return false;
  return !outbox.conv_key || !message.conv_key || outbox.conv_key === message.conv_key;
}

// Old Router records predate inputScope. Only interpret drivers whose
// archived totals include cache reads. Never infer the convention from size.
const legacyScopes = new Map([
  ['pi','lastCall'], ['codex','lastCall'], ['traex','lastCall'],
  ['claude','turn'], ['qoder','turn'], ['dsh','turn'],
]);

export function routerInputUsage(d) {
  const scope = Object.hasOwn(d,'inputScope') ? d.inputScope : legacyScopes.get(d.runtime);
  const {inputTokens:input, cachedInputTokens:cached} = d;
  if ((scope !== 'lastCall' && scope !== 'turn') || !Number.isSafeInteger(input)
      || !Number.isSafeInteger(cached) || cached < 0 || input < cached) return null;
  return {scope, fresh:input-cached};
}

// formatInboundLine puts mention after reply_to and its optional quote.
// Only the daemon's escaped, single-token quote can be skipped safely.
function headerAddress(header) {
  const [tags,quote] = header.split(' quote=',2);
  const reply = / reply_to=me(?: |$)/.test(tags);
  const mention = / mention=(me|other|mixed)(?: |$)/.exec(tags)?.[1] ??
    (quote && / reply_to=\S+$/.test(tags) ? /^[^\s=]+ mention=(me|other|mixed)(?: |$)/.exec(quote)?.[1] : undefined);
  return {event:/ event=(\S+)/.exec(tags)?.[1],mention,reply,depth:/ bots_since_human=(\d+)/.exec(tags)?.[1]};
}

// A nearby message, even in the same turn, can address someone else.
export function addressedTo(input, event) {
  if (!event || typeof input !== 'string') return null;
  for (const [,header] of input.matchAll(/^\[chat=([^\]\n]+)\]/gm)) {
    const address = headerAddress(header);
    if (address.event === event) return address.mention ?? (address.reply ? 'reply' : 'unspecified');
  }
  return null;
}

function recordedAddress(detail) {
  const a = detail?.address;
  if (typeof a?.replyToBot !== 'boolean' || ![null,'me','mixed','other'].includes(a.mention)) return null;
  return {target:a.mention ?? (a.replyToBot ? 'reply':'unspecified'),reply:a.replyToBot};
}

export function addressFact(m,a,d) {
  const address = recordedAddress(d);
  if (!address) return;
  m.addressSource = 'recorded';
  m.mention = address.target === 'me' ? a.id : null;
  m.repliesToBot = address.reply;
}

// Older daemons only recorded the formatted turn. Never read mentions from
// the body, a neighbouring event or quoted text as an instruction to this bot.
export function promptSignals(messages,a,d) {
  if (typeof d.input !== 'string') return;
  const seqs = Array.isArray(d.inboundSeqs) ? d.inboundSeqs : [a.seq];
  const inputs = new Map(seqs.map(seq => messages.get(seq)).filter(Boolean).map(m => [m.event,m]));
  for (const [,header] of d.input.matchAll(/^\[chat=([^\]\n]+)\]/gm)) {
    const {event,mention,reply,depth} = headerAddress(header);
    const m = inputs.get(event);
    if (!event || !m) continue;
    inputs.delete(event);
    if (m.addressSource !== 'recorded') {
      m.addressSource = 'legacy';
      if (mention === 'me') m.mention = a.id;
      if (reply) m.repliesToBot = true;
    }
    if (m.repliesToBot) m.botDepth = Number(depth);
    if (seqs.length === 1 && m.connector === 'lark') {
      for (const [,body] of d.input.matchAll(/^<memory who="(?:owner|sender)" type="preferences">\r?\n([\s\S]*?)<\/memory>/gm)) {
        if (/(?:不要|不得|不用|不以|禁止)[^。\n]{0,18}Markdown\s*表格/i.test(body)) m.noTable = a.id;
      }
    }
  }
}
