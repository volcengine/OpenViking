// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { parseJson } from './instance.mjs';
import { fields } from './quality-facts.mjs';
import { parseToolInput, toolName, toolOperation } from '../../console/tool-operation.js';
import { routerCalls } from './history-actions.mjs';
import { reportInputs, reportReceipts } from './history-reports.mjs';
import { maskText, retainedInput, visibleReply } from './history-text.mjs';

const label = v => typeof v==='string' && /^[\w.-]{1,72}$/.test(v) ? v : 'unknown';
const roundKey = (task,round) => task+'/'+round;
const unique = items => [...new Set(items)];

// Read batches once, before the Worker joins. A second contributor can be
// present in the Router input even if the Router never forwarded their message.
export function routerInputs(reader,source,{start,end,seqs:seeds}) {
  const cols=fields(reader,'activities');
  const batches=[];
  if (!['id','kind','inbound_seq','occurred_at_ms','detail_json'].every(c=>cols.has(c))) return batches;
  const recorded=cols.has('recorded_at_ms')?'recorded_at_ms':'occurred_at_ms';
  const sql='SELECT id, inbound_seq AS seq, occurred_at_ms AS at, '+recorded+' AS recorded, detail_json FROM activities '+
    "WHERE occurred_at_ms>=? AND occurred_at_ms<? AND +kind IN ('agent.turn_started','agent.steered') ORDER BY occurred_at_ms,id";
  for (const a of reader.statement(sql).iterate(start,end)) {
    const d=parseJson(a.detail_json)??{};
    const ids=Array.isArray(d.inboundSeqs)?d.inboundSeqs:[a.seq];
    const seqs=ids.filter(s=>source.bySeq.get(s)?.at<=a.at);
    const reports=reportInputs(d);
    if (!seqs.length && !reports.length && !d.input?.startsWith?.('[task handback]')) continue;
    const returned=(task,seq)=>source.inputs.get(seq)?.some(i=>i.task===task && i.handed_back_at_ms && i.handed_back_at_ms<=a.at);
    const batch=retainedInput(d.input,seqs,source,a.at,{returned,seeds});
    const messages=batch?.messages??[];
    for (const m of messages) {
      if (!seqs.includes(m.seq)) seqs.push(m.seq);
      source.bySeq.get(m.seq).address??=m.address;
    }
    if (!seqs.length && !reports.length) continue;
    const context=(batch?.context??[]).filter(m=>m.seq);
    const clipped=typeof d.input==='string' && d.input.endsWith('…');
    batches.push({id:'A'+a.id,activity:a.id,traceInput:a.id,at:a.at,recorded:a.recorded,type:'input',seqs,messages,context,clipped,reports});
  }
  return batches;
}

