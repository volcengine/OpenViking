// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import { redactPasswordsAndApiKeys } from '../../../daemon/src/logger.mjs';
import { clip } from './instance.mjs';
import { addressedTo } from './quality-facts.mjs';
import { messageMemoryExcerpts } from '../../console/router-input-sections.js';
import { outboxText } from './text.mjs';

export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const ordered = (a,b) => a.at-b.at || (a.activity ?? 0)-(b.activity ?? 0) || a.id.localeCompare(b.id,'en',{numeric:true});
// Recognize placeholders in historical reports.
export const omit = '[敏感片段已省略]';

export function maskText(value, limit = 300) {
  const s = String(value ?? '');
  return clip(redactPasswordsAndApiKeys(s).trim(),limit);
}

// Only visible text, never hidden card action values, drafts
// or arbitrary JSON.
export function visibleReply(payload) {
  const c = payload?.content;
  if (c?.type !== 'card') return {text:outboxText(payload),file:c?.type === 'file'};
  const lines = [];
  function visit(node,depth=0) {
    if (!node || depth > 12 || lines.length > 90) return;
    if (Array.isArray(node)) { for (const child of node) visit(child,depth+1); return; }
    if (typeof node !== 'object') return;
    for (const [k,v] of Object.entries(node)) {
      if (['content','text'].includes(k) && typeof v === 'string') lines.push(v);
      if (['elements','columns','fields','text','title','header','body','div'].includes(k)) visit(v,depth+1);
    }
  }
  visit(c.card?.body ?? c.card?.elements ?? c.elements);
  const title = outboxText(payload);
  return {text:[title,...lines].join(' '),card:true,body:lines.length>0,title};
}

// An input list can survive even when the archived text was clipped before
// the requested message. Bind each visible line to its recorded message.
function inputLine(line,source,at) {
  const header=/^\[(chat=[^\]\n]+)\]\s*(.*)/.exec(line);
  if (!header) return null;
  const data=Object.fromEntries([...header[1].matchAll(/(?:^| )([\w_]+)=(\S+)/g)].map(([,k,v])=>[k,v]));
  const m=source.byEvent.get(data.event);
  if (!m || m.at>at || m.chat_id!==data.chat || data.chat_type && data.chat_type!==m.chat_type ||
      data.instance && m.connector_instance!==data.instance || (data.thread || null)!==(m.thread_id || null) ||
      (data.message_id ?? data.msg ?? m.message_id)!==m.message_id || !header[2].trim()) return null;
  return {m,data,text:header[2]};
}

// Read only excerpts actually present in the prompt. A reference identifies
// a message, but does not mean its entire contents were visible.
export function retainedInput(text,ids,source,at,{returned, seeds=[]}={}) {
  const messages = [], context = [];
  let current = null, inContext = false;
  if (typeof text!=='string') return null;
  const safe = s=>maskText(s,Infinity);
  const handback = /^\[task handback\] task=(t\d+) .*? reason="(.+)"(?:\n|$)/.exec(text);
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('[chat=')) {
      current=null;
      inContext=false;
      const entry=inputLine(line,source,at);
      if (!entry) continue;
      const {m,data}=entry;
      const back=handback && returned?.(handback[1],m.seq);
      if (!ids.includes(m.seq) && !back) continue;
      const value=safe(entry.text);
      if (!value || value===omit) continue;
      current=m;
      const quote=data.reply_to && data.quote ? safe(data.quote.replaceAll('_',' ')) : undefined;
      // Only the selected message, never the other participants in a shared turn.
      const memory = seeds.includes(m.seq) ? messageMemoryExcerpts(text,{
        messageId:m.message_id, eventId:m.event_id,
      }).map(({kind,who,text,clipped})=>({
        kind,who,text:maskText(text,Infinity),clipped,
      })) : [];
      messages.push({...(memory.length && {memory}),seq:m.seq,actor:m.actor,address:addressedTo(line,m.event_id),owner:data.owner==='1' || undefined,quote,text:value});
      continue;
    }
    if (!current) continue;
    if (line.startsWith('[daemon tasks]')) {
      inContext=false;
      continue;
    }
    const contextHeader=/^\[daemon context (?:message_id|msg|event)=(\S+?):/.exec(line);
    if (contextHeader) {
      inContext=[current.message_id,current.event_id].includes(contextHeader[1]);
      continue;
    }
    if (!inContext) continue;
    const past=/^- \d{4}-\d\d-\d\dT[^ ]+ from=(.+?)(?: (?:message_id|msg)=(\S+?))?: (.*)$/.exec(line);
    if (!past) { inContext=false; continue; }
    const peer=past[2] && source.findMessage(current.room,past[2]);
    if (past[2] && (!peer || peer.at>=at ||
        peer.scope!==current.scope && current.thread_root_id!==peer.message_id)) continue;
    const content=safe(past[3]);
    if (content && content!==omit) context.push({seq:peer?.seq,forSeq:current.seq,actor:past[1]==='me'?'assistant':peer?.actor??'member',text:content});
  }
  if (!messages.length) return null;
  return {messages,context};
}
