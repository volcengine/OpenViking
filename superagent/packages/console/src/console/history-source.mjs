// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Start in the selected conversation. A shared Worker round can identify
// individual inputs in another group; it never opens the group's full history.
import { parseJson, InstanceUnavailable } from './instance.mjs';
import { fields, taskFacts } from './quality-facts.mjs';
import { messageText } from './text.mjs';
import { ordered, cleanText, omit } from './history-text.mjs';
import { executionFacts, routerInputs } from './history-execution.mjs';
import { prepareDialogue } from './history-dialogue.mjs';
import { BOT_SENDERS } from '../../../daemon/src/runtime-input.mjs';

const key = (...values) => JSON.stringify(values);
const roomKey = m => key(m.connector_instance,m.tenant_key,m.chat_id);
const scope = m => key(roomKey(m),m.thread_id,m.scope_key);
const idFor = (map,k) => {
  if (!map.has(k)) map.set(k,map.size+1);
  return map.get(k);
};

// If a key is ambiguous, do not let "last write wins" attribute a reply to
// another person, tenant or chat.
function index(map,k,value) {
  if (k) map.set(k,map.has(k) ? null : value);
}

function aliases(rows) {
  const known = new Set();
  for (const m of rows) {
    const mentions = parseJson(m.mentions_json);
    if (Array.isArray(mentions)) for (const entry of mentions) {
      const n = entry?.name;
      if (typeof n === 'string' && n.length >= 2 && n.length < 50) known.add(n);
    }
  }
  return [...known].sort((a,b) => b.length-a.length);
}

function linkedInputs(reader,seed,start,end) {
  if (seed.chat_type!=='group' || !taskFacts(reader).rounds) return [];
  // Match both task and round. An earlier/later round or a similarly named
  // chat is not an edge. Context-only inputs can also lead back to the owner.
  return reader.all(
    'SELECT DISTINCT m.seq,m.chat_id,m.chat_type,m.connector_instance,m.tenant_key '+
    'FROM task_inputs a JOIN task_inputs b ON b.task_id=a.task_id AND b.round=a.round '+
    'JOIN connector_events m ON m.seq=b.seq '+
    "WHERE a.seq=? AND a.round>0 AND (a.role='owner' OR b.role='owner') AND a.created_at_ms<? AND b.created_at_ms<? "+
    "AND m.kind='message.created' AND m.chat_type='group' AND m.chat_id<>? "+
    'AND m.connector_instance=? AND m.tenant_key IS ? AND m.received_at_ms>=? AND m.received_at_ms<=b.created_at_ms '+
    'ORDER BY m.seq',seed.seq,end,end,seed.chat_id,seed.connector_instance,seed.tenant_key,start);
}

// Long requests often put the actual questions after the reference document.
// Sanitize before taking excerpts. Router reads still use their own snapshots.
function reviewText(message,names,limit) {
  const row={...message,mentions_json:'[]'};
  if (!limit) return cleanText(messageText(row,4000),names,1000);
  const text=cleanText(messageText(row,64000),names,64000);
  const head=Math.floor(limit/3);
  return text.length<=limit ? text : text.slice(0,head)+' …[中间内容已省略]… '+text.slice(head-limit);
}

