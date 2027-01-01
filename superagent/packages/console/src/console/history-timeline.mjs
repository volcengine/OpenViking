// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { ordered } from './history-text.mjs';

const misc = new Set(['input','tool','result','notice','work','workEnd','workerTool','workerResult','seen']);

export function evidenceIndex(plan) {
  const records = [...plan.messages,...plan.events].sort(ordered);
  const messages = new Map(plan.messages.map(m=>[m.seq,m]));
  const events = new Map(plan.events.map(e=>[e.id,e]));
  const actions = new Map();
  for (const e of plan.events) for (const s of e.seqs) {
    if (!actions.has(s)) actions.set(s,[]);
    actions.get(s).push(e);
  }
  // Local IDs are for joins and deep links. External IDs have meaning only
  // within this analysis.
  const refs = new Map(), local = new Map(), tasks = new Map();
  let count=0, op=0;
  for (const row of records) {
    const ref = row.type==='message' ? 'M'+(++count) : 'E'+(++op);
    refs.set(row.id,ref);
    local.set(ref,row.id);
    if (row.task && !tasks.has(row.task)) tasks.set(row.task,'W'+(tasks.size+1));
  }
  return {plan,messages,events,actions,records,refs,local,tasks};
}

export function relatedMessages(index,seqs) {
  const links=new Map();
  const include = (seq,reason) => {
    if (index.messages.has(seq) && !links.has(seq)) links.set(seq,reason);
  };
  for (const seq of seqs) include(seq,'seed');
  for (const seq of seqs) {
    const m=index.messages.get(seq);
    if (!m) continue;
    for (const s of m.peers) include(s,'worker');
    for (const s of m.refs) include(s,'quote');
    const reply=index.events.get(m.previous);
    if (reply?.card) include(reply.target,'reply');
    for (const event of index.actions.get(seq) ?? []) {
      if (event.type==='input') {
        for (const s of event.seqs) include(s,'batch');
        for (const c of event.excerpts) if (c.forSeq===seq) include(c.seq,'excerpt');
      }
      if (event.type==='decision' && event.covered) include(event.covered,'shared');
      if (event.inputs) for (const s of event.seqs) include(s,'shared');
    }
  }
  return links;
}

// A Worker report can be linked to several inputs. Only its actual reply
// target connects the spoken answer to a specific message in the dialogue.
export function dialogueReplies(index,message) {
  const sent=(index.actions.get(message.seq)??[]).filter(e=>e.type==='send' && e.state==='SENT' &&
    e.target===message.seq && e.at>=message.at);
  return sent.length<=2 ? sent : [sent[0],sent.at(-1)];
}

function actualChoices(index,m) {
  const records=(index.actions.get(m.seq) ?? []).filter(r=>!r.contextOnly && r.role!=='daemon' && r.at>=m.at);
  const choices=records.filter(e=>['assign','context','handback','blocked','send','reaction'].includes(e.type) ||
    (e.type==='result' || e.type==='tool') && e.state==='FAILED');
  if (!choices.length) return records.filter(r=>r.type==='decision');
  return choices;
}

