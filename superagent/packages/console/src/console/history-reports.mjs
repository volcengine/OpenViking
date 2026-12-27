// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { oneLine } from '../../../daemon/src/runtime-input.mjs';
import { omit } from './history-text.mjs';

// A task report is a system input with no message seq. New prompts carry
// its ledger ID. Older archives only have the daemon's two-line envelope.
// Do not search user text, quoted drafts or notices for task names.
export function reportInputs(detail) {
  if (Array.isArray(detail.taskReportIds)) {
    return detail.taskReportIds.filter(Number.isSafeInteger).map(id=>({id}));
  }
  const text=detail.input;
  if (typeof text!=='string' || !text.includes('[task report] task=')) return [];
  const refs=[];
  const header=/^\[task report\] task=(t\d+)(?: round=(\d+))? state=(\w+)[^\n]*\norigin: ([^\n]+)/gm;
  for (const [,task,round,state,origin] of text.matchAll(header)) {
    const event=/(?:^| )event=(\S+)/.exec(origin)?.[1];
    const message=/(?:^| )(?:msg|message_id)=(\S+)/.exec(origin)?.[1];
    if (event || message) refs.push({task,round:Number(round??1),state,event,message});
  }
  return refs;
}

// task_list with a task_id returns one detail card. A list of titles, an
// echoed argument, or the task's current database summary proves nothing.
// Only match an actual, unabridged summary in that card's own round.
function querySummary(output) {
  if (typeof output!=='string') return;
  const task=/^(t\d+) \[\w+\]/.exec(output)?.[1];
  if (!task) return;
  const summary=/^summary: (.+)$/m.exec(output)?.[1];
  if (!summary || summary.endsWith('…')) return;
  const round=Number(/" for .*? in (?:chat|source)=.*? \((\d+) rounds\)/.exec(output)?.[1]??1);
  const origin=output.split('\n').find(line=>line.startsWith(round===1?'origin: ':'round '+round+': '));
  const event=origin && / event=(\S+)/.exec(origin)?.[1];
  const message=origin && / (?:msg|message_id)=(\S+)/.exec(origin)?.[1];
  return {task,round,summary,event,message};
}

// Keep the raw join keys local. No prompt, card, task directory, draft or
// external identifier is copied into the timeline or the model packet.
export function reportReceipts(events,add) {
  const ids=new Map(), rounds=new Map();
  const key=r=>r.task+'/'+r.round;
  function track(id,origin,summary) {
    const row=events.get('R'+id);
    if (!row) return;
    ids.set(id,row);
    if (!rounds.has(key(row))) rounds.set(key(row),[]);
    rounds.get(key(row)).push({row,origin,summary});
  }
  function match(ref,at) {
    if (ref.id!=null) return ids.get(ref.id);
    const options=(rounds.get(key(ref))??[]).filter(({row,origin,summary})=>
      row.at<=at && (!ref.state || row.state===ref.state) &&
      (!ref.event || origin?.event_id===ref.event) && (!ref.message || origin?.message_id===ref.message) &&
      (!ref.summary || row.text && row.text!==omit && oneLine(summary)===ref.summary));
    return options.length===1 ? options[0].row : undefined;
  }
  function record(ref,base,via) {
    const report=match(ref,base.at);
    if (!report || report.at>base.at) return;
    const {task,round,seqs}=report;
    add({...base,id:base.id+'-'+report.report,type:'reportSeen',report:report.report,task,round,via},seqs);
  }
  function input(refs,base) {
    for (const ref of refs) record(ref,base,'input');
  }
  function query(output,base,call) {
    const ref=querySummary(output);
    if (!ref || call?.tool.task && call.tool.task!==ref.task) return;
    // An unrelated or seq-less query need not have its own row in this
    // goal. Attach its time only to the successful return, never earlier.
    record(ref,{...base,call:call?.call,queryAt:call?.at,tool:'task_list'},'task_list');
  }
  return {track,input,query};
}