function readMessages(reader,{seqs,start,end}) {
  const cols = fields(reader,'connector_events');
  if (!['seq','chat_id','chat_type','tenant_key','connector_instance','scope_key','message_id','thread_id','sender_id','parent_id','conv_key','event_id']
    .every(c=>cols.has(c))) throw new InstanceUnavailable('history_unavailable');
  const seeds = seqs.map(seq=>reader.get(
    "SELECT seq,chat_id,chat_type,connector_instance,tenant_key,sender_id,conv_key FROM connector_events WHERE seq=? AND kind='message.created' "+
    "AND received_at_ms>=? AND received_at_ms<? AND chat_type IN ('group','p2p') AND chat_id IS NOT NULL",seq,start,end));
  if (seeds.some(m=>!m?.chat_id || !m.connector_instance)) throw new InstanceUnavailable('history_scope');
  // A direct message can only be analysed on its own. Never pull in other
  // participants or conversations sharing a chat id on another connector.
  const direct=seeds.find(m=>m.chat_type==='p2p');
  if (direct && (seeds.length!==1 || !direct.sender_id || !direct.conv_key)) throw new InstanceUnavailable('history_scope');
  const rooms = new Map(), tenants = new Map(), groups = new Map();
  for (const seed of seeds) {
    const connector = seed.connector_instance;
    if (tenants.has(connector) && tenants.get(connector)!==seed.tenant_key) throw new InstanceUnavailable('history_scope');
    tenants.set(connector,seed.tenant_key);
    if (!rooms.has(roomKey(seed))) rooms.set(roomKey(seed),seed);
  }
  const linked=new Map();
  if (seeds.length===1) for (const peer of linkedInputs(reader,seeds[0],start,end)) {
    const key=roomKey(peer);
    if (!rooms.has(key)) { rooms.set(key,peer);linked.set(key,new Set()); }
    linked.get(key)?.add(peer.seq);
  }
  const columns = ['seq','connector_instance','tenant_key','chat_id','chat_type','thread_id','scope_key','sender_id','sender_type','message_type',
    'content','mentions_json','message_id','parent_id','conv_key','event_id','received_at_ms AS at','create_time_ms','filter_reason',
    'root_id','thread_root_id'].filter(c=>cols.has(c) || c.endsWith(' AS at'));
  const rows = [], ambiguous=new Set();
  for (const m of rooms.values()) {
    const room = groups.size+1;
    // The outbox and legacy group directory lack a tenant key. When the
    // same channel reuses a chat id in two tenants neither can disambiguate it.
    if (reader.get("SELECT 1 FROM connector_events WHERE connector_instance=? AND chat_id=? AND (tenant_key IS NOT ? OR chat_type<>?) "+
        "AND kind='message.created' AND received_at_ms<? LIMIT 1",m.connector_instance,m.chat_id,m.tenant_key,m.chat_type,end)) ambiguous.add(room);
    const name = !direct && !ambiguous.has(room) && reader.has('chat_sources') && m.connector_instance==='lark' ?
      reader.get('SELECT name FROM chat_sources WHERE chat_id=?',m.chat_id)?.name : null;
    const peers=linked.get(roomKey(m));
    groups.set(roomKey(m),{room,connector:m.connector_instance,chat:m.chat_id,chatType:m.chat_type,name:name || null,
      ...(peers && {linkedOnly:true})});
    const sql='SELECT '+columns.join(',')+' FROM connector_events '+
      "WHERE connector_instance=? AND tenant_key IS ? AND chat_id=? AND chat_type=? AND kind='message.created' "+
      (direct ? 'AND sender_id=? AND conv_key=? ' : '')+
      (peers ? 'AND seq IN ('+[...peers].map(()=>'?').join(',')+') ' : '')+
      'AND received_at_ms>=? AND received_at_ms<? ORDER BY received_at_ms,seq';
    const match=direct ? [direct.sender_id,direct.conv_key] : peers ?? [];
    for (const row of reader.statement(sql).iterate(m.connector_instance,m.tenant_key,m.chat_id,m.chat_type,...match,start,end)) rows.push(row);
  }
  rows.sort((a,b)=>a.at-b.at || a.seq-b.seq);
  const names = aliases(rows), actors = new Map(), threads = new Map();
  const bySeq = new Map(), byEvent = new Map(), byMsg = new Map(), byScope = new Map();
  for (const m of rows) {
    if (!m.scope_key || !m.event_id || !m.at) continue;
    const room = groups.get(roomKey(m)).room;
    m.room = room;
    m.scope = scope(m);
    m.thread = m.thread_id ? idFor(threads,m.scope) : 0;
    m.actor = BOT_SENDERS.has(m.sender_type) ? 'bot' : m.sender_type === 'user' && m.sender_id ?
      'u'+idFor(actors,key(m.connector_instance,m.tenant_key,m.sender_id)) : 'unknown';
    m.id = 'M'+m.seq;
    m.text = reviewText(m,names,seqs.includes(m.seq)?3000:0);
    if (!m.text || m.text===omit) continue;
    bySeq.set(m.seq,m);
    index(byEvent,m.event_id,m);
    if (m.message_id) index(byMsg,key(room,m.message_id),m);
    if (!byScope.has(m.scope)) byScope.set(m.scope,[]);
    byScope.get(m.scope).push(m);
  }
  if (seqs.some(seq=>!bySeq.has(seq))) throw new InstanceUnavailable('history_scope');
  const findMessage = (room,id) => id && byMsg.get(key(room,id));
  const group = (connector,chat) => groups.get(key(connector,tenants.get(connector),chat));
  return {bySeq,byEvent,byScope,findMessage,group,ambiguous,groups:[...groups.values()],names,skipped:rows.length-bySeq.size};
}