export function executionFacts(reader,source,selected,{start,end}) {
  const {bySeq,links,replies,capabilities,inputs,round} = source;
  const events = new Map(), sends = new Set(), rounds = new Map(), missing = new Map();
  const has = (table,...cols) => cols.every(c=>fields(reader,table).has(c));
  function add(e,seqs) {
    const owners = seqs.filter(s=>selected.has(s));
    if (!owners.length || !(e.at>=start && e.at<end) || e.recorded>=end) return;
    const previous = events.get(e.id);
    if (previous) previous.seqs = unique([...previous.seqs,...owners]);
    else events.set(e.id,{...e,seqs:unique(owners)});
  }
  function lack(seq,what) {
    if (!missing.has(seq)) missing.set(seq,new Set());
    missing.get(seq).add(what);
  }
  function delivery(o,seqs,task,contextOnly=false) {
    if (!o) return;
    const msg = o.target && bySeq.get(o.target);
    const allowed = msg || seqs.some(s=>bySeq.get(s)?.room===o.room && o.conv && bySeq.get(s).conv_key===o.conv);
    if (!allowed) return;
    const {text,card,body,file,title} = visibleReply(o.payload);
    const content = o.type==='send' && o.state==='SENT' ?
      {text:maskText(text,Infinity),card,body,file,title:title && maskText(title,100)} : {};
    const event={id:o.id,type:o.type,outbox:o.outbox,at:o.at,state:label(o.state),target:o.target,
      ...(o.system && {role:'daemon'}),...task,...content};
    // A quoted reply may supply context for several later messages. Do not
    // turn those references into extra recipients when merging the event.
    if (contextOnly) {
      if (!events.has(o.id)) events.set(o.id,{...event,seqs:[],contextOnly:true});
      sends.add(o.id);
      return;
    }
    add(event,seqs);
    const saved = events.get(o.id);
    if (!saved) return;
    delete saved.contextOnly;
    if (task) {
      // A direct reply may have been indexed before its report join.
      if (!saved.report) Object.assign(saved,task);
      saved.reports ??= [];
      if (!saved.reports.some(r=>r.report===task.report)) saved.reports.push(task);
    }
    sends.add(o.id);
  }
  const decisions = has('decisions','seq','connector_instance','event_id','outcome','decided_at_ms');
  const hasCovered = has('decisions','covered_by');
  for (const seq of selected) {
    const m = bySeq.get(seq);
    const row = decisions && reader.get('SELECT outcome,decided_at_ms AS at'+(hasCovered?',covered_by':'')+
      ' FROM decisions WHERE seq=? AND connector_instance=? AND event_id=? AND decided_at_ms>=? AND decided_at_ms<?',
      seq,m.connector_instance,m.event_id,m.at,end);
    if (row) {
      const other = source.byEvent.get(row.covered_by);
      add({id:'D'+seq,type:'decision',at:row.at,state:label(row.outcome),shared:Boolean(row.covered_by),
        covered:other && other.scope===m.scope && other.at<=row.at ? other.seq : undefined},[seq]);
    } else lack(seq,'decision');
    for (const o of replies.get(seq) ?? []) delivery(o,[seq]);
    const edge = links.get(seq);
    for (const o of [...edge.quotes,edge.previous].filter(Boolean)) {
      if (o.target && selected.has(o.target)) delivery(o,[o.target]);
      else if (o.target || o.conv && o.conv===m.conv_key) {
        // A quoted or preceding answer is context. Never present it as a
        // response to the later request, even when the target was not retained.
        delivery(o,[seq],null,true);
      }
    }
    if (!capabilities.rounds) lack(seq,'tasks');
    if (source.ambiguous.has(m.room)) lack(seq,'delivery');
    for (const i of inputs.get(seq) ?? []) {
      const sourceId = 'I'+i.id;
      const meta = {task:i.task,round:i.round,input:i.id};
      add({...meta,id:sourceId,type:i.role==='owner'?'assign':'context',at:i.at},[seq]);
      if (i.role!=='owner') continue;
      const id = roundKey(i.task,i.round);
      if (!rounds.has(id)) rounds.set(id,{task:i.task,round:i.round,owners:[],turns:[]});
      rounds.get(id).owners.push(seq);
      if (i.seen_at_ms>=i.at) add({...meta,id:'V'+i.id,type:'seen',at:i.seen_at_ms},[seq]);
      if (i.handed_back_at_ms>=i.at) add({...meta,id:'H'+i.id,type:'handback',at:i.handed_back_at_ms},[seq]);
    }
  }

  const byTask = new Map();
  const receipts=reportReceipts(events,add);
  const column = c => has('task_rounds',c) ? c : 'NULL AS '+c;
  // Actions outside this input's ownership interval belong to its peers.
  // Keep the closing handback report, never a later unrelated success.
  function activeOwners(info,at,closing=false) {
    return info.entries.filter(i=>i.role==='owner' && info.owners.includes(i.seq) && i.at<=at &&
      (!i.handed_back_at_ms || at<=i.handed_back_at_ms || closing && info.returned)).map(i=>i.seq);
  }
  for (const info of rounds.values()) {
    const {task,round:number,owners} = info;
    const r = reader.get('SELECT '+['opened_at_ms','ended_at_ms','outcome','origin_seq'].map(column).join(',')+
      ' FROM task_rounds WHERE task_id=? AND round=?',task,number);
    if (!r) { for (const s of owners) lack(s,'round'); continue; }
    const entries = round(task,number);
    const scoped = entries.every(i=>bySeq.has(i.seq)) && (!r.origin_seq || bySeq.has(r.origin_seq));
    const meta = {task,round:number};
    Object.assign(info,{scoped,entries,returned:r.outcome==='handed_back',open:r.opened_at_ms || Math.min(...entries.map(i=>i.at)),end:r.ended_at_ms});
    if (!byTask.has(task)) byTask.set(task,[]);
    byTask.get(task).push(info);
    // Facts from an explicitly selected round are kept even when its origin
    // is out of scope. Free-form text is withheld in that case.
    if (!scoped) for (const s of owners) lack(s,'scope');
    if (r.ended_at_ms) add({id:'F'+task+'-'+number,type:'finish',at:r.ended_at_ms,state:label(r.outcome),...meta},activeOwners(info,r.ended_at_ms,true));
    if (!capabilities.reports) { for (const s of owners) lack(s,'report'); continue; }
    const reports = reader.all('SELECT p.id,p.state,p.created_at_ms AS at,d.outbox_id AS outbox,'+
      (capabilities.reportText?'p.summary':'NULL AS summary')+' FROM task_reports p '+
      'LEFT JOIN task_report_deliveries d ON p.id=d.report_id WHERE p.task_id=? AND p.round=? '+
      'AND p.created_at_ms>=? AND p.created_at_ms<? ORDER BY p.created_at_ms,p.id',task,number,info.open,end);
    for (const p of reports) {
      const affected = activeOwners(info,p.at,p.state==='dropped');
      if (!affected.length) continue;
      const text = scoped && p.summary && !/<memory\b|\[daemon |\[chat=|-----BEGIN/i.test(p.summary) ?
        maskText(p.summary,Infinity) : undefined;
      const o = source.sends.get(p.outbox);
      if (o && o.at>=p.at && (o.target && scoped || affected.some(s=>bySeq.get(s).room===o.room))) {
        delivery(o,affected,{...meta,report:p.id});
      }
      const verified = o && events.get(o.id)?.reports?.some(x=>x.report===p.id);
      add({id:'R'+p.id,type:'report',report:p.id,at:p.at,state:label(p.state),text,
        outbox:verified ? o.outbox : undefined,...meta},affected);
      if (scoped) receipts.track(p.id,bySeq.get(r.origin_seq),p.summary);
      if (!verified && p.state==='done') for (const s of affected) lack(s,'delivery');
    }
  }

  for (const batch of source.batches) {
    const {messages,context,seqs,reports,...base}=batch;
    if (reports.length) receipts.input(reports,base);
    const direct=messages.filter(m=>selected.has(m.seq));
    const excerpts=context.filter(m=>selected.has(m.forSeq) && selected.has(m.seq));
    add({...base,retained:direct.map(m=>m.seq),direct,excerpts},seqs);
  }

  const calls=routerCalls(source,selected,add,receipts.query);
  if (has('activities','id','kind','inbound_seq','occurred_at_ms','detail_json')) {
    const opt = c=>has('activities',c) ? c : 'NULL AS '+c;
    const sql = 'SELECT id,kind,inbound_seq AS seq,occurred_at_ms AS at,'+opt('recorded_at_ms')+','+
      "CASE WHEN kind NOT IN ('agent.turn_started','agent.turn_completed') THEN detail_json END AS detail_json,"+opt('status')+','+opt('summary')+','+opt('turn_id')+
      " FROM activities WHERE occurred_at_ms>=? AND occurred_at_ms<? AND +kind IN ('agent.turn_started','agent.turn_completed',"+
      "'agent.tool_called','agent.tool_completed','agent.tool','delivery.blocked','agent.decision_missing','task.handed_back',"+
      "'task.turn_started','task.turn_completed','task.tool_called','task.tool_completed','task.runtime_switched','task.asked_refused') ORDER BY occurred_at_ms,id";
    const workerCalls = new Map();
    let turn;
    for (const a of reader.statement(sql).iterate(start,end)) {
      if (a.kind==='agent.turn_completed') { turn=undefined; continue; }
      if (a.kind==='agent.turn_started') { turn=a.id; continue; }
      const d = parseJson(a.detail_json) ?? {};
      const base = {id:'A'+a.id,activity:a.id,at:a.at};
      // The later action may occur while handling a Worker report, long
      // after the original message's turn has closed.
      if (!a.kind.startsWith('task.')) base.traceInput=turn;
      if (a.kind.startsWith('task.')) {
        const candidates = byTask.get(d.task)?.filter(r=>(!d.round || d.round===r.round) && r.open<=a.at &&
          (!r.end || a.at<=r.end+1000));
        if (candidates?.length!==1) continue;
        const r = candidates[0];
        if (a.kind==='task.handed_back') {
          for (const s of r.owners) for (const i of inputs.get(s) ?? []) {
            if (i.task!==r.task || i.round!==r.round || !(Math.abs(a.at-i.handed_back_at_ms)<=1000)) continue;
            const returned = events.get('H'+i.id);
            if (returned) Object.assign(returned,{activity:a.id,
              text:r.scoped ? maskText(a.summary?.replace(/^t\d+ handed back \d+:\s*/,''),Infinity) : undefined});
          }
        } else {
          const type = {'task.turn_started':'work','task.turn_completed':'workEnd','task.runtime_switched':'runtime',
            'task.asked_refused':'refused','task.tool_called':'workerTool','task.tool_completed':'workerResult'}[a.kind];
          if (type==='work' || type==='workEnd') r.turns.push({type,at:a.at});
          // Use the title actually recorded for this turn, never the task's
          // current title. A running Worker may predate the new input.
          const title=type==='work' && r.scoped && a.summary?.startsWith(r.task+' ') ?
            maskText(a.summary.slice(r.task.length+1),160) : undefined;
          const owners=activeOwners(r,a.at,type==='workEnd');
          if (title) for (const i of r.entries) {
            const input=events.get('I'+i.id);
            if (input && a.at<=i.at) input.title=title;
          }
          const tool = d.toolName && label(toolName(d.toolName));
          if (tool && (type==='workerTool' || type==='workerResult')) {
            const key = d.toolId && JSON.stringify([r.task,r.round,a.turn_id,tool,d.toolId]);
            const prior = type==='workerResult' ? workerCalls.get(key) : undefined;
            const operation = prior ?? toolOperation(tool, parseToolInput(d.input)?.action);
            if (key) workerCalls.delete(key);
            if (operation!==tool) {
              base.operation=operation;
              if (key && type==='workerTool') workerCalls.set(key,operation);
            }
          }
          add({...base,type,task:r.task,round:r.round,state:a.status ? label(a.status) : undefined,
            tool,text:title},owners);
        }
        continue;
      }
      if (a.kind.startsWith('agent.tool')) {
        calls.observe(a,d,base);
      } else if (selected.has(a.seq) && a.at>=bySeq.get(a.seq).at) {
        add({...base,type:a.kind==='delivery.blocked'?'blocked':'notice',state:label(d.code || a.status)},[a.seq]);
      }
    }
  }
  // task_check can pick up a new owner input mid-turn. Keep the read at
  // its own time, without backdating the input to the original start or
  // exposing the original request when only the amendment is in scope.
  for (const r of rounds.values()) {
    for (const i of r.entries ?? []) {
      const seen=events.get('V'+i.id);
      if (!seen || r.end && r.end<=seen.at) continue;
      const turn=r.turns.findLast(t=>t.at<=seen.at);
      if (turn?.type==='work' && turn.at<i.at) seen.workingSince=turn.at;
    }
  }
  calls.link(events);
  return {events,sends,missing:[...missing].map(([seq,kinds])=>({seq,kinds:[...kinds]}))};
}
