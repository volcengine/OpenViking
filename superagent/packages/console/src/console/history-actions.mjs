// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { parseJson } from './instance.mjs';
import { toolName, toolOperation } from '../../console/tool-operation.js';
import { decisionTime, routingReceipt, toolSucceeded } from './decision-time.mjs';

const argumentsOf = d => (typeof d.input==='string' ? parseJson(d.input) : d.input) ?? {};
const label = v => typeof v==='string' && /^[\w.-]{1,72}$/.test(v) ? v : 'unknown';

// A tool invocation may be reported against the last message of a batch,
// another task report or no inbound at all. Explicit targets take precedence.
export function toolTargets(source,activity,d) {
  const args = argumentsOf(d);
  const ids = [...(Array.isArray(args.trigger_ids) ? args.trigger_ids : []),
    ...(Array.isArray(args.covers) ? args.covers : [])];
  const event = id => source.byEvent.get(id);
  const target = args.message_id ?? args.response_to;
  const ref = source.bySeq.get(activity.seq);
  let message;
  if (target) {
    const known = args.chat_id ? source.groups.filter(r=>r.chat===args.chat_id) : source.groups;
    const matches = known.map(r=>source.findMessage(r.room,target)).filter(Boolean);
    if (matches.length===1) message = matches[0];
    else if (ref && matches.includes(ref)) message = ref;
  }
  const rows = ids.length || target ? [message,...ids.map(event)] :
    args.decision_id ? [event(args.decision_id)] : [ref];
  const tool = label(toolName(d.toolName));
  const operation = toolOperation(tool,args.action);
  return {seqs:[...new Set(rows.filter(m=>m && m.at<=activity.at).map(m=>m.seq))],
    tool,...(operation !== tool && {operation}),role:['owner','context'].includes(args.role) ? args.role : undefined,
    task:/^t\d{1,10}$/.test(args.task_id) ? args.task_id : undefined};
}

// A call and its return bracket the actual change. Only use stable target
// identifiers and successful returns. Never persist raw tool arguments.
export function routerCalls(source,selected,add,reportQuery) {
  const pending=new Map(), success=new Map();
  function observe(a,d,base) {
    const id=d.toolId && JSON.stringify([a.turn_id,d.toolId]);
    if (a.kind!=='agent.tool_completed') {
      const {seqs,...tool}=toolTargets(source,a,d);
      if (id) pending.delete(id);
      // A task query may run on a report-only turn with no message. The
      // returned summary, not the turn's last inbound, identifies its report.
      if (tool.tool!=='task_list' && !seqs.some(s=>selected.has(s))) return;
      if (id && a.kind==='agent.tool_called') {
        const args=argumentsOf(d);
        const targets=Array.isArray(args.trigger_ids)?args.trigger_ids.map(key=>source.byEvent.get(key)?.seq):[];
        const explicit=Boolean(args.message_id || args.response_to || args.decision_id);
        pending.set(id,{seqs,tool,targets,explicit,call:a.id,at:a.at});
      }
      add({...base,...tool,type:'tool',state:a.kind==='agent.tool'?label(a.status):undefined},seqs);
      return;
    }
    const call=id && pending.get(id);
    if (call) pending.delete(id);
    if (call && d.toolName && toolName(d.toolName)!==call.tool.tool) return;
    if ((call?.tool.tool ?? toolName(d.toolName))==='task_list' && toolSucceeded(a.status)) {
      reportQuery(d.output,{...base,recorded:a.recorded_at_ms??a.at},call);
    }
    if (!call) {
      // A snapshot can start after the matching invocation.
      if (!d.input) return;
      const {seqs,...tool}=toolTargets(source,{at:a.at},d);
      add({...base,...tool,type:'result',state:label(a.status)},seqs);
      return;
    }
    add({...base,...call.tool,call:call.call,decisionAt:call.at,decisionActivity:call.call,
      type:'result',state:label(a.status)},call.seqs);
    if (!toolSucceeded(a.status)) return;
    const receipt=routingReceipt(call.tool.operation ?? call.tool.tool,call.tool.task,d.output);
    const completed={...call,receipt,end:a.at};
    for (const seq of call.seqs) {
      if (!success.has(seq)) success.set(seq,[]);
      success.get(seq).push(completed);
    }
  }

  function link(events) {
    const batches=new Map();
    for (const row of events.values()) {
      const assignment=row.type==='assign' || row.type==='context';
      const delivery=row.outbox && source.sends.get(row.outbox);
      if (!assignment && row.type!=='send' && row.type!=='reaction' && row.type!=='decision') continue;
      const seq=delivery?.target??row.seqs[0];
      const at=delivery?.created??row.at;
      const matches=(success.get(seq)??[]).filter(call=>{
        if (call.at>at || call.end<at) return false;
        const {receipt,tool}=call;
        if (assignment) return call.targets.includes(seq) && receipt?.id===row.task &&
          (!receipt.round || receipt.round===row.round) && (tool.role==='context')===(row.type==='context');
        if (!call.explicit) return false;
        if (row.type==='decision') return row.state==='silent' && tool.tool==='stay_silent';
        if (row.type==='reaction') return tool.tool==='react_to_message';
        return tool.tool==='reply_message' || tool.tool==='send_message';
      });
      const timing=decisionTime(matches,at);
      row.decisionAt=timing.cutoff;
      if (matches.length>1) row.ambiguousTime=true;
      if (!timing.useToolTime) continue;
      row.decisionActivity=timing.action.call;
      if (!assignment) continue;
      const key=[row.decisionActivity,row.task,row.round,row.type].join('/');
      if (!batches.has(key)) batches.set(key,[]);
      batches.get(key).push(row);
    }
    // Multiple task_inputs are separate receipts of one decision only when
    // the same call explicitly targeted all of them. Preserve every row ID.
    for (const batch of batches.values()) {
      if (batch.length<2) continue;
      batch.sort((a,b)=>a.at-b.at || a.input-b.input);
      const [head,...rest]=batch;
      head.inputs=batch.map(r=>({id:r.input,seq:r.seqs[0],at:r.at}));
      head.seqs=[...new Set(head.inputs.map(r=>r.seq))];
      for (const r of rest) events.delete(r.id);
    }
  }
  return {observe,link};
}