function readRelations(reader,source,{start,end}) {
  const {bySeq,byScope,findMessage,group} = source;
  const sends = new Map(), replies = new Map(), remote = new Map(), inThread = new Map();
  const links = new Map(), reports = new Map(), inputs = new Map(), roundInputs = new Map();
  const capabilities = taskFacts(reader);
  function add(map,k,item) {
    if (!map.has(k)) map.set(k,[]);
    map.get(k).push(item);
  }
  const cols = fields(reader,'outbox');
  if (['id','action','payload_json','connector','chat_id','inbound_seq','status','conv_key','created_at_ms','sent_at_ms'].every(k=>cols.has(k))) {
    const remoteId = cols.has('remote_message_id') ? 'remote_message_id' : 'NULL AS remote_message_id';
    const updated = cols.has('updated_at_ms') ? 'updated_at_ms' : 'created_at_ms';
    const caller = cols.has('caller') ? 'caller' : 'NULL AS caller';
    const sql = 'SELECT id,connector,chat_id,conv_key,inbound_seq,status,payload_json,created_at_ms,action,'+caller+','+remoteId+
      ",CASE WHEN status='SENT' THEN sent_at_ms ELSE "+updated+" END AS at FROM outbox "+
      "WHERE created_at_ms>=? AND created_at_ms<? AND action IN ('message.send','message.reply','message.react') ORDER BY created_at_ms,id";
    for (const o of reader.statement(sql).iterate(start,end)) {
      const room = group(o.connector,o.chat_id)?.room;
      if (!room || source.ambiguous.has(room) || !(o.at>=o.created_at_ms && o.at<end)) continue;
      const payload = parseJson(o.payload_json);
      const replied = findMessage(room,payload?.message_id);
      const inbound = bySeq.get(o.inbound_seq);
      // A send registered while processing a different chat needs a verified
      // target here. The inbound sequence alone is insufficient.
      const direct = replied || (!payload?.message_id && inbound?.room === room && o.conv_key && o.conv_key===inbound.conv_key ? inbound : null);
      const target = direct && direct.at<=o.created_at_ms ? direct : null;
      // A partial room can only contribute a send with an explicit target.
      // Discovering such a room must not discard replies in the main chat.
      if (!target && (source.groups[room-1].chatType==='p2p' || source.groups[room-1].linkedOnly)) continue;
      const entry = {id:'S'+o.id,at:o.at,created:o.created_at_ms,outbox:o.id,room,state:o.status,
        type:o.action==='message.react' ? 'reaction' : 'send',target:target?.seq,conv:o.conv_key,system:o.caller==='daemon',
        remote:o.remote_message_id,payload};
      sends.set(o.id,entry);
      if (target) {
        add(replies,target.seq,entry);
        if (entry.type==='send' && entry.state==='SENT') add(inThread,target.scope,entry);
      }
      if (o.remote_message_id && entry.type==='send' && entry.state==='SENT') index(remote,key(room,o.remote_message_id),entry);
    }
  }
  if (capabilities.rounds) {
    const opt = name => fields(reader,'task_inputs').has(name) ? name : 'NULL AS '+name;
    // Include earlier input IDs (never their message text) to detect rounds
    // that already held an out-of-window or unauthorised request.
    for (const i of reader.statement('SELECT id,seq,task_id AS task,round,role,created_at_ms AS at,'+
      opt('seen_at_ms')+','+opt('handed_back_at_ms')+' FROM task_inputs WHERE created_at_ms<? ORDER BY created_at_ms,id').iterate(end)) {
      if (!/^t[0-9]{1,10}$/.test(i.task) || !(i.round>0)) continue;
      // A later handback must not sever the connection as of this window.
      if (i.handed_back_at_ms>=end) i.handed_back_at_ms=null;
      if (i.seen_at_ms>=end) i.seen_at_ms=null;
      add(roundInputs,key(i.task,i.round),i);
      if (bySeq.get(i.seq)?.at<=i.at) add(inputs,i.seq,i);
    }
    if (capabilities.reports) {
      for (const r of reader.statement('SELECT p.id,p.task_id AS task,p.round,p.created_at_ms AS at,d.outbox_id AS outbox FROM task_reports p '+
        'JOIN task_report_deliveries d ON p.id=d.report_id WHERE p.created_at_ms>=? AND p.created_at_ms<? AND d.outbox_id IS NOT NULL').iterate(start,end)) {
        add(reports,r.outbox,r);
      }
    }
  }
  function round(task,number) { return roundInputs.get(key(task,number)) ?? []; }
  // Explicit edges only. A quoted report can have been booked against a
  // completely unrelated inbound. Follow its report_id to that one round.
  function references(m) {
    const refs = [], quotes = [], reportRefs=[];
    const parents=new Set();
    let missingQuote=Boolean(m.parent_id);
    for (const id of new Set([m.parent_id,m.root_id,m.thread_root_id].filter(Boolean))) {
      const p = findMessage(m.room,id);
      if (p && p.at<m.at) {
        if (id===m.parent_id) { missingQuote=false;parents.add(p.seq); }
        refs.push(p.seq);
      }
      const sent = remote.get(key(m.room,id));
      if (!sent || sent.at>=m.at || !sent.target && (!sent.conv || sent.conv!==m.conv_key)) continue;
      if (id===m.parent_id) {
        missingQuote=false;
        if (sent.target) parents.add(sent.target);
      }
      quotes.push(sent);
      if (sent.target) refs.push(sent.target);
      for (const r of reports.get(sent.outbox) ?? []) {
        if (r.at>sent.at) continue;
        for (const i of round(r.task,r.round)) if (i.at<=r.at && bySeq.get(i.seq)?.room===m.room) reportRefs.push(i.seq);
      }
    }
    const parent=parents.size===1 ? [...parents][0] : undefined;
    return {refs:[...new Set(refs)],reportRefs,quotes,missingQuote,parent};
  }
  for (const messages of byScope.values()) {
    const sent = (inThread.get(messages[0].scope) ?? []).sort(ordered);
    let cursor=0;
    for (const m of messages) {
      while (cursor<sent.length && sent[cursor].at<m.at) cursor++;
      const referencesHere=references(m);
      const previous = sent[cursor-1];
      // An indirect "shorter please" is a reason to inspect the preceding
      // answer, never evidence by itself that it answers this request.
      const peers = new Set();
      for (const i of inputs.get(m.seq) ?? []) {
        for (const p of round(i.task,i.round)) {
          if ((i.role==='owner' || p.role==='owner') && p.seq!==m.seq && bySeq.get(p.seq)?.at<=p.at) peers.add(p.seq);
        }
      }
      links.set(m.seq,{...referencesHere,previous,peers:[...peers]});
    }
  }
  for (const [id,items] of reports) {
    const o = sends.get(id);
    if (!o?.target) continue;
    for (const r of items) {
      if (r.at>o.at) continue;
      for (const i of round(r.task,r.round)) {
        if (!links.has(i.seq) || i.seq===o.target || i.at>r.at || i.handed_back_at_ms && i.handed_back_at_ms<r.at ||
            bySeq.get(i.seq)?.room!==o.room || i.role!=='owner') continue;
        for (const [from,to] of [[o.target,i.seq],[i.seq,o.target]]) {
          const peers = links.get(from).peers;
          if (!peers.includes(to)) peers.push(to);
        }
      }
    }
  }
  const ownerTasks=seq=>(inputs.get(seq)??[]).filter(i=>i.role==='owner' && !i.handed_back_at_ms).map(i=>i.task);
  return {sends,replies,links,inputs,round,capabilities,ownerTasks};
}

