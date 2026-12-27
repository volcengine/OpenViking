// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { qualityView } from '../console/quality.js';
import { matchesRule, ruleCounts, ruleTree } from '../console/quality-rules.js';
import { calendarRange, historyHref, historyRange, legacyQualityHref, pageRange, qualityHref, switchRange } from '../console/quality-range.js';
import { addressedTo } from '../src/console/quality-facts.mjs';
import { TaskManager } from '../../daemon/src/tasks.mjs';
import { qualityReader } from '../src/console/quality.mjs';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(),'quality-'));
  const db = new DatabaseSync(join(dataDir,'superagent.sqlite3'));
  t.after(() => {
    if (db.isOpen) db.close();
    return rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  db.exec(`
    CREATE TABLE connector_events(seq INTEGER PRIMARY KEY, kind TEXT, event_id, connector_instance, chat_type, sender_type,
      thread_id, received_at_ms, chat_id, create_time_ms, content, mentions_json, message_type);
    CREATE TABLE activities(id INTEGER PRIMARY KEY, kind, inbound_seq, status, occurred_at_ms, detail_json);
    CREATE TABLE decisions(seq,outcome,decided_at_ms);
    CREATE TABLE outbox(id,inbound_seq,action,status,sent_at_ms);
  `);
  for (let i=1; i<=8; i++) {
    db.prepare("INSERT INTO connector_events VALUES (?, ?, ?, 'lark','group','user','thread',?,'chat',8,'hello','[]','text')")
      .run(i,i===7?'reminder.due':'message.created','event'+i,10*i);
    db.prepare("INSERT INTO activities VALUES (?,'message.received',?,NULL,?,'{}')").run(i,i,i*10);
    db.prepare("INSERT INTO decisions VALUES (?,'silent',?)").run(i,i*10+1);
  }
  return { db, agent:{ dataDir } };
}

test('custom dates include both local days, keep filters and reject ambiguous links', () => {
  const parse = query => pageRange(new URLSearchParams(query));
  assert.equal(parse(''),7);
  assert.equal(parse('days=7'),7);
  for (const query of ['days=2','days=1&days=7','from=2024-03-01','to=2024-03-01',
    'from=2024-02-30&to=2024-03-01','from=2024-03-01&to=2024-02-29',
    'days=1&from=2024-02-29&to=2024-03-01']) assert.equal(parse(query),null,query);
  const range = parse('from=2024-02-29&to=2024-03-01');
  assert.deepEqual(range,{start:+new Date(2024,1,29),end:+new Date(2024,2,2)});
  const link = switchRange(range,'days=7&rule=complaint&q=a%26b&page=2&seq=9');
  assert.equal(link,'#/quality?from=2024-02-29&to=2024-03-01&rule=complaint&q=a%26b');
  assert.equal(switchRange(7,link.split('?')[1]),'#/quality?rule=complaint&q=a%26b');
  assert.equal(qualityHref(7),'#/quality');
  assert.equal(qualityHref(30),'#/quality?days=30');
  assert.deepEqual(calendarRange('2024-03-10','2024-03-10'),{
    start:+new Date(2024,2,10),end:+new Date(2024,2,11),
  });
});

test('old bookmarks keep message or rule context and drop model filters',()=>{
  const legacy=q=>legacyQualityHref(new URLSearchParams(q));
  assert.equal(legacy('rule=quota'),null);
  assert.equal(legacy('view=lifecycle&days=7&seq=90&study=my-model'),'#/task-history?seq=90');
  assert.equal(legacy('view=lifecycle&match=model&rule=multi'),'#/quality?rule=multi');
  assert.equal(legacy('view=history&seq=3,4&wide=1&study=old&issue=missed&rule=complaint'),
    historyHref(7,{seq:3}));
  assert.equal(legacy('view=history&days=30&run=abc&goal=2'),'#/task-history?days=30');
  assert.equal(legacy('days=30&match=model&seq=42&feedback=risk'),'#/task-history?days=30&seq=42');
  assert.equal(legacy('days=30&match=all&study=old&q=hello&rule=complaint'),'#/quality?days=30&rule=complaint&q=hello');
  assert.equal(historyHref(7,{seq:9}),'#/task-history?seq=9');
  assert.equal(switchRange(1,'view=history&run=x&goal=2&wide=1&seq=9&at=99'),'#/task-history?days=1');
});

test('the rule dashboard links each message to task history and has no model actions', () => {
  const rows = ['group', 'p2p'].map((chatType, i) => ({
    seq:i+1, chatType, chat:'chat', received:10, flags:{complaint:true},
  }));
  const actions = [], buttons = [];
  function h(tag, attrs, ...children) {
    if (tag === 'button') buttons.push(children[0]);
    if (attrs.class === 'qa-actions') actions.push(children.filter(Boolean));
    return { tag, ...attrs, setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {} };
  }
  qualityView({
    h, pageHead:() => null, reviewSelectionHref:() => '#/router-review', time:String,
    query:new URLSearchParams(), range:30,
    data:{start:1,end:20,rows,counts:ruleCounts(rows.map(row => row.flags)),messages:2,candidates:2,
      controls:0,assigned:0,reminded:0,turns:[],search:{completed:0,failed:0}},
  });
  assert.ok(!buttons.some(text=>typeof text==='string' && /分析|模型筛查|复测|analy[sz]e|screening|retest/i.test(text)));
  assert.equal(actions.length, 2);
  assert.ok(actions.flat().every(action => action.tag === 'a'));
  const journeyLinks = actions.map(links => links.filter(link => link.class === 'qa-journey').map(link => link.href));
  assert.deepEqual(journeyLinks, [[historyHref(30,{seq:1})], [historyHref(30,{seq:2})]]);
  assert.ok(!actions[0].some(link => link.href.includes('/seq/')));
  assert.ok(!actions[1].some(link => link.href.includes('view=history')));
});

test('opening an older message uses a week around receipt in the archive, preserving the default for recent messages',()=>{
  const stamp=day=>+new Date(2026,11,day,19);
  const window={availableStart:stamp(1),availableEnd:stamp(25),start:stamp(18),end:stamp(25)};
  assert.equal(historyRange(stamp(18),window),7);
  assert.equal(historyRange(NaN,window),7);
  assert.equal(historyRange(stamp(16)-1,window).end,+new Date(2026,11,20));
  assert.deepEqual(historyRange(stamp(2),window),calendarRange('2026-12-01','2026-12-05'));
  assert.deepEqual(historyRange(stamp(12),window),calendarRange('2026-12-09','2026-12-15'));
});

test('quality caches by absolute bounds and intersects them with the archive', async t => {
  const {db,agent} = fixture(t);
  db.close();
  const read = qualityReader({start:20,end:80});
  const request = read(agent,{start:30,end:50});
  assert.equal(request,read(agent,{start:30,end:50}));
  const data = await request;
  assert.equal(data.messages,2);
  assert.deepEqual(data.audit.map(r=>r.seq).sort(),[3,4]);
  assert.deepEqual([data.availableStart,data.availableEnd],[20,80]);
  const wide = await read(agent,{start:0,end:90});
  assert.deepEqual([wide.start,wide.end,wide.messages],[20,80,5]);
  for (const range of [{start:1,end:20},{start:80,end:90}]) {
    const empty = await read(agent,range);
    assert.equal(empty.start,empty.end);
    assert.equal(empty.messages,0);
  }
});

test('the rule tree and message list retain every match beyond the first 4,000', async t => {
  const {db,agent} = fixture(t);
  db.exec(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<=4000)
    INSERT INTO connector_events(seq,kind,chat_type,sender_type,received_at_ms,content)
    SELECT i+10,'message.created','p2p','user',i+80,CASE i WHEN 1 THEN '我自己来' ELSE '你理解错了，完全没用' END FROM n;
  `);
  db.close();
  const data = await qualityReader({start:0,end:1_000_000})(agent,1);
  assert.equal(data.rows.length,4001);
  assert.equal(data.counts.feedback,4001);
  assert.equal(data.counts.overlap,4000);
  assert.equal(data.counts.takeover,1);
  assert.equal(data.rows.length,data.candidates);
  assert.equal(data.rows.some(r=>matchesRule(r,'takeover')),true);
});

test('channel, chat and owner notices cannot stand in for the original user response', async t => {
  const {db,agent} = fixture(t);
  db.exec(`
    ALTER TABLE connector_events ADD COLUMN conv_key;
    ALTER TABLE connector_events ADD COLUMN message_id;
    UPDATE connector_events SET conv_key='group',message_id='msg'||seq;
    UPDATE activities SET detail_json='{"address":{"mention":"me","replyToBot":false}}' WHERE inbound_seq BETWEEN 1 AND 6;
    ALTER TABLE outbox ADD COLUMN caller;
    ALTER TABLE outbox ADD COLUMN connector;
    ALTER TABLE outbox ADD COLUMN conv_key;
    ALTER TABLE outbox ADD COLUMN chat_id;
    INSERT INTO outbox VALUES
      (1,1,'message.send','SENT',180000,'daemon','lark',NULL,NULL),
      (2,2,'message.send','SENT',180000,'agent','lark','group','other-chat'),
      (3,3,'message.send','SENT',180000,'agent','lark','another','chat'),
      (4,4,'message.send','SENT',180000,'agent','other','group','chat'),
      (5,5,'message.send','SENT',180000,'agent','lark','group','chat'),
      (6,8,'message.react','SENT',180000,'agent','lark','other-topic','chat');
    ALTER TABLE outbox ADD COLUMN payload_json;
    UPDATE outbox SET payload_json='{"message_id":"msg6"}' WHERE id=6;
  `);
  const hits = await check(db,agent);
  assert.deepEqual(hits('silentMention'),[4,3,2,1]);
  assert.deepEqual(hits('firstSlow'),[5]);
});

test('quality counts messages once per branch, preserving overlap, controls and send evidence', async (t) => {
  const { db,agent } = fixture(t);
  db.exec(`
    CREATE TABLE task_inputs(id,task_id,round,seq,role,created_at_ms,handed_back_at_ms);
    CREATE TABLE task_rounds(task_id,round,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id);
    INSERT INTO task_inputs VALUES (1,'t1',1,2,'owner',21,NULL),(2,'t2',2,2,'owner',29,30),
      (3,'t3',1,3,'context',32,NULL),(4,'t4',1,6,'owner',62,NULL);
    INSERT INTO task_rounds VALUES ('t1',1,'done');
    INSERT INTO task_reports VALUES (4,'t1',1,'done',22);
    INSERT INTO task_report_deliveries VALUES (4,5);
    INSERT INTO outbox VALUES (5,2,'message.reply','SENT',23),(6,3,'message.reply','SENT',34),
      (7,3,'message.send','UNCERTAIN',39),(8,3,'message.react','SENT',40);
    INSERT INTO activities VALUES
      (11,'delivery.blocked',3,'BLOCKED',33,'{"code":"thread_target_mismatch"}'),
      (12,'delivery.blocked',3,'BLOCKED',35,'{"code":"thread_target_mismatch"}'),
      (13,'agent.decision_missing',4,'NUDGED',43,'{}'),
      (14,'agent.decision_missing',4,'NUDGED',44,'{}'),
      (15,'agent.decision_missing',4,'MISSING',45,'{}'),
      (16,'agent.decision_missing',7,'MISSING',75,'{}'),
      (17,'agent.decision_missing',6,'MISSING',80,'{}'),
      (18,'agent.tool_completed',5,'COMPLETED',53,'{"toolName":"mcp__x__openviking_search","output":"- [memory 302%] test"}'),
      (19,'agent.turn_completed',5,'completed',54,'{"durationMs":123,"runtime":"pi"}');
  `);
  db.close();
  const read = qualityReader({start:20,end:80});
  const request = read(agent,30);
  assert.equal(read(agent,30),request);
  const data = await request;
  assert.equal(data.messages,5);
  assert.equal(data.assigned,2);
  assert.equal(data.candidates,3);
  assert.equal(data.controls,2);
  const row = (id) => data.rows.find((r) => r.seq === id);
  assert.equal(row(6).controlFor,2);
  assert.deepEqual(row(2).flags.redispatch,{task:'t1',next:'t2',outbox:5,delay:6});
  assert.equal(row(3).flags.thread.sent,undefined);
  assert.equal(row(4).flags.nudged,2);
  assert.deepEqual(data.search,{ completed:1, failed:0 });
  assert.deepEqual(row(5).flags,{},'memory score formatting must not flag an input');
  assert.ok(row(5).controlFor);
  assert.equal(data.turns[0].p95,123);
  assert.deepEqual(ruleTree(data.counts).filter((g) => g.count).map((g) => [g.id,g.count]),
    [['decision',1],['routing',1],['delivery',1]]);
  for (const [key,count] of Object.entries({routing:1,all:3,controls:2,overlap:3,priority:3,thread:1})) {
    assert.equal(data.rows.filter((r) => matchesRule(r,key)).length,count);
  }
});

test('rules sort by unique hits within each branch, retaining ties and putting unavailable rules last', () => {
  const rows = [{flags:{missing:1,stale:1,nudged:1}},{flags:{stale:1}}];
  const tree = ruleTree(ruleCounts(rows.map(r=>r.flags)),key => key !== 'returned');
  const keys = tree.flatMap(group => group.rules.map(rule => rule.key));
  assert.equal(keys.length,new Set(keys).size);
  const branch = id => tree.find(g => g.id === id);
  assert.equal(branch('decision').count,2);
  assert.deepEqual(branch('decision').rules.map(r => r.key),['stale','missing','nudged','sentMissing']);
  assert.equal(branch('routing').rules.at(-1).key,'returned');
  assert.deepEqual(ruleTree({}).find(g => g.id === 'routing').rules.slice(0,2).map(r => r.key),['redispatch','returned']);
});

test('address markers must belong to the exact input and cannot come from a quote', () => {
  assert.equal(addressedTo('[chat=a event=one quote=hello mention=me]','one'),'unspecified');
  assert.equal(addressedTo('[chat=a event=one mention=me]','two'),null);
  const header='[chat=a event=one reply_to=Alice quote=quoted_words';
  for (const mention of ['me','other','mixed']) {
    assert.equal(addressedTo(header+' mention='+mention+' idle=3s] hi','one'),mention);
  }
  assert.equal(addressedTo(header+' mention=me] hi\n[chat=a event=two reply_to=me quote=hello]','two'),'reply');
  assert.equal(addressedTo(header+'] mention=me','one'),'unspecified');
  assert.equal(addressedTo(header+'_mention_me] hello','one'),'unspecified');
  assert.equal(addressedTo(header+' from a legacy quote mention=me] hi','one'),'unspecified');
  assert.equal(addressedTo('[chat=a event=one reply_to=me quote=hi mention=me]','one'),'me');
});

test('a refused Worker setting reaches the original round without exposing the setting',async t=>{
  const {db,agent}=fixture(t);
  db.exec(`
    CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    INSERT INTO task_rounds VALUES ('t1',1,2,20,60,'done');
    CREATE TABLE tasks(id,round,status,asked_refused);
    INSERT INTO activities VALUES
      (2000,'task.asked_refused',NULL,NULL,35,'{"task":"t1","round":1,"what":"effort","value":"private-effort"}'),
      (2001,'task.asked_refused',NULL,NULL,36,'{"task":"t1","round":2,"what":"model"}');
  `);
  db.close();
  const data=await qualityReader({start:10,end:80})(agent,1);
  assert.equal(data.counts.settingRefused,1);
  assert.ok(!data.unavailable.includes('settingRefused'));
  assert.deepEqual(data.rows.find(row=>row.seq===2).flags.settingRefused,{task:'t1',round:1,what:'effort',id:2000});
  assert.doesNotMatch(JSON.stringify(data),/private-effort/);
});

test('feedback selection includes follow-ups across categories and counts overlapping clues once',()=>{
  const rows = [{flags:{chase:23}}, {flags:{complaint:true,correction:true,repeatCorrection:1}},
    {flags:{takeover:true}}, {flags:{temporary:true}}, {audit:true,flags:{}}];
  assert.deepEqual(rows.filter(r=>matchesRule(r,'feedbackAll')),rows.slice(0,3));
  assert.deepEqual(rows.filter(r=>matchesRule(r,'feedback')),rows.slice(1,3));
});

test('no task tables or matches still returns an empty tree and no control rows', async (t) => {
  const {db,agent} = fixture(t);
  db.close();
  const data = await qualityReader({start:10,end:80})(agent,1);
  assert.equal(data.reports,false);
  for (const key of ['sameTitle','unrelayed','settingRefused']) assert.ok(data.unavailable.includes(key));
  assert.equal(data.candidates,0);
  assert.deepEqual(data.rows,[]);
  assert.ok(ruleTree(data.counts).every((g) => g.count === 0 && g.rules.every((r) => r.count === 0)));
});

test('a report sent to the owner alone is not a reply to the originating request', async (t) => {
  const {db,agent} = fixture(t);
  db.exec(`
    CREATE TABLE task_inputs(id,task_id,round,seq,role,created_at_ms);
    CREATE TABLE task_rounds(task_id,round,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    INSERT INTO task_inputs VALUES (1,'t1',1,2,'owner',21),(2,'t2',1,2,'owner',29);
    INSERT INTO task_rounds VALUES ('t1',1,'done');
    INSERT INTO task_reports VALUES (4,'t1',1,'done',22);
    INSERT INTO task_report_deliveries VALUES (4,5,'notify_owner');
    INSERT INTO outbox VALUES (5,2,'message.send','SENT',23);
  `);
  const hits = await check(db,agent);
  assert.deepEqual(hits('multi'),[2]);
  assert.deepEqual(hits('redispatch'),[]);
});

function activities(db) {
  let id = 100;
  const insert = db.prepare('INSERT INTO activities VALUES (?,?,?,?,?,?)');
  return (seq,kind,status,detail) => insert.run(++id,kind,seq,status,100+id,JSON.stringify(detail));
}

async function check(db,agent) {
  db.close();
  const data = await qualityReader({start:0,end:1000000})(agent,1);
  assert.doesNotMatch(JSON.stringify(data),/private-query|302%/);
  return (key) => data.rows.filter((r) => matchesRule(r,key)).map((r) => r.seq);
}

test('mentions allow coverage, handoff, reactions, supersession and observation time', async (t) => {
  const {db,agent} = fixture(t);
  db.exec("ALTER TABLE decisions ADD COLUMN covered_by; UPDATE decisions SET covered_by='event1' WHERE seq=3;"
    + "UPDATE connector_events SET received_at_ms=999995 WHERE seq=8;"
    + "CREATE TABLE task_inputs(id,task_id,seq,role,created_at_ms); INSERT INTO task_inputs VALUES(1,'t1',4,'owner',90);"
    + "INSERT INTO outbox VALUES (1,5,'message.react','SENT',100);");
  const add = activities(db);
  const input = (n,tag) => '[chat=c event=event'+n+' mention='+tag+'] hello';
  add(2,'agent.turn_started',null,{inboundSeqs:[1,2],input:input(1,'me')+'\n'+input(2,'mixed')});
  for (const seq of [3,4,5,6,8]) add(seq,'agent.steered',null,{input:input(seq,'me')});
  add(6,'delivery.silent','SUPERSEDED',{decisionSeq:6});
  add(2,'agent.steered',null,{input:input(8,'me')});
  const hits = await check(db,agent);
  assert.deepEqual(hits('unanswered'),[]);
  assert.deepEqual(hits('silentMention'),[1]);
  assert.deepEqual(hits('sharedMention'),[3]);
});

test('direct mentions distinguish blocked replies, absent decisions, silence and explicit coverage', async t => {
  const {db,agent} = fixture(t);
  db.exec(`
    ALTER TABLE connector_events ADD COLUMN conv_key;
    UPDATE connector_events SET conv_key='room';
    UPDATE activities SET detail_json='{"address":{"mention":"me","replyToBot":false}}';
    ALTER TABLE decisions ADD COLUMN covered_by;
    DELETE FROM decisions WHERE seq IN (1,2);
    UPDATE decisions SET outcome='delivered' WHERE seq IN (4,5);
    UPDATE decisions SET covered_by='event5' WHERE seq=4;
    UPDATE connector_events SET kind='message.reaction.created' WHERE seq=7;
    UPDATE decisions SET covered_by='event7' WHERE seq=6;
    ALTER TABLE outbox ADD COLUMN caller;
    INSERT INTO outbox VALUES (1,5,'message.reply','SENT',150,'agent');
    UPDATE connector_events SET conv_key='other' WHERE seq=2;
    UPDATE connector_events SET received_at_ms=999999 WHERE seq=8;
  `);
  const add=activities(db);
  for (const seq of [1,3,4,5,8]) add(seq,'delivery.blocked','BLOCKED',{code:'stale_decision',tool:'reply_message',decisionSeq:seq});
  add(2,'delivery.blocked','BLOCKED',{code:'stale_decision',tool:'react_to_message'});
  add(5,'agent.turn_completed','completed',{inboundSeqs:[1,2,3,4,5,6]});
  db.close();
  const data=await qualityReader({start:0,end:1000000})(agent,1);
  const flags=seq=>data.rows.find(r=>r.seq===seq)?.flags;
  assert.deepEqual(flags(1),{blockedReply:{id:101,later:5}});
  assert.equal(flags(2).unanswered.later,undefined);
  assert.deepEqual(flags(3),{silentMention:3});
  assert.deepEqual(flags(4),{sharedMention:{seq:5,decision:'delivered'}});
  assert.deepEqual(flags(6),{sharedMention:{seq:7,decision:'silent'}});
  assert.equal(data.counts.speech,5);
  assert.equal(data.counts.priority,1);
});

test('tool failures follow call ids across steering, ignore successes, clipped arguments and scores', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  let n = 0;
  const call = (seq,input,status='FAILED',endSeq=seq,toolName='mcp__x__openviking_search') => {
    const info = {toolName,toolId:'tool'+(++n)};
    add(seq,'agent.tool_called','RUNNING',{...info,input});
    add(endSeq,'agent.tool_completed',status,info);
  };
  const args = {a:3,query:'private-query'};
  call(1,JSON.stringify(args),'FAILED',2);
  call(1,{query:'private-query',a:3});
  call(1,{a:4});
  call(2,args);
  call(2,args,'COMPLETED');
  call(2,args);
  for (let i=0;i<2;i++) {
    call(3,{query:'[REDACTED]'});
    call(4,'{"query":"clipped…');
  }
  db.exec("UPDATE connector_events SET content='仅限本次，回复一句' WHERE seq=6");
  call(6,{preference:'private-query',decision_id:'event6'},'COMPLETED',6,'openviking_remember');
  add(5,'agent.tool_completed','COMPLETED',{toolName:'openviking_search',toolId:'success',output:'[memory 302%]'});
  const hits = await check(db,agent);
  for (const rule of ['retry','streak','searchRetry']) assert.deepEqual(hits(rule),[1]);
  assert.deepEqual(hits('searchFailed'),[4,3,2,1]);
  assert.deepEqual(hits('temporary'),[6]);
  assert.deepEqual(hits('all'),[6,4,3,2,1]);
});

test('only unresolved report rows count, and task returns are grouped by input and task', async (t) => {
  const {db,agent} = fixture(t);
  db.exec(`
    CREATE TABLE task_inputs(id,task_id,round,seq,role,created_at_ms,handed_back_at_ms);
    INSERT INTO task_inputs VALUES(1,'t1',1,1,'owner',100,101),(2,'t1',2,1,'owner',103,104);
    CREATE TABLE task_rounds(task_id,round,origin_seq,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,ready,settled_by,settled_at_ms);
    INSERT INTO task_rounds SELECT 't1',seq,seq,'done' FROM connector_events;
    INSERT INTO task_reports SELECT seq,'t1',seq,'done',received_at_ms+100 FROM connector_events;
    UPDATE task_reports SET created_at_ms=999991 WHERE id=6;
    INSERT INTO task_report_deliveries VALUES(1,NULL,1,'unrelayed',200),(2,NULL,1,'stay_silent',200),
      (3,17,1,'reply_message',201),(4,NULL,1,NULL,NULL),(5,NULL,0,NULL,NULL),(6,NULL,1,NULL,NULL);
    CREATE TABLE tasks(id,origin_scope,origin_seq,title,created_at_ms,parent_id);
    INSERT INTO tasks VALUES ('t1','s',1,'same title',101,NULL),('t2','s',2,'Same  Title',102,NULL),
      ('t3','s',3,'same title',103,'t1'),('t4','other',4,'same title',104,NULL);
  `);
  const hits = await check(db,agent);
  assert.deepEqual(hits('unrelayed'),[4,1]);
  assert.deepEqual(hits('repeatReturn'),[1]);
  assert.deepEqual(hits('sameTitle'),[2]);
});

test('the bot conversation rule recognises both daemon bot types and still requires a reply and a send',async t=>{
  const {db,agent}=fixture(t);
  db.exec("UPDATE connector_events SET sender_type='app' WHERE seq IN (1,3,4,5);"+
    "UPDATE connector_events SET sender_type='bot' WHERE seq=2");
  const add=activities(db);
  for (const seq of [1,2,3,4,5,6]) {
    const tags=' bots_since_human='+(seq===3?2:3)+(seq===4?'':' reply_to=me');
    add(seq,'agent.turn_started',null,{input:'[chat=c event=event'+seq+tags+'] hi'});
    if (seq!==5) db.prepare("INSERT INTO outbox VALUES(?,?,'message.reply','SENT',300)").run(seq,seq);
  }
  const hits=await check(db,agent);
  assert.deepEqual(hits('bots').sort(),[1,2]);
});

test('distinguishes uncertain sends, repeated sends, explicit decision blocks and turn costs', async (t) => {
  const {db,agent} = fixture(t);
  db.exec(`
    ALTER TABLE connector_events ADD COLUMN message_id;
    ALTER TABLE connector_events ADD COLUMN sender_id;
    ALTER TABLE connector_events ADD COLUMN scope_key;
    UPDATE connector_events SET message_id='msg'||seq, sender_id='u',scope_key='topic';
    UPDATE connector_events SET content='好了没' WHERE seq=2;
    UPDATE connector_events SET sender_type='bot' WHERE seq=3;
    ALTER TABLE outbox ADD COLUMN remote_message_id;
    ALTER TABLE outbox ADD COLUMN payload_json;
    ALTER TABLE outbox ADD COLUMN connector;
    ALTER TABLE outbox ADD COLUMN created_at_ms;
    UPDATE decisions SET outcome='missing' WHERE seq=1;
  `);
  const add = activities(db);
  add(1,'agent.turn_started',null,{input:'[chat=c event=event1 mention=me] hi\n<memory who="owner" type="preferences">\n不要 Markdown 表格\n</memory>'});
  add(2,'agent.turn_started',null,{input:'[chat=c event=event2 mention=me] hi'});
  add(3,'agent.turn_started',null,{input:'[chat=c event=event3 bots_since_human=3 reply_to=me] hi'});
  add(4,'delivery.blocked','BLOCKED',{code:'stale_decision'});
  add(4,'delivery.blocked','BLOCKED',{code:'stale_decision'});
  add(5,'delivery.blocked','BLOCKED',{code:'covers_rejected'});
  add(6,'agent.turn_completed','completed',{runtime:'pi',durationMs:300000,inputTokens:170000,cachedInputTokens:70000});
  add(8,'agent.turn_completed','completed',{runtime:'pi',durationMs:299999,inputTokens:170000,cachedInputTokens:70001});
  for (const [id,seq,target,remote] of [[1,1,1,'a'],[2,1,1,'b'],[3,3,3,'c'],[4,3,3,'c'],[5,3,6,'d']]) {
    db.prepare("INSERT INTO outbox VALUES (?,?,'message.reply','SENT',?,?,?,'lark',300)").run(id,seq,300+id,remote,
      JSON.stringify({message_id:'msg'+target,content:{type:'markdown',text:'|a|b|\n|---|---|\n|1|2|'}}));
  }
  db.exec("INSERT INTO outbox VALUES(6,2,'message.reply','UNCERTAIN',NULL,NULL,NULL,'lark',400)");
  const hits = await check(db,agent);
  for (const key of ['duplicate','sentMissing','tablePreference']) assert.deepEqual(hits(key),[1]);
  for (const key of ['uncertain','chase']) assert.deepEqual(hits(key),[2]);
  assert.deepEqual(hits('unanswered'),[]);
  assert.deepEqual(hits('bots'),[3]);
  assert.deepEqual(hits('stale'),[4]);
  assert.deepEqual(hits('scope'),[5]);
  assert.deepEqual(hits('tokens'),[6]);
  assert.deepEqual(hits('slow'),[6]);
});

test('runtime failures map batches, skip non-message events and do not expose summaries', async (t) => {
  const {db,agent} = fixture(t);
  db.exec('ALTER TABLE activities ADD COLUMN summary');
  const turn = db.prepare("INSERT INTO activities VALUES (?, 'agent.turn_completed', ?, ?, ?, ?, ?)");
  for (const [id,seq,status,reason] of [
    [11,2,'failed','usage limit private-error'],[12,3,'failed','429: limit'],[13,4,'completed',''],
    [14,5,'failed','socket timed out'],[15,null,'failed','SIGINT'],[16,6,'failed','unauthorized'],
  ]) turn.run(id,seq,status,id*10,JSON.stringify({runtime:'pi',inboundSeqs:id===11?[1,2,7]:[]}),reason);
  db.exec("INSERT INTO activities VALUES (17,'agent.fallback',6,'FAILED',175,'{}','private-error'),"
    + "(18,'agent.loop_stopped',5,'CANCELLED',180,'{}',NULL)");
  db.close();
  const data = await qualityReader({start:0,end:1000})(agent,1);
  const hits = (key) => data.rows.filter((r) => matchesRule(r,key)).map((r) => r.seq);
  assert.deepEqual(hits('routerFailure'),[6,5,3,2,1]);
  assert.deepEqual(hits('quota'),[2,1]);
  assert.deepEqual(hits('rateLimit'),[3]);
  assert.deepEqual(hits('failureRun'),[6,3]);
  assert.deepEqual(hits('timeout'),[5]);
  assert.deepEqual(hits('interrupted'),[]);
  assert.deepEqual(hits('loopStopped'),[5]);
  assert.deepEqual(hits('authFailure'),[6]);
  assert.deepEqual(hits('fallbackFailed'),[6]);
  assert.equal(data.coverage.routerUnlinked,1);
  assert.equal(data.turns[0].failed,5);
  assert.doesNotMatch(JSON.stringify(data),/private-error/);
  assert.ok(data.audit.every((r) => matchesRule(r,'audit') && !matchesRule(r,'all') && !hits('all').includes(r.seq)));
});

test('Worker errors use the active round, keeping a successful report distinct from a failed exit', async (t) => {
  const {db,agent} = fixture(t);
  db.exec(`
    CREATE TABLE tasks(id,round,status);
    INSERT INTO tasks VALUES ('t1',3,'failed'),('t2',1,'waiting'),('t3',1,'running');
    CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    INSERT INTO task_rounds VALUES ('t1',1,1,100,200,'done'),('t1',2,2,201,300,'blocked'),
      ('t1',3,3,301,600,'failed'),('t2',1,4,100,NULL,NULL),('t3',1,5,100,NULL,NULL),
      ('t4',1,6,100,200,'done');
    CREATE TABLE task_inputs(id,task_id,seq,role,created_at_ms);
    INSERT INTO task_inputs VALUES (1,'t1',1,'owner',100),(2,'t2',1,'owner',200),(3,'t1',1,'owner',300);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    INSERT INTO task_reports VALUES(1,'t1',1,'done',190),(2,'t4',1,'done',190);
    INSERT INTO task_report_deliveries VALUES(1,1,'reply_message'),(2,2,'reply_message');
    INSERT INTO outbox VALUES(1,3,'message.reply','SENT',1800010),(2,4,'message.reply','UNCERTAIN',NULL);
    INSERT INTO activities VALUES
      (10,'task.turn_completed',NULL,'failed',199,'{"task":"t1","error":"exit SIGINT"}'),
      (11,'task.turn_completed',NULL,'failed',305,'{"task":"t1"}'),
      (12,'task.turn_completed',NULL,'failed',306,'{"task":"t1"}'),
      (13,'task.turn_completed',NULL,'failed',307,'{"task":"t1"}'),
      (14,'task.runtime_switched',NULL,NULL,311,'{"task":"t1","round":3}'),
      (15,'task.runtime_switched',NULL,NULL,315,'{"task":"t1","round":3}');
  `);
  db.close();
  const data = await qualityReader({start:0,end:8000000})(agent,1);
  const hits = (key) => data.rows.filter((r) => matchesRule(r,key)).map((r) => r.seq);
  assert.deepEqual(hits('workerFailure'),[3,1]);
  for (const k of ['reopened','restarts','switches','roundFailed','failureRun']) assert.deepEqual(hits(k),[3]);
  for (const k of ['handoffs','interrupted','finalSlow']) assert.deepEqual(hits(k),[1]);
  assert.deepEqual(hits('reportUncertain'),[6]);
  assert.deepEqual(hits('blocked'),[2]);
  assert.deepEqual(hits('runningLong'),[5]);
});

test('tool failures and empty results use tool status, same-input compaction requires a marker', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  let n = 0;
  const tool = (seq,toolName,error,output) => {
    const info = {runtime:'pi',toolId:'t'+ ++n,toolName};
    add(seq,'agent.tool_called','RUNNING',{...info,input:'{"query":"private-query"}'});
    add(seq,'agent.tool_completed',error?'FAILED':'COMPLETED',{...info,error,output});
  };
  tool(1,'openviking_search','OpenViking rejected the input');
  tool(2,'openviking_remember','Permission denied');
  tool(2,'openviking_list','OpenViking is temporarily unavailable');
  tool(3,'bash','Command timed out after 30 seconds');
  tool(4,'bash','You have used your own tools 6 times in this turn');
  tool(8,'bash','deadline exceeded');
  tool(5,'openviking_find',null,'No matching context found.');
  tool(5,'openviking_find',null,'Found 0 item(s)');
  tool(6,'bash',null,'ok');
  tool(6,'bash',null,'ok');
  add(6,'agent.context_compacted',null,{runtime:'pi'});
  tool(6,'bash',null,'ok');
  tool(5,'bash',null,'ok');
  add(null,'agent.context_compacted',null,{runtime:'pi'});
  tool(5,'bash',null,'ok');
  tool(8,'reply_message','Delivery blocked: a newer input');
  const hits = await check(db,agent);
  assert.deepEqual(hits('toolFailure'),[8,4,3,2,1]);
  for (const k of ['searchArgs','toolArgs']) assert.deepEqual(hits(k),[1]);
  for (const k of ['writeFailed','readFailed','toolDenied','toolUnavailable']) assert.deepEqual(hits(k),[2]);
  assert.deepEqual(hits('toolTimeout'),[8,3]);
  assert.deepEqual(hits('toolBudget'),[4]);
  assert.deepEqual(hits('searchEmpty'),[5]);
  assert.deepEqual(hits('compactRepeat'),[6,5]);
});

test('OV transport and HTTP failures remain visible separately from tool timeouts', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  const errors = [
    [1,'(network): bad port'], [2,'(HTTP 503): UNAVAILABLE'], [3,'(HTTP 429)'],
    [4,'(network): ETIMEDOUT'], [5,'(HTTP 408)'], [6,'(HTTP 400): INVALID_ARGUMENT'], [8,'(HTTP 401)'],
  ];
  for (const [seq,message] of errors) {
    const info = {runtime:'pi',toolId:'t'+seq,toolName:'openviking_remember'};
    add(seq,'agent.tool_called','RUNNING',info);
    add(seq,'agent.tool_completed','FAILED',{...info,error:`OpenViking request failed ${message}`});
  }
  const hits = await check(db,agent);
  assert.deepEqual(hits('toolUnavailable'),[3,2,1]);
  assert.deepEqual(hits('toolTimeout'),[5,4]);
  assert.deepEqual(hits('toolArgs'),[6]);
  assert.deepEqual(hits('toolDenied'),[8]);
  assert.deepEqual(hits('writeFailed'),[8,6,5,4,3,2,1]);
});

test('OV failures are classified by status or network cause, never by the server wording after it', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  const keywords = '(HTTP 400): INVALID_ARGUMENT: Keyword search is not supported by the configured vector backend, '
    + 'or full-text indexing is not enabled for the content field. For semantic matches use openviking_find. '
    + 'For exact text matches use openviking_search with search_type="grep".';
  const errors = [
    [1,'openviking_search',keywords],
    [2,'openviking_find','(HTTP 500): INTERNAL: value must be a string'],
    [3,'openviking_find','(HTTP 503): UNAVAILABLE: Storage backend unavailable: operation timed out: read'],
    [4,'openviking_find','(HTTP 504)'],
    [5,'openviking_read','(HTTP 503): UNAVAILABLE: Storage backend unavailable: permission denied'],
    [6,'openviking_read','(HTTP 403): PERMISSION_DENIED: Access to viking://user/other is denied'],
    [8,'openviking_search','(HTTP 422)'],
  ];
  for (const [seq,tool,message] of errors) {
    const info = {runtime:'pi',toolId:'t'+seq,toolName:tool};
    add(seq,'agent.tool_called','RUNNING',info);
    add(seq,'agent.tool_completed','FAILED',{...info,error:`OpenViking request failed ${message}`});
  }
  const hits = await check(db,agent);
  assert.deepEqual(hits('toolFailure'),[8,6,5,4,3,2,1]);
  assert.deepEqual(hits('toolArgs'),[8]);
  assert.deepEqual(hits('searchArgs'),[8]);
  assert.deepEqual(hits('toolDenied'),[6]);
  assert.deepEqual(hits('toolTimeout'),[4]);
  assert.deepEqual(hits('toolUnavailable'),[5,3,2]);
});

test('consecutive empty grep and glob searches trigger searchEmpty', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  for (const [id,output] of [
    ['g1','No grep matches found under viking://~/.'],
    ['g2','No files matched "*.yaml" under viking://~/.'],
  ]) {
    const info = {runtime:'pi',toolId:id,toolName:'openviking_search'};
    add(1,'agent.tool_called','RUNNING',info);
    add(1,'agent.tool_completed','COMPLETED',{...info,output});
  }
  const hits = await check(db,agent);
  assert.deepEqual(hits('searchEmpty'),[1]);
});

test('first response excludes daemon notices and reactions, feedback requires a direct address', async (t) => {
  const {db,agent} = fixture(t);
  db.exec(`
    ALTER TABLE connector_events ADD COLUMN message_id;
    UPDATE connector_events SET message_id='msg'||seq,content='你理解错了，完全没用，我自己来';
    ALTER TABLE connector_events ADD COLUMN sender_id;
    ALTER TABLE connector_events ADD COLUMN scope_key;
    UPDATE connector_events SET chat_type='p2p',sender_id='u',scope_key='dm' WHERE seq IN (1,3);
    ALTER TABLE outbox ADD COLUMN caller;
    ALTER TABLE outbox ADD COLUMN payload_json;
    ALTER TABLE outbox ADD COLUMN connector;
    INSERT INTO outbox VALUES
      (1,1,'message.send','SENT',20,'daemon','{"message_id":"msg1"}','lark'),
      (2,1,'message.react','SENT',30,'agent','{"message_id":"msg1"}','lark'),
      (3,2,'message.reply','SENT',120010,'agent','{"message_id":"msg1"}','lark'),
      (4,2,'message.reply','SENT',120019,'agent','{"message_id":"msg2"}','lark'),
      (5,2,'message.reply','SENT',220019,'agent','{"message_id":"msg2"}','lark');
  `);
  const hits = await check(db,agent);
  for (const k of ['correction','complaint','takeover']) assert.deepEqual(hits(k),[3,1]);
  assert.deepEqual(hits('firstSlow'),[1]);
  assert.deepEqual(hits('repeatCorrection'),[3]);
});

test('Router token checks accept normalized scopes and audited legacy records only', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  const counts = {inputTokens:120000,cachedInputTokens:20000};
  for (const [seq,runtime] of [[1,'codex'],[2,'traex'],[3,'claude'],[4,'qoder'],[5,'dsh']]) {
    add(seq,'agent.turn_completed','completed',{runtime,...counts});
  }
  add(6,'agent.turn_completed','completed',{runtime:'new',inputScope:'turn',...counts,inboundSeqs:[1,6]});
  add(8,'agent.turn_completed','completed',{runtime:'pi',inputScope:'unknown',...counts});
  add(8,'agent.turn_completed','completed',{runtime:'codex',inputTokens:120000});
  add(8,'agent.turn_completed','completed',{runtime:'codex',...counts,cachedInputTokens:20001});
  add(8,'agent.turn_completed','completed',{runtime:'new',...counts});
  add(8,'agent.turn_completed','completed',{runtime:'deerflow',...counts});
  add(8,'task.turn_completed','completed',{runtime:'pi',...counts});
  add(8,'agent.turn_completed','failed',{runtime:'pi',...counts});
  db.close();
  const data = await qualityReader({start:0,end:1000000})(agent,1);
  assert.ok(!data.unavailable.includes('tokens'));
  const hits = data.rows.filter(r => r.flags.tokens).map(r => r.flags.tokens);
  assert.deepEqual(hits.map(v => [v.runtime,v.scope]),[
    ['new','turn'],['dsh','turn'],['qoder','turn'],['claude','turn'],['traex','lastCall'],['codex','lastCall'],
  ]);
  assert.equal(hits[0].batch,2);
  assert.equal(hits[0].fresh,100000);
  assert.deepEqual(data.turns.find(s => s.runtime === 'deerflow').tokenChecks,{eligible:1,lastCall:0,turn:0});
  assert.deepEqual(data.turns.find(s => s.runtime === 'codex').tokenChecks,{eligible:3,lastCall:2,turn:0});
});

test('incomplete or inconsistent token snapshots yield unavailable rather than zero hits', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  for (const cachedInputTokens of [null,undefined,-1,150001,0.5,'0']) {
    add(1,'agent.turn_completed','completed',{runtime:'pi',inputTokens:150000,cachedInputTokens});
  }
  add(1,'agent.turn_completed','completed',{runtime:'unknown',inputTokens:150000,cachedInputTokens:0});
  add(7,'agent.turn_completed','completed',{runtime:'pi',inputTokens:150000,cachedInputTokens:0});
  db.close();
  const data = await qualityReader({start:0,end:1000000})(agent,1);
  assert.ok(data.unavailable.includes('tokens'));
  assert.ok(!data.rows.some(r => r.flags.tokens));
});

test('feedback uses recorded recipients before legacy text and shows gaps in address coverage', async t => {
  const {db,agent} = fixture(t);
  db.exec("UPDATE connector_events SET content='你是听不懂吗？'");
  const receipt = db.prepare("UPDATE activities SET detail_json=? WHERE kind='message.received' AND inbound_seq=?");
  for (const [seq,mention,replyToBot] of [[1,'me',false],[2,'other',false],[3,'mixed',false],[4,null,true]]) {
    receipt.run(JSON.stringify({address:{mention,replyToBot}}),seq);
  }
  const add = activities(db);
  add(2,'agent.turn_started',null,{input:'[chat=a event=event2 mention=me]'});
  add(5,'agent.turn_started',null,{input:'[chat=a event=event5 mention=other] body mention=me'});
  add(6,'agent.turn_started',null,{input:'[chat=a event=event6 mention=me]'});
  const data = await qualityReader({start:1,end:100000})(agent,1);
  assert.deepEqual(data.coverage.address,{recorded:4,legacy:2,unknown:1});
  assert.deepEqual(data.rows.filter(r=>r.flags.complaint).map(r=>[r.seq,r.addressSource]),
    [[6,'legacy'],[4,'recorded'],[1,'recorded']]);
});

test('timer validation uses rejected fields, never echoed arguments or unrelated tools', async (t) => {
  const {db,agent} = fixture(t);
  const fail = (seq,error,toolName='mcp__personal_agent__create_timer') =>
    add(seq,'agent.tool_completed','FAILED',{toolId:String(seq),toolName,error});
  const add = activities(db);
  fail(1,'delivery must be {mode:"owner"} or {mode:"chat", source, chat_id}');
  fail(2,'schedule.interval_ms must be a positive integer');
  fail(3,'Validation failed for tool "create_timer":\n  - delivery.mode: missing\n  - schedule.days[0]: invalid');
  fail(4,'run_at has an invalid format');
  fail(5,'mode is required');
  fail(6,'Invalid arguments\nReceived arguments:\ndelivery.mode: private-query');
  fail(8,'mode is required','reply_message');
  const hits = await check(db,agent);
  assert.deepEqual(hits('timerSchedule'),[4,3,2]);
  assert.deepEqual(hits('timerDelivery'),[5,3,1]);
  assert.deepEqual(hits('toolArgs'),[6,5,4,3,2,1]);
});

test('message query output limits require an explicit CLI signal', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  const fail = (seq,toolName,error) => add(seq,'agent.tool_completed','FAILED',{toolId:String(seq),toolName,error});
  fail(1,'list_chat_messages','lark-cli list chat messages returned invalid JSON');
  fail(2,'search_messages','lark-cli search messages exceeded the output limit. Retry with a smaller limit.');
  fail(3,'list_thread_messages','lark-cli list thread messages exceeded the output limit.');
  fail(4,'reply_message','lark-cli list chat messages returned invalid JSON');
  fail(5,'search_messages','Invalid arguments: malformed JSON');
  const hits = await check(db,agent);
  assert.deepEqual(hits('queryLimit'),[3,2]);
  assert.deepEqual(hits('queryJson'),[1]);
});

test('compact failures follow the called operation across steering and require provider evidence', async (t) => {
  const {db,agent} = fixture(t);
  const add = activities(db);
  function fail(seq, name, action, error) {
    const info = {toolName:'mcp__personal_agent__'+name,toolId:name+seq,runtime:'codex'};
    const input = {action,query:'private-query'};
    add(seq,'agent.tool_called','RUNNING',{...info,input:seq%2 ? JSON.stringify(input) : input});
    add(8,'agent.tool_completed','FAILED',{...info,error});
  }
  fail(1,'timer','create','a once schedule needs run_at');
  fail(2,'timer','create','weekly schedule needs day_of_week or days');
  fail(3,'timer','create','timezone is invalid');
  fail(4,'timer','create','delivery.mode must be "owner" or "chat"');
  fail(5,'timer','finish','delivery.mode is required');
  fail(6,'timer','list','timezone is invalid');
  add(8,'agent.tool_completed','FAILED',{toolName:'timer',toolId:'orphan',error:'schedule.type is required'});
  fail(1,'messages','search','lark-cli search messages exceeded the output limit.');
  fail(2,'messages','thread','lark-cli list thread messages returned invalid JSON');
  fail(3,'messages','chat','lark-cli list chat messages exceeded the output limit.');
  fail(4,'messages','search','lark-cli list chat messages returned invalid JSON');
  fail(5,'messages','thread','lark-cli list chats returned invalid JSON');
  add(6,'agent.tool_completed','FAILED',{toolName:'messages',toolId:'result',error:'lark-cli search messages returned invalid JSON'});
  const hits = await check(db,agent);
  assert.deepEqual(hits('timerSchedule'),[3,2,1]);
  assert.deepEqual(hits('timerDelivery'),[4]);
  assert.deepEqual(hits('queryLimit'),[3,1]);
  assert.deepEqual(hits('queryJson'),[6,2]);
});

test('withdrawn replies retain the recorded outcome and require provider evidence', async (t) => {
  const {db,agent} = fixture(t);
  db.exec('ALTER TABLE outbox ADD COLUMN connector; ALTER TABLE outbox ADD COLUMN last_error; ALTER TABLE outbox ADD COLUMN created_at_ms');
  const row = db.prepare('INSERT INTO outbox VALUES (?,?,?, ?,NULL,?,?,300)');
  const legacy = 'lark-cli send attachment failed: uploading file: private-query {"ok":false,"error":{"code":230011}}';
  const rejected = 'Lark rejected the reply (230011): the original message was withdrawn.';
  row.run(1,1,'message.reply','UNCERTAIN','lark',legacy);
  row.run(2,2,'message.reply','FAILED','lark',rejected);
  row.run(3,3,'message.reply','FAILED','lark',legacy.replace('230011','400,"message":"230011"'));
  row.run(4,4,'message.send','FAILED','lark',rejected);
  row.run(5,5,'message.reply','SENT','lark',legacy);
  row.run(6,6,'message.reply','FAILED','other',rejected);
  const hits = await check(db,agent);
  assert.deepEqual(hits('withdrawnReply'),[2,1]);
  assert.deepEqual(hits('uncertain'),[1]);
});

test('unfinished reports are detected on the daemon schema without the optional legacy ready flag', async t => {
  const { db, agent } = fixture(t);
  new TaskManager({ db, config: {}, inbox: { db }, executor: {} });
  const columns = db.prepare('PRAGMA table_info(task_report_deliveries)').all().map(row => row.name);
  assert.ok(!columns.includes('ready'));
  for (const seq of [1,2,3,4]) {
    db.prepare("INSERT INTO task_rounds(task_id, round, origin_seq, opened_at_ms, ended_at_ms, outcome) VALUES (?,1,?,100,120,'done')").run('t'+seq,seq);
    db.prepare("INSERT INTO task_reports(id,task_id,round,state,structured,created_at_ms) VALUES (?,?,1,'done',1,120)").run(seq,'t'+seq);
  }
  db.exec(`INSERT INTO task_report_deliveries(report_id,inbox_id,created_at_ms,settled_at_ms,settled_by) VALUES
    (1,1,120,200,'unrelayed'), (2,2,120,200,'stay_silent'), (3,3,120,NULL,NULL), (4,NULL,120,NULL,NULL)`);
  db.close();
  const data = await qualityReader({start:0,end:1_000_000})(agent, 1);
  assert.ok(!data.unavailable.includes('unrelayed'));
  assert.deepEqual(data.rows.filter(r => r.flags.unrelayed).map(r => r.seq), [4,3,1]);
});

test('only explicitly independent assignments are exempt from duplicate routing signals', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_inputs(id,seq,task_id,role,created_at_ms,handed_back_at_ms);
    CREATE TABLE tasks(id,origin_seq,work_key);
    INSERT INTO tasks VALUES ('a',1,'schedule'),('b',1,'cost'),('c',1,'risks'),
      ('x',2,'first'),('y',2,NULL),('z',2,'third');
    INSERT INTO task_inputs SELECT rowid,origin_seq,id,'owner',100+rowid,NULL FROM tasks;`);
  db.close();
  const data = await qualityReader({start:0,end:10000})(agent,1);
  for (const rule of ['multi','handoffs']) {
    assert.deepEqual(data.rows.filter(r => r.flags[rule]).map(r => r.seq), [2]);
  }
});

test('separates first reply, confirmed report and completion of every item without inferring missing stages', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    CREATE TABLE task_report_parts(report_id,part,total,outbox_id);
    ALTER TABLE outbox ADD COLUMN created_at_ms;
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done'),('b',1,1,130,450,'done'),('c',1,2,160,500,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',410),(2,'b',1,'done',440),(3,'c',1,'done',490);
    INSERT INTO task_report_deliveries VALUES (1,2,'reply_message'),(2,3,'reply_message'),(3,NULL,NULL);
    INSERT INTO outbox VALUES (1,1,'message.reply','SENT',130,120),
      (2,1,'message.reply','SENT',610,510),(3,1,'message.reply','SENT',810,710),
      (4,2,'message.reply','UNCERTAIN',NULL,550);
    ALTER TABLE connector_events ADD COLUMN conv_key DEFAULT 'room';
    ALTER TABLE outbox ADD COLUMN caller DEFAULT 'agent';
    ALTER TABLE outbox ADD COLUMN conv_key DEFAULT 'room';
    INSERT INTO task_report_parts VALUES (3,1,2,4);
    INSERT INTO activities VALUES (9,'task.turn_started',NULL,NULL,210,'{"task":"a","round":1}');`);
  db.close();
  const data = await qualityReader({start:0,end:10000})(agent,1);
  assert.deepEqual(data.latency.queue,{ count:1,p50:100,p95:100 });
  assert.deepEqual(data.latency.execution,{ count:1,p50:200,p95:200 });
  assert.deepEqual(data.latency.firstReply,{ count:1,p50:120,p95:120 });
  assert.deepEqual(data.latency.firstResult,{ count:1,p50:600,p95:600 });
  assert.deepEqual(data.latency.complete,{ count:1,p50:800,p95:800 });
  assert.equal(data.latency.requests,2);
  assert.equal(data.latency.transport.p95,100);
  assert.ok(data.rows.find(row => row.seq === 2).flags.reportUncertain);
});

test('first reply latency and slow alerts use the same substantive reply after acknowledgements', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    INSERT INTO task_rounds VALUES ('a',1,1,110,NULL,NULL),('b',1,2,120,NULL,NULL);
    CREATE TABLE cognition_journal(dedupe_key TEXT UNIQUE,detail_json);
    INSERT INTO cognition_journal VALUES ('outbox:1','{"interim":true,"acknowledgement":true}'),
      ('outbox:2','{"interim":true,"acknowledgement":true}'),('outbox:3','{"interim":true}');
    ALTER TABLE connector_events ADD COLUMN message_id;
    ALTER TABLE connector_events ADD COLUMN conv_key DEFAULT 'room';
    UPDATE connector_events SET message_id='msg'||seq;
    ALTER TABLE outbox ADD COLUMN caller DEFAULT 'agent';
    ALTER TABLE outbox ADD COLUMN connector DEFAULT 'lark';
    ALTER TABLE outbox ADD COLUMN conv_key DEFAULT 'room';
    ALTER TABLE outbox ADD COLUMN payload_json;
    INSERT INTO outbox(id,inbound_seq,action,status,sent_at_ms,payload_json) VALUES
      (1,1,'message.reply','SENT',150,'{"message_id":"msg1"}'),
      (2,2,'message.reply','SENT',150020,NULL),
      (3,2,'message.reply','SENT',180010,'{"message_id":"msg1"}'),
      (4,2,'message.react','SENT',170,NULL);
    INSERT INTO outbox(id,inbound_seq,action,status,sent_at_ms,caller,payload_json)
      VALUES (5,3,'message.reply','SENT',130,'receipt','{"message_id":"msg3"}');
    INSERT INTO cognition_journal VALUES ('outbox:6','{"acknowledgement":true}');
    INSERT INTO outbox(id,inbound_seq,action,status,sent_at_ms,payload_json)
      VALUES (6,4,'message.reply','SENT',140,'{"message_id":"msg4"}');
    UPDATE decisions SET outcome='missing' WHERE seq IN (3,4);`);
  db.close();
  const data = await qualityReader({start:0,end:200000})(agent,1);
  assert.deepEqual(data.latency.firstReply,{count:1,p50:180000,p95:180000});
  assert.deepEqual(data.rows.filter(row => row.flags.firstSlow).map(row => [row.seq,row.flags.firstSlow]),
    [[1,{outbox:3,seconds:180}]]);
  assert.ok(!data.rows.some(row => [3,4].includes(row.seq) && row.flags.sentMissing));
  assert.equal(data.latency.firstResult.count,0);
  assert.equal(data.latency.complete.count,0);
});