// One timeline per goal. The same occurrence may help explain multiple
// goals, but equal-looking occurrences are never collapsed by text or time.
export function historyTimeline(index,steps,{draft=false}={}) {
  const {messages,events,plan}=index;
  const changes=new Map(steps.map(c=>[c.id,c]));
  const main = steps.filter(s=>s.kind!=='context').map(s=>Number(s.id.slice(1)));
  const linked=relatedMessages(index,main);
  const chosen = new Set(main);
  for (const s of steps) if (s.kind==='context') linked.set(Number(s.id.slice(1)),'parallel');
  const decisions=new Set(), visible=new Set(), background=new Set();
  const includeBackground = id=>{ if (id && !visible.has(id)) background.add(id); };
  const spans=new Map();
  for (const seq of main) {
    const m=messages.get(seq);
    const k=m.room+'/'+m.thread;
    const bounds=spans.get(k) ?? [m.at,m.at];
    bounds[0]=Math.min(bounds[0],m.at);
    bounds[1]=Math.max(bounds[1],m.at);
    for (const e of actualChoices(index,m)) {
      decisions.add(e.id);
      bounds[1]=Math.max(bounds[1],e.at);
    }
    spans.set(k,bounds);
    for (const id of [...m.quotes,m.previous]) includeBackground(id);
  }
  // Preview both sides of the exchange. A candidate's replies do not
  // count as delivery for the selected message or bring in other rounds.
  const contextReplies=new Set();
  if (draft) for (const seq of plan.context??[]) {
    const m=messages.get(seq);
    if (!linked.has(seq)) linked.set(seq,'related');
    for (const reply of dialogueReplies(index,m)) {
      includeBackground(reply.id);
      contextReplies.add(reply.id);
    }
    const span=spans.get(m.room+'/'+m.thread);
    if (!span) continue;
    span[0]=Math.min(span[0],m.at);
    span[1]=Math.max(span[1],m.at);
  }
  // An explicit reply may live in a different thread. Keep it available
  // for inspection without labelling it a requirement or a sentiment.
  const sent=draft && new Set([...decisions].filter(id=>{
    const event=events.get(id);
    return event?.type==='send' && event.state==='SENT';
  }));
  const offered=new Map();
  for (const m of plan.messages) {
    if (draft && !linked.has(m.seq) && m.quotes.some(id=>sent.has(id))) {
      linked.set(m.seq,'replyToSend');
      continue;
    }
    const k=m.room+'/'+m.thread;
    const span=spans.get(k);
    if (!span || m.at<span[0] || linked.has(m.seq)) continue;
    if (m.at<=span[1]) linked.set(m.seq,'parallel');
    else if (draft && (offered.get(k)??0)<2) {
      linked.set(m.seq,'later');
      offered.set(k,(offered.get(k)??0)+1);
    }
  }
  const rows = [];
  for (const [seq,why] of linked) {
    const m=messages.get(seq);
    const change=changes.get(m.id);
    const active=chosen.has(seq);
    rows.push({...m,association:active ? (draft?'seed':'goal') : why,change:change?.kind==='seed'?undefined:change,
      background:!active});
    if (why==='later' || why==='replyToSend') continue;
    for (const e of index.actions.get(seq) ?? []) {
      if (active && !e.contextOnly) visible.add(e.id);
      else {
        // A co-input is not permission to import its other Worker rounds.
        // The shared round is already reached from the selected message.
        // Keep interleaved replies in view and the timing of Router reads.
        const span=spans.get(m.room+'/'+m.thread);
        if (span && e.at>=span[0] && e.at<=span[1] && ['input','send','reaction'].includes(e.type)) {
          includeBackground(e.id);
        }
      }
    }
  }
  for (const id of new Set([...visible,...background])) {
    const e=events.get(id);
    if (!e) continue;
    const bg=!visible.has(id);
    const extra=(misc.has(e.type) && e.state!=='FAILED' && !(e.type==='work' && e.text)) ||
      (e.type==='decision' && !decisions.has(id)) ||
      (e.type==='finish' && ['done','handed_back'].includes(e.state));
    rows.push({...e,background:bg,details:extra,choice:decisions.has(id),
      ...(bg && contextReplies.has(id) && {association:'related'})});
  }
  rows.sort(ordered);
  const gaps = plan.missing.filter(r=>chosen.has(r.seq)).flatMap(r=>r.kinds.map(need=>({id:'M'+r.seq,need})));
  for (const s of main) {
    const m=messages.get(s);
    const actions=index.actions.get(s) ?? [];
    if (!actions.some(e=>e.type==='input' && e.retained.includes(s))) gaps.push({id:m.id,need:'input'});
    if (!actions.some(e=>!e.contextOnly && e.role!=='daemon' && ['assign','send','reaction'].includes(e.type))) gaps.push({id:m.id,need:'response'});
    if (m.missingQuote) gaps.push({id:m.id,need:'quote'});
    const reply=events.get(m.previous);
    if ([reply,...m.quotes.map(id=>events.get(id))].some(e=>e?.card && !e.body)) gaps.push({id:m.id,need:'card'});
  }
  return {rows,gaps,main};
}