// A date hint is local only. Do not fetch older bodies, extend a private
// conversation to another participant, or open a linked group's history.
function earlierContextAt(reader,source,seqs,{start,end,availableStart=0}) {
  if (start<=availableStart) return;
  let earliest=start;
  const checked=new Set();
  const outbox=fields(reader,'outbox');
  const canFindReply=['remote_message_id','connector','chat_id','status','sent_at_ms'].every(k=>outbox.has(k));
  const handback=source.capabilities.handback ? 'AND (i.handed_back_at_ms IS NULL OR i.handed_back_at_ms>=?)' : '';
  for (const seq of seqs) {
    const m=source.bySeq.get(seq);
    if (source.groups[m.room-1].linkedOnly) continue;
    const direct=m.chat_type==='p2p';
    const room="m.kind='message.created' AND m.connector_instance=? AND m.tenant_key IS ? AND m.chat_id=? AND m.chat_type=? "+
      (direct ? 'AND m.sender_id=? AND m.conv_key=? ' : '');
    const args=[m.connector_instance,m.tenant_key,m.chat_id,m.chat_type,...(direct ? [m.sender_id,m.conv_key] : [])];
    const edge=source.links.get(seq);
    const ref=edge.missingQuote ? m.parent_id : !m.parent_id && !edge.refs.length && (m.root_id || m.thread_root_id);
    if (ref && !checked.has(key(m.room,ref))) {
      checked.add(key(m.room,ref));
      const earlier=reader.all('SELECT m.received_at_ms AS at FROM connector_events m WHERE '+room+
        'AND m.message_id=? AND m.received_at_ms>=? AND m.received_at_ms<? LIMIT 2',...args,ref,availableStart,m.at);
      // A quoted assistant reply may have no connector event. The outbox
      // cannot disambiguate private peers or a reused group across tenants.
      if (!direct && !source.ambiguous.has(m.room) && canFindReply) {
        earlier.push(...reader.all('SELECT sent_at_ms AS at FROM outbox WHERE connector=? AND chat_id=? '+
          "AND remote_message_id=? AND status='SENT' AND sent_at_ms>=? AND sent_at_ms<? LIMIT 2",
          m.connector_instance,m.chat_id,ref,availableStart,m.at));
      }
      if (earlier.length===1 && earlier[0].at>0) earliest=Math.min(earliest,earlier[0].at);
    }
    for (const task of source.ownerTasks(seq)) {
      if (checked.has(key(m.scope,task))) continue;
      checked.add(key(m.scope,task));
      const row=reader.get('SELECT MIN(m.received_at_ms) AS at FROM task_inputs i JOIN connector_events m ON m.seq=i.seq WHERE '+room+
        'AND m.scope_key=? AND m.thread_id IS ? AND m.received_at_ms>=? AND m.received_at_ms<? '+
        "AND i.task_id=? AND i.role='owner' AND i.round>0 AND i.created_at_ms>=m.received_at_ms AND i.created_at_ms<? "+handback,
        ...args,m.scope_key,m.thread_id,availableStart,start,task,end,...(handback?[end]:[]));
      if (row?.at) earliest=Math.min(earliest,row.at);
    }
  }
  return earliest<start ? earliest : undefined;
}