test('missing delivery evidence cannot turn an owner notice or an unknown outcome into completion', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done'),('b',1,1,110,420,'done'),('c',1,2,130,430,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',410),(2,'b',1,'done',410),(3,'c',1,'done',420);
    INSERT INTO task_report_deliveries VALUES (1,1,'reply_message'),(2,2,'notify_owner'),(3,3,NULL);
    INSERT INTO outbox VALUES (1,1,'message.reply','SENT',610),(2,1,'message.send','SENT',630),
      (3,2,'message.reply','SENT',680);`);
  const read = async () => (await qualityReader({start:0,end:10000})(agent,1)).latency;
  const latency = await read();
  assert.deepEqual(latency.firstResult,{count:1,p50:600,p95:600});
  assert.deepEqual(latency.complete,{count:0,p50:null,p95:null});
  for (const change of [
    `CREATE TABLE cognition_journal(dedupe_key TEXT UNIQUE,detail_json);
     INSERT INTO cognition_journal VALUES ('outbox:1','{"reportPart":{"index":2,"total":2}}')`,
    'DROP TABLE cognition_journal; ALTER TABLE task_report_deliveries DROP COLUMN settled_by',
    'ALTER TABLE outbox DROP COLUMN sent_at_ms','ALTER TABLE outbox RENAME TO archived_outbox']) {
    db.exec(change);
    const historical = await read();
    assert.equal(historical.firstResult.count,0,change);
    assert.equal(historical.complete.count,0,change);
  }
});

test('a later receipt does not complete a round with another outstanding report', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',250),(2,'a',1,'done',410);
    INSERT INTO task_report_deliveries VALUES (1,NULL,NULL),(2,2,'reply_message');
    INSERT INTO outbox VALUES (2,1,'message.reply','SENT',610);`);
  db.close();
  const data = await qualityReader({start:0,end:10000})(agent,1);
  assert.equal(data.latency.firstResult.count,1);
  assert.deepEqual(data.latency.complete,{count:0,p50:null,p95:null});
  const cells = [];
  function h(tag, attrs, ...children) {
    if (tag === 'td') cells.push(children[0]);
    return { tag, ...attrs, setAttribute() {}, addEventListener() {}, append() {}, replaceChildren() {} };
  }
  qualityView({ h, data, pageHead:() => null, reviewSelectionHref:() => '#', time:String,
    duration:ms => ms+' ms', query:new URLSearchParams(), range:1 });
  assert.ok(cells.includes('600 ms'));
  assert.ok(cells.includes('—'));

  // A history entry from an older version can lack a latency stage altogether.
  const { complete, ...partial } = data.latency;
  assert.equal(complete.count, 0);
  cells.length = 0;
  qualityView({ h, data:{ ...data, latency:partial }, pageHead:() => null, reviewSelectionHref:() => '#', time:String,
    duration:ms => ms+' ms', query:new URLSearchParams(), range:1 });
  assert.ok(cells.includes('600 ms'));
  assert.deepEqual(cells.slice(-3), ['—', '—', '—']);
});

