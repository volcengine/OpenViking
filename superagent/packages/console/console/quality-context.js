// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { t } from './i18n.js';
import { drawTimeline, messageHref } from './quality-history-timeline.js';
import { withTask } from './quality-range.js';
import { formSelect } from './select.js';

// Candidates describe what can be read. Only the reviewed goal's main
// messages describe what was actually attributed to that goal.
export function contextSource(message) {
  if (message.seed) return 'seed';
  if (message.via === 'related') return 'related';
  if (message.via === 'origin') return 'origin';
  if (message.via === 'worker') return 'worker';
  if (message.via === 'quote' || message.via === 'reply') return 'reference';
  return 'dialogue';
}

export function contextGroups(messages) {
  const counts = {seed:0, related:0, dialogue:0, worker:0, reference:0, origin:0};
  for (const message of messages) counts[contextSource(message)]++;
  const labels = {seed:t("当前消息"), related:t("可能相关的原话"), dialogue:t("周边对话"), worker:t("Worker 同轮消息"),
    reference:t("引用与回复"), origin:t("Worker 首轮原话（按需补查）")};
  return Object.entries(counts).filter(([,count]) => count).map(([key,count]) => ({key,count,label:labels[key]}));
}

// Retain the reader, filters and the selected event when stepping into
// the raw Router evidence. The reader never receives the model's findings.
export function journeyTrack({h, goal, draft, query, restore, renderEvidence, reviewSelectionHref, agentName,
  href, onPosition, messageLink, messageSeq}) {
  const messages = goal.rows.filter(e => e.type === 'message');
  const bySeq = new Map(messages.map(m => [m.seq,m]));
  const initial = (restore && bySeq.get(Number(query.get('origin'))) || bySeq.get(messageSeq)) ?? bySeq.get(goal.main[0]) ?? messages[0];
  let selected = initial;
  let eventId, inspected, returnTo;
  const panel = h('section', {class:'th-evidence',hidden:true});
  const reader = h('div', {class:'th-reader'});
  const switcher = formSelect({label:t("查看哪条消息的依据"),className:'select-sm',onchange:() => {
    const message = bySeq.get(switcher.value);
    if (message) showEvidence(message, message.id);
  },options:messages.map(m => [m.seq,
    '#'+m.seq+' · '+(m.text || '').slice(0,48)+(m.text?.length>48?'…':'')])});
  const tab = (label, handler) => h('button',{type:'button',onclick:handler},label);
  const process = tab(t("处理过程"), () => showProcess(true));
  const evidence = tab(t("决策依据"), () => showEvidence(selected, eventId));
  const nav = h('div', {class:'seg-pill th-panes',role:'group','aria-label':t("任务历程")},process,evidence);
  const actions = h('div',{class:'th-tools'},nav);
  const track = h('div', {class:'th-process'});
  const position = (focus, message, inspect=false) => ({
    focus, origin:focus && message ? message.seq : undefined,
    evidence:inspect ? message.seq : undefined,
  });
  const sourceHref = (message, focus) => withTask(messageHref(reviewSelectionHref,message),href(position(focus,message)));
  const sync = () => {
    for (const btn of [process,evidence]) {
      const active = btn === (panel.hidden ? process : evidence);
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-pressed',String(active));
    }
    actions.querySelector('.th-options')?.toggleAttribute('hidden',!panel.hidden);
    onPosition(position(eventId,selected,!panel.hidden),selected ? sourceHref(selected,eventId) : '#/router-review');
  };
  const timeline = drawTimeline({
    h, goal, draft, messageSeq, messageLink, sourceHref, agentName, reveal:() => showProcess(false),
    evidenceHref:(message,focus) => href(position(focus,message,true)),
    inspectDecision:(seq,trigger) => showEvidence(bySeq.get(seq),eventId,trigger),
    focusId:restore && !query.has('evidence') && query.get('focus'), originSeq:Number(query.get('origin')),
    onPosition:(id,message) => {
      eventId=id;
      selected=message ?? initial;
      sync();
    },
  });
  actions.append(timeline.controls);
  track.append(timeline.element);
  panel.append(h('div',{class:'th-evidence-head'},switcher,
    h('button',{type:'button',class:'qa-reset',onclick:()=>showProcess(true)},t("返回处理过程"))),reader);
  const work = h('div',{class:'th-work'},actions,track,panel);
  const element = h('div',{class:'th-review'},timeline.findings,work);
  function showEvidence(message, focus, trigger) {
    if (!message) return;
    returnTo=trigger;
    selected=message;
    eventId=focus;
    switcher.value=message.seq;
    track.hidden=true;
    panel.hidden=false;
    if (inspected!==message.seq) {
      inspected=message.seq;
      const mount=h('div',{class:'th-decision'});
      reader.replaceChildren(mount);
      mount.append(renderEvidence(message.seq,{inline:true,alive:()=>mount.isConnected}));
    }
    sync();
    if (trigger) {
      actions.scrollIntoView({block:'start'});
      evidence.focus({preventScroll:true});
    }
  }
  function showProcess(restorePosition) {
    if (panel.hidden) return;
    panel.hidden=true;
    track.hidden=false;
    sync();
    if (restorePosition && eventId) {
      timeline.jump(eventId,selected?.seq);
      if (returnTo?.isConnected) returnTo.focus({preventScroll:true});
    }
    returnTo=null;
  }
  if (restore && bySeq.has(Number(query.get('evidence')))) {
    const focus = query.get('focus');
    showEvidence(bySeq.get(Number(query.get('evidence'))),goal.rows.some(e => e.id===focus) ? focus : undefined);
  }
  return {
    element,
    jump(...args) { showProcess(false); timeline.jump(...args); },
  };
}
