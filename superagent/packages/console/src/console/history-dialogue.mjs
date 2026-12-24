// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { ordered } from './history-text.mjs';

// Keep the same small set of original messages in each part of a long
// conversation. These are candidates, never additional review targets.
const contextLimit=8;
const lead=10, tail=14, relatedLimit=34;

// Some connectors repeat a topic opener as parent_id on every message.
// Once its replies outnumber the shared slots, keep the opener as text
// without using it to bring every sibling into the first model request.
function sharedRoots({bySeq,links}) {
  const counts=new Map();
  for (const m of bySeq.values()) {
    if (!m.root_id && !m.thread_root_id) continue;
    for (const seq of links.get(m.seq).refs) {
      const id=bySeq.get(seq).message_id;
      if (id && (id===m.root_id || id===m.thread_root_id)) counts.set(seq,(counts.get(seq)??0)+1);
    }
  }
  return new Set([...counts].filter(([,n])=>n>contextLimit).map(([seq])=>seq));
}

function directParent(source,m) {
  const parent=source.bySeq.get(source.links.get(m.seq).parent);
  if (parent && source.shared.has(parent.seq)) return;
  // A thread may point back to a generic message on the group timeline.
  // A root sent inside this very topic can itself be the original request.
  if (parent && m.thread_id && parent.scope!==m.scope &&
      (m.parent_id===m.root_id || m.parent_id===m.thread_root_id)) return;
  return parent;
}

function connectedMessages(source,seed) {
  const connected=new Set();
  const includeChain=m=>{
    while (m && !connected.has(m)) {
      connected.add(m);
      m=directParent(source,m);
    }
  };
  const topic=source.byScope.get(seed.scope);
  // In receive order, one pass also finds replies to replies. The original
  // may be unrouted, with a task created only on a quoted follow-up.
  const includeReplies=()=>{
    for (const m of topic) if (connected.has(directParent(source,m))) connected.add(m);
  };
  includeChain(seed);
  includeReplies();
  // Use at most one hop through a continuing task. Never follow a
  // handback, a context-only assignment, or an owner in another topic.
  const tasks=new Set([...connected].filter(m=>m.scope===seed.scope).flatMap(m=>source.ownerTasks(m.seq)));
  if (tasks.size) {
    for (const m of topic) {
      if (source.ownerTasks(m.seq).some(task=>tasks.has(task))) includeChain(m);
    }
    // An amendment can define acceptance even if it was never dispatched.
    includeReplies();
  }
  connected.delete(seed);
  return connected;
}

function dialogueContext(source,seqs) {
  const context=new Set();
  const meaningful=m=>m && !m.filter_reason && m.actor!=='bot' && m.text.replace(/@成员/g,'').trim();
  for (const seq of seqs) {
    const seed=source.bySeq.get(seq);
    const candidates=connectedMessages(source,seed);
    const edge=source.links.get(seq);
    if (![...candidates].some(meaningful)) {
      for (const id of [edge.previous?.target,edge.parent ?? edge.refs[0]]) {
        if (id && !source.shared.has(id)) candidates.add(source.bySeq.get(id));
      }
    }
    const rows=[...candidates].filter(meaningful).sort(ordered);
    if (!rows.length) continue;
    // Preserve the first request and the latest change even if there have
    // been many intervening rounds. Fill the rest near the selected message.
    const nearby=rows.slice(1,-1).sort((a,b)=>Math.abs(a.at-seed.at)-Math.abs(b.at-seed.at));
    for (const m of [rows[0],rows.at(-1),...nearby]) {
      if (!seqs.includes(m.seq) && context.size<contextLimit) context.add(m.seq);
    }
  }
  return [...context].sort((a,b)=>ordered(source.bySeq.get(a),source.bySeq.get(b)));
}