test('the last part alone cannot confirm a result when an earlier receipt is missing', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    CREATE TABLE task_report_parts(report_id,part,total,outbox_id,destination);
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done'),('b',1,2,120,420,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',410),(2,'b',1,'done',410);
    INSERT INTO task_report_deliveries VALUES (1,2,'reply_message'),(2,4,'reply_message');
    INSERT INTO task_report_parts VALUES (1,1,2,1,'A'),(1,2,2,2,'A'),(2,1,2,3,'B'),(2,2,2,4,'B');
    INSERT INTO outbox VALUES (2,1,'message.reply','SENT',610),(3,2,'message.reply','SENT',550),(4,2,'message.reply','SENT',700);`);
  const data = await qualityReader({start:0,end:10000})(agent,1);
  assert.deepEqual(data.latency.complete,{count:1,p50:680,p95:680});
  assert.equal(data.latency.firstResult.count,1);
  async function incomplete(change,uncertain=false) {
    db.exec(change);
    const historical = await qualityReader({start:0,end:10000})(agent,1);
    assert.equal(historical.latency.complete.count,0,change);
    assert.equal(historical.latency.firstResult.count,0,change);
    assert.equal(historical.rows.some(r => r.seq === 2 && r.flags.reportUncertain),uncertain,change);
  }
  await incomplete("ALTER TABLE outbox ADD COLUMN caller DEFAULT 'agent'; UPDATE outbox SET caller='receipt' WHERE id=3");
  await incomplete(`UPDATE outbox SET caller='agent' WHERE id=3;
    CREATE TABLE cognition_journal(dedupe_key TEXT UNIQUE,detail_json);
    INSERT INTO cognition_journal VALUES ('outbox:3','{"acknowledgement":true}')`);
  await incomplete(`UPDATE cognition_journal SET detail_json='{"notify":"owner"}'`);
  await incomplete("DROP TABLE cognition_journal; UPDATE outbox SET status='UNCERTAIN',caller='receipt' WHERE id=3");
  await incomplete("UPDATE outbox SET caller='agent' WHERE id=3",true);
  await incomplete("UPDATE outbox SET status='SENT',sent_at_ms=NULL WHERE id=3");
  await incomplete("UPDATE outbox SET sent_at_ms=550 WHERE id=3; ALTER TABLE task_report_parts DROP COLUMN destination");
  await incomplete("ALTER TABLE task_report_parts DROP COLUMN report_id");
});

test('late delivery of an earlier result controls completion even when the newer result was sent first', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',250),(2,'a',1,'done',410);
    INSERT INTO task_report_deliveries VALUES (1,1,'reply_message'),(2,2,'reply_message');
    INSERT INTO outbox VALUES (1,1,'message.reply','SENT',1900010),(2,1,'message.reply','SENT',610);`);
  db.close();
  const data = await qualityReader({start:0,end:2000000})(agent,1);
  assert.equal(data.latency.firstResult.p50,600);
  assert.equal(data.latency.complete.p50,1900000);
  assert.ok(data.rows.find(row => row.seq === 1)?.flags.finalSlow);
});