export function prepareHistory(reader,options) {
  const {seqs,start,end} = options;
  reader.db.exec('BEGIN');
  const source = readMessages(reader,options);
  Object.assign(source,readRelations(reader,source,options));
  source.batches=routerInputs(reader,source,options);
  const {bySeq,links,names,groups} = source;
  const {initial,context}=prepareDialogue(source,seqs);
  // The instruction can be at the end of an earlier document too. Bound
  // the total text repeated in every part, without changing Router snapshots.
  const contextChars=Math.min(3000,Math.floor(8000/Math.max(1,context.length)));
  for (const seq of context) {
    const m=bySeq.get(seq);
    if (m.text.endsWith('…')) m.text=reviewText(m,names,contextChars);
  }
  const earlierAt=earlierContextAt(reader,source,[...seqs,...context],options);
  const selected = new Set(initial);
  // Freeze the local lookups for a later model request. Extra rows are not
  // evidence of goal membership and are disclosed to the user before use.
  const reasons = new Map();
  function add(n,why) {
    if (!bySeq.has(n) || selected.has(n)) return;
    selected.add(n);
    reasons.set(n,why);
  }
  for (const n of initial) {
    const {refs,reportRefs,peers} = links.get(n);
    for (const s of [...refs,...reportRefs]) add(s,'quote');
    for (const s of peers) add(s,'worker');
  }
  for (const n of [...selected]) {
    const {refs,reportRefs,peers,previous} = links.get(n);
    for (const s of [...refs,...reportRefs]) add(s,'quote');
    for (const s of peers) add(s,'worker');
    if (previous?.payload?.content?.type==='card') add(previous.target,'reply');
  }
  // Reserve only the original owner message of a continuing task in the
  // same authorised conversation. Do not follow the intervening rounds.
  // Only a follow-up or a request for the original wording can surface
  // this candidate in the second pass. The reviewer can still reject it.
  const origins=new Map();
  for (const seq of seqs) {
    const seed=bySeq.get(seq);
    const earlier=new Set();
    for (const input of source.inputs.get(seq) ?? []) {
      if (input.round<=1 || input.role!=='owner' || input.handed_back_at_ms) continue;
      const first=source.round(input.task,1).find(r=>r.role==='owner' && !r.handed_back_at_ms);
      const original=first && bySeq.get(first.seq);
      if (original && original.room===seed.room && original.at<=first.at && first.at<seed.at) {
        earlier.add(original.seq);
        add(original.seq,'origin');
      }
    }
    if (earlier.size) origins.set(seq,[...earlier]);
  }
  const rows = [...selected].map(n=>bySeq.get(n)).sort(ordered);
  const facts = executionFacts(reader,source,selected,options);
  const messages = rows.map(m=>{
    const {refs,reportRefs,peers,quotes,previous} = links.get(m.seq);
    const known = [...new Set([...refs,...reportRefs])].filter(n=>selected.has(n));
    const quoteIds = quotes.filter(o=>facts.sends.has(o.id)).map(o=>o.id);
    return {id:m.id,type:'message',at:m.at,seq:m.seq,room:m.room,thread:m.thread,actor:m.actor,
      text:m.text,filtered:Boolean(m.filter_reason),address:m.address,
      refs:known,dialogueRefs:refs.filter(n=>selected.has(n)),peers:peers.filter(n=>selected.has(n)),quotes:quoteIds,
      previous:facts.sends.has(previous?.id) ? previous.id : undefined,
      missingQuote:links.get(m.seq).missingQuote,
      seed:seqs.includes(m.seq),via:context.includes(m.seq)?'related':reasons.get(m.seq),origins:origins.get(m.seq),
      source:{...groups[m.room-1],thread:m.thread_id,at:m.create_time_ms || m.at}};
  });
  const events = [...facts.events.values()].sort(ordered);
  return {seqs,start,end,groups,initial:[...initial],context,earlierAt,messages,events,
    total:bySeq.size,skipped:source.skipped,missing:facts.missing};
}
