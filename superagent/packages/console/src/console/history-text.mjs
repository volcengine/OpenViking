// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import { redactSensitive } from '../../../daemon/src/logger.mjs';
import { clip } from './instance.mjs';
import { addressedTo } from './quality-facts.mjs';
import { outboxText } from './text.mjs';

export const digest = (data) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export const ordered = (a,b) => a.at-b.at || (a.activity ?? 0)-(b.activity ?? 0) || a.id.localeCompare(b.id,'en',{numeric:true});
export const omit = '[敏感片段已省略]';

export function maskText(value, limit = 300) {
  const s = String(value ?? '');
  if (/-----BEGIN [\w ]*PRIVATE KEY|(?:\b(?:AKLT|AKIA|ASIA)[A-Z0-9]{12,})|(?:密钥|口令|密码|令牌|secret|token|password|api[_ -]?key|access[_ -]?key)\s*[:=：]\s*["']?[^\s]{5,}/i.test(s)) return omit;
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

export function cleanText(value, names, max = 700) {
  let text = maskText(value,max);
  for (const name of names) {
    if (!text.includes(name)) continue;
    // A short Latin alias (for example "Su") must not damage technical
    // words such as "SuperAgent". Chinese names need no space delimiters.
    const token=/^[a-z0-9_]+$/i.test(name) ? new RegExp('\\b'+name+'\\b','g') : name;
    text=text.replaceAll(token,'[成员]');
  }
  return text;
}

// Only visible text, never card URLs, hidden action values, file paths, drafts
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
export function retainedInput(text,ids,source,at,{returned}={}) {
  const messages = [], context = [];
  const names = [...source.names];
  let current = null, inContext = false;
  if (typeof text!=='string') return null;
  // Only the quoted text the Router actually received. Looking up the card's
  // current body or a later edited message here would change the question.
  for (const match of text.matchAll(/(?:^\[chat=[^\n]*?|^- \d{4}-[^\n]*? )from=([^\]\n: ]+)/gm)) {
    if (match[1]!=='me' && match[1].length>=2) names.push(match[1]);
  }
  const safe = s=>cleanText(s,names,1100);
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
      messages.push({seq:m.seq,actor:m.actor,address:addressedTo(line,m.event_id),owner:data.owner==='1' || undefined,quote,text:value});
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