test('one outbox receipt or inconsistent destinations cannot prove a multipart delivery', async t => {
  const { db, agent } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    CREATE TABLE task_report_parts(report_id,part,total,outbox_id,destination);
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done'),('b',1,2,130,430,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',410),(2,'b',1,'done',420);
    INSERT INTO task_report_deliveries VALUES (1,1,'reply_message'),(2,3,'reply_message');
    INSERT INTO task_report_parts VALUES (1,1,2,1,'A'),(1,2,2,1,'A'),(2,1,2,2,'B'),(2,2,2,3,'C');
    INSERT INTO outbox VALUES (1,1,'message.reply','SENT',610),(2,2,'message.reply','SENT',630),
      (3,2,'message.reply','SENT',680);`);
  db.close();
  const data = await qualityReader({start:0,end:10000})(agent,1);
  assert.equal(data.latency.complete.count,0);
  assert.equal(data.latency.firstResult.count,0);
});

test('a lone numbered receipt and a gap filled with a fractional part are not complete results', async t => {
  const { agent, db } = fixture(t);
  db.exec(`CREATE TABLE task_rounds(task_id,round,origin_seq,opened_at_ms,ended_at_ms,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id,settled_by);
    CREATE TABLE task_report_parts(report_id,part,total,outbox_id,destination);
    INSERT INTO task_rounds VALUES ('a',1,1,110,420,'done'),('b',1,2,130,430,'done');
    INSERT INTO task_reports VALUES (1,'a',1,'done',410),(2,'b',1,'done',420);
    INSERT INTO task_report_deliveries VALUES (1,1,'reply_message'),(2,4,'reply_message');
    INSERT INTO task_report_parts VALUES (1,1,1,1,'A'),(2,1,3,2,'B'),(2,1.5,3,3,'B'),(2,3,3,4,'B');
    INSERT INTO outbox VALUES (1,1,'message.reply','SENT',610),(2,2,'message.reply','SENT',630),
      (3,2,'message.reply','SENT',680),(4,2,'message.reply','SENT',700);`);
  db.close();
  const data = await qualityReader({start:0,end:10000})(agent,1);
  assert.equal(data.latency.complete.count,0);
  assert.equal(data.latency.firstResult.count,0);
});