export function localTimeline(plan) {
  return historyTimeline(evidenceIndex(plan),plan.seqs.map(seq=>({id:'M'+seq,kind:'seed'})),{draft:true});
}

// The review can check the archive's actual sends. For user messages, use
// only the retained header text or context excerpt when claiming a read.
// Never replace a short context line with the unabridged stored message.
export function decisionEvidence(rows,action) {
  const cutoff=action.decisionAt??action.at;
  const read=new Map();
  for (const row of rows) {
    if (row.type!=='input' || row.at>=cutoff || row.recorded>=cutoff ||
        action.decisionActivity && row.activity>=action.decisionActivity) continue;
    for (const m of row.excerpts) if (!read.has(m.seq)) read.set(m.seq,m);
    for (const m of row.direct) read.set(m.seq,m);
  }
  const records=[];
  for (const row of rows) {
    if (row.at>=cutoff || row.recorded>=cutoff || row.type==='input' ||
        action.decisionActivity && row.activity>=action.decisionActivity) continue;
    if (row.type!=='message') { records.push(row); continue; }
    const visible=read.get(row.seq);
    if (visible) records.push({...row,...(visible.memory && {memory:visible.memory}),text:visible.text,owner:visible.owner,address:visible.address});
    else if (action.seqs.includes(row.seq)) {
      records.push({...row,text:'[未保留当时的消息正文]',address:undefined,refs:[],quotes:[],previous:undefined});
    }
  }
  // Judge what was chosen. Keep the later receipt at its own timestamp
  // in the timeline and overall assessment, never as an earlier outcome.
  records.push(cutoff<action.at ? {...action,at:cutoff,state:undefined,title:undefined} : action);
  return {records,read,cutoff};
}

// Project references to packet IDs. Do not include raw prompt envelopes,
// tool arguments, rule flags or earlier model answers.
export function observation(index,row,base,allowed) {
  const {refs,tasks}=index;
  const ref = id => (!allowed || allowed.has(id)) ? refs.get(id) : undefined;
  const link = seq =>ref('M'+seq);
  const common={id:refs.get(row.id),seconds:Math.floor((row.at-base)/1000),type:row.type};
  if (row.type==='message') return {...common,actor:row.actor,sender:row.sender,group:row.room,topic:row.thread,address:row.address,owner:row.owner,
    text:row.text,...(row.memory && {memory:row.memory}),repliesTo:row.refs.map(link).filter(Boolean),quoted:row.quotes.map(ref).filter(Boolean),previous:ref(row.previous)};
  if (row.type==='input') return {...common,inputs:row.seqs.map(link).filter(Boolean),clipped:row.clipped,
    retained:row.retained.map(link).filter(Boolean),excerpts:row.excerpts.filter(m=>link(m.seq)).map(m=>({id:link(m.seq),text:m.text}))};
  return {...common,inputs:row.seqs.map(link).filter(Boolean),state:row.state,task:tasks.get(row.task),round:row.round,
    workingSinceSeconds:row.workingSince==null ? undefined : Math.floor((row.workingSince-base)/1000),
    via:row.via,query:row.type==='reportSeen' && row.call ? ref('A'+row.call) : undefined,
    queryStartedSeconds:row.queryAt==null ? undefined : Math.floor((row.queryAt-base)/1000),
    tool:row.tool,operation:row.operation,role:row.role,target:link(row.target),covered:link(row.covered),shared:row.shared,
    title:row.task ? row.title : undefined,clipped:row.clipped,
    report:row.report ? ref('R'+row.report) : undefined,card:row.card,body:row.card ? row.body : undefined,
    file:row.file,text:row.text};
}