function terms(text) {
  const set = new Set();
  for (const [word] of text.toLowerCase().matchAll(/[a-z0-9_#.+-]{3,}|\p{Script=Han}{2,}/gu)) {
    if (/^[a-z0-9_#.+-]/.test(word)) set.add(word);
    else for (let i=1;i<word.length;i++) set.add(word.slice(i-1,i+1));
  }
  return set;
}

// Retrieve from the whole authorised period, both directions. Proximity is
// just one nomination channel. The model decides membership.
export function prepareDialogue(source,seqs) {
  const {bySeq,byScope,links} = source;
  const shared=sharedRoots(source);
  const context=dialogueContext({...source,shared},seqs);
  const scopes=new Map(seqs.map(seq=>[bySeq.get(seq).scope,[]]));
  const selected = new Set([...seqs,...context]);
  const wanted=new Set(), words=new Set();
  // The click determines the review question, not the centre of the
  // search. The same set of connected messages uses the same window.
  for (const m of [...selected].map(seq=>bySeq.get(seq)).sort(ordered)) {
    // A direct quote in another topic doesn't open its neighbourhood.
    if (!scopes.has(m.scope)) continue;
    scopes.get(m.scope).push(m);
    wanted.add(m.seq);
    for (const term of terms(m.text)) words.add(term);
  }
  const ranked = [], related = [];
  for (const batch of source.batches) {
    if (!batch.seqs.some(s=>wanted.has(s))) continue;
    for (const seq of batch.seqs) selected.add(seq);
    for (const {seq,forSeq} of batch.context) if (wanted.has(forSeq)) selected.add(seq);
  }
  for (const seq of wanted) {
    const edge = links.get(seq);
    for (const id of edge.refs) selected.add(id);
    if (edge.previous?.target) selected.add(edge.previous.target);
  }
  // Spend the existing nearby + ranked budget on continuity first. Short
  // exchanges keep every interleaved line. Across long gaps retain the
  // neighbourhood of each change, not a whole channel between two dates.
  let remaining=relatedLimit*seqs.length;
  for (const [scope,anchors] of scopes) {
    const rows=byScope.get(scope);
    const positions=anchors.map(m=>rows.indexOf(m));
    const first=positions[0], last=positions.at(-1);
    const nearby=new Set();
    const keep=(from,to)=>{
      for (const m of rows.slice(Math.max(0,from),to+1)) nearby.add(m.seq);
    };
    if (last-first<=relatedLimit) keep(first-lead,last+tail);
    else {
      keep(first-lead,first);
      keep(last,last+tail);
      for (const i of positions) keep(i-2,i+2);
    }
    for (const seq of nearby) selected.add(seq);
    remaining-=Math.max(0,nearby.size-(lead+1+tail));
  }
  const stop = /别找|算了|停[止下]|不(?:用|要|对|是)|搞错|改为|撤回|谢谢|收到|可以了|确认|重来|再试|刚才|不再|取消|stop|instead|wrong|cancel|thanks/i;
  for (const m of bySeq.values()) {
    if (selected.has(m.seq)) continue;
    const edge = links.get(m.seq);
    if (edge.refs.some(id=>wanted.has(id) && !shared.has(id))) { selected.add(m.seq); continue; }
    const match = scopes.get(m.scope);
    const overlap = [...terms(m.text)].reduce((score,word)=>score+(words.has(word) ? Math.min(6,word.length) : 0),0);
    if (match) {
      const nearest = Math.min(...match.map(s=>Math.abs(s.at-m.at)));
      related.push({seq:m.seq,score:overlap+(stop.test(m.text)?4:0)+1/(1+nearest/3600000)});
    } else if (overlap>=4) ranked.push({seq:m.seq,score:overlap});
  }
  for (const [list,capacity] of [[related,Math.max(0,remaining)],[ranked,12*seqs.length]]) {
    list.sort((a,b)=>b.score-a.score);
    for (const m of list.slice(0,capacity)) selected.add(m.seq);
  }
  const initial=new Set([...selected].sort((a,b)=>ordered(bySeq.get(a),bySeq.get(b))));
  return {initial,context};
}
