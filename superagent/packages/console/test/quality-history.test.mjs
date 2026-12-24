// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createConsoleClient } from '../console/client.js';
import { contextGroups } from '../console/quality-context.js';
import { historySamples, matchingGoal, messageNumber, originalDates, savedForMessage } from '../console/quality-history.js';
import { callReceipts, factLabel, eventMessages, eventSummary, featuredFeedback, messageHref, processLanes, feedbackSummary, latestResponse, recordedProgress } from '../console/quality-history-timeline.js';
import { t as translate } from '../console/i18n.js';
import { historyHref, returnTaskHref, switchRange, withTask } from '../console/quality-range.js';
import { withDatabase } from '../src/console/instance.mjs';
import { prepareHistory } from '../src/console/history-source.mjs';
import { localTimeline } from '../src/console/history-timeline.mjs';
import { fitHistoryInput, historyInputTokens, materialTokens } from '../src/console/history-budget.mjs';
import { historyEstimate, historyFormat, studyHistory } from '../src/console/history-model.mjs';
import { createConsoleServer } from '../src/console/server.mjs';
import { arkEndpoint, arkJudge, inferStep } from '../src/console/history-ark.mjs';
import { maskText } from '../src/console/history-text.mjs';
import { arkSession } from '../console/quality-settings.js';
import { browserStorage } from '../console/storage.js';
import { formatInboundLine } from '../../daemon/src/runtime-input.mjs';

// Cross-topic follow-ups, a quoted card, a neighbouring input which is NOT
// the actual reply target, and multiple assignments of the same message.
const start=1, end=9000, ep='ep-test-history';
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'history-'));
  const dataDir=join(root,'index');
  mkdirSync(dataDir);
  const file=join(dataDir,'superagent.sqlite3');
  const db=new DatabaseSync(file);
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true});});
  db.exec(`
    CREATE TABLE connector_events(seq INTEGER PRIMARY KEY,kind,event_id,connector_instance,chat_type,sender_type,
      thread_id,received_at_ms,chat_id,create_time_ms,content,mentions_json,message_type,tenant_key,sender_id,
      message_id,scope_key,parent_id,conv_key,root_id);
    CREATE TABLE activities(id INTEGER PRIMARY KEY,kind,inbound_seq,status,occurred_at_ms,recorded_at_ms,detail_json,summary);
    CREATE TABLE decisions(seq,outcome,decided_at_ms,event_id,connector_instance,covered_by);
    CREATE TABLE outbox(id,inbound_seq,action,status,sent_at_ms,created_at_ms,updated_at_ms,payload_json,connector,chat_id,conv_key,remote_message_id);
    CREATE TABLE task_inputs(id INTEGER PRIMARY KEY,task_id,seq,role,created_at_ms,handed_back_at_ms,round,seen_at_ms);
    CREATE TABLE task_rounds(task_id,round,origin_seq,outcome,opened_at_ms,ended_at_ms);
    CREATE TABLE task_reports(id,task_id,round,state,summary,draft,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id);
  `);
  const put=db.prepare(`INSERT INTO connector_events VALUES (?,'message.created',?,?,?,?,
    ?,?,?,?,?,'[]','text','tenant',?,?,?, ?,?,NULL)`);
  function message(seq,at,text,{thread='red',chat='room',sender='author',kind='user',connector='lark',parent=null,privateChat=false}={}) {
    put.run(seq,'evt'+seq,connector,privateChat?'p2p':'group',kind,thread,at,chat,at-1,text,sender,'msg'+seq,'scope-'+thread,parent,'conv-'+thread);
  }
  const activity=(id,kind,seq,at,detail,status=null,summary='',recorded=at)=>
    db.prepare('INSERT INTO activities VALUES(?,?,?,?,?,?,?,?)').run(id,kind,seq,status,at,recorded,JSON.stringify(detail),summary);
  const line=(n,text,thread='red',extra='')=>
    '[chat=room thread='+thread+' source=lark chat_type=group message_id=msg'+n+' event=evt'+n+' from=Alice'+extra+'] '+text;
  const input=(n,body)=>({inboundSeqs:[n],input:line(n,body,'red',' mention=me')});
  message(1,100,'Please write a guide. https://example.test/private');
  message(2,200,'Add an external link',{sender:'peer',thread:'blue'});
  message(3,230,'Run an unrelated test');
  message(4,490,'Rewrite the guide for the SDK');
  message(5,580,'Make it shorter',{thread:'green',parent:'out-reply'});
  message(6,600,'Stop working on it');
  message(7,630,'not a human confirmation',{kind:'bot'});
  message(8,50,'private_message',{chat:'private',privateChat:true});
  message(9,80,'elsewhere',{chat:'room-b',connector:'channel-b'});
  message(10,520,'password: do_not_send');
  message(11,700,'Did we forget this?',{thread:'lone'});
  message(12,800,'later_reply');
  message(13,10,'Previous group discussion');
  db.exec(`
    UPDATE connector_events SET mentions_json='[{"name":"Alice"}]' WHERE seq=1;
    INSERT INTO decisions VALUES (1,'delivered',292,'evt1','lark',NULL),(3,'silent',339,'evt3','lark',NULL);
    INSERT INTO task_inputs VALUES
     (1,'t1',1,'owner',165,NULL,1,168),(2,'t1',2,'owner',211,NULL,1,222),
     (3,'t1',3,'owner',333,NULL,2,335),(4,'t2',1,'owner',380,404,3,381),
     (5,'t3',1,'owner',435,NULL,4,436),(6,'t4',8,'owner',80,NULL,1,81),
     (7,'t4',5,'owner',585,NULL,1,586);
    INSERT INTO task_rounds VALUES
     ('t1',1,1,'done',165,291),('t1',2,3,'done',333,344),('t2',3,1,'handed_back',380,405),
     ('t3',4,1,'done',435,470),('t4',1,8,'done',80,650);
    INSERT INTO task_reports VALUES
     (1,'t1',1,'done','The draft was sent','hidden_draft',285),
     (2,'t1',2,'done','unrelated_round','hidden_draft',340),
     (3,'t2',3,'dropped','belongs elsewhere',NULL,405),
     (4,'t4',1,'done','private_report',NULL,649);
    INSERT INTO task_report_deliveries VALUES(1,10);
    INSERT INTO outbox VALUES
     (10,8,'message.reply','SENT',310,300,310,
      '{"message_id":"msg1","content":{"type":"card","card":{"header":{"title":{"content":"Guide"}},"body":{"elements":[{"tag":"markdown","content":"The card body includes a link","value":{"text":"hidden_payload"}}]}}}}',
      'lark','room','other','out-reply'),
     (11,1,'message.reply','SENT',515,514,515,'{"message_id":"msg4","content":{"text":"Correction delivered"}}','lark','room','conv-red','out-fix'),
     (12,1,'message.reply','SENT',517,516,517,'{"message_id":"msg9","content":{"text":"outside_chat"}}','channel-b','room-b','conv-red','outside'),
     (13,1,'message.reply','UNCERTAIN',NULL,450,475,'{"message_id":"msg1","content":{"text":"unsent_draft"}}','lark','room','conv-red','unsure');
  `);
  activity(1,'agent.turn_started',1,111,input(1,'Original request\n[daemon context message_id=msg1: recent]\n'+
    '- 2026-01-01T10:10Z from=Alice message_id=msg13: Visible discussion\n'+
    '- 2026-01-01T10:11Z from=Alice message_id=msg8: cross_chat_context\n'+
    '[daemon preferences msg=msg1: preferences]\n<memory>hidden_memory</memory>'));
  const tool=(n,task,role='owner')=>({toolName:'task_route',toolId:'call'+n,
    input:JSON.stringify({trigger_ids:['evt1'],role,task_id:task,additional:'tool_secret'})});
  activity(2,'agent.tool_called',1,160,tool(1,'t1'));
  activity(3,'agent.tool_completed',1,170,{toolName:'task_route',toolId:'call1',output:'raw_output'},'COMPLETED');
  activity(4,'task.turn_started',1,180,{task:'t1',round:1},null,'t1 Write a guide');
  activity(5,'task.tool_called',1,230,{task:'t1',toolName:'read_file',round:1});
  activity(6,'task.tool_completed',1,231,{task:'t1',toolName:'read_file',round:1},'COMPLETED');
  activity(7,'agent.steered',null,293,{inboundSeqs:[],input:
    '[task report] task=t1 round=1 state=done title="Draft"\norigin: chat=room thread=red msg=msg1 event=evt1\nsummary:\n| Wrote a draft\n| hidden_note'});
  activity(8,'agent.tool_called',3,355,tool(2,'t2','context'));
  activity(9,'agent.tool_completed',3,365,{toolName:'task_route',toolId:'call2',output:'sensitive_error'},'FAILED');
  activity(10,'agent.tool_called',3,370,tool(3,'t2'));
  activity(11,'task.handed_back',1,404,{task:'t2',round:3},null,'t2 handed back 1: Different goal');
  activity(12,'agent.turn_started',null,411,{inboundSeqs:[],input:
    '[task handback] task=t2 title="other" reason="Different goal"\n'+line(1,'Original request')});
  activity(13,'agent.tool_called',null,430,tool(4,'t3'));
  activity(14,'agent.turn_started',4,500,{inboundSeqs:[4,8],input:
    line(4,'Please fix the old guide','red',' owner=1 reply_to=me quote=Prior_answer')+'\n'+
    '[daemon tasks] near this input: t1 [done 2m ago] "Guide title" · t4 [active] "private_task"\n'+
    '[daemon context msg=msg4: recent]\n- 2026-01-01T10:12Z from=me: The initial mistake\n'+
    line(8,'private_header')});
  activity(15,'agent.turn_started',11,710,{inboundSeqs:[11],input:'[chat=room truncated…'});
  const agent={id:'demo',dataDir};
  const plan=(seqs=[1],other={})=>withDatabase(agent,r=>prepareHistory(r,{seqs,start,end,...other}));
  return {root,file,agent,db,plan,message,activity,line,tool};
}

test('the rule shortlist and independent spot checks do not promote previous verdicts to goals',()=>{
  const sample=(seq,flags={},extra={})=>({seq,flags,chatType:'group',received:seq,...extra});
  const rows=[sample(1,{redispatch:true}),sample(2,{complaint:true}),sample(3,{returned:true}),
    sample(4,{tokens:true}),sample(5,{}, {controlFor:1}),sample(6,{complaint:true},{chatType:'p2p'}), sample(8,{}, {chatType:'doc_comment'})];
  const {matches,audit}=historySamples({rows,audit:[sample(7)]});
  assert.deepEqual(matches.map(m=>m.seq),[1,6,2,3,4]);
  assert.deepEqual(audit.map(m=>m.seq),[7,5]);
  assert.equal(switchRange(30,new URLSearchParams('view=history&seq=1&wide=1&run=x&goal=1')),'#/task-history?days=30');
});

test('message links round trip a task selection, review or activity, never a redirect or a screening conclusion',()=>{
  const query=href=>new URLSearchParams(href.split('?')[1]);
  const run='01234567-0000-1234-5678-9abcdef01234';
  const message='#/router-review?chat=chat&connector=lark&message=22&at=123';
  for (const selection of [
    {seq:10,focus:'I3162',origin:22,evidence:22},
    {seq:22,preview:1,focus:'M10',origin:10},
    {seq:22,worker:'t1597',round:3,evidence:22},
    {run,goal:1,focus:'A294925',origin:21},
    {seq:22,focus:'Ft45-3',origin:22},
  ]) {
    const original=historyHref(30,selection);
    const link=withTask(message,original+'&rule=complaint&issue=bad&key=not-a-key');
    assert.doesNotMatch(link,/complaint|not-a-key|issue/);
    assert.equal(returnTaskHref(query(link)),original);
    assert.equal(returnTaskHref(query(withTask('#/router-review/seq/22',original))),original);
    assert.equal(switchRange(7,query(original),true),historyHref(7,selection));
    assert.equal(query(link).get('message'),'22');
  }
  assert.equal(withTask(message,null),message);
  assert.equal(returnTaskHref(query(message+'&task=https://untrusted.invalid/')),null);
  assert.equal(returnTaskHref(query(message+'&task=seq%3D1%26days%3D2')),null);
  assert.equal(returnTaskHref(query(message+'&task=seq%3D1%26focus%3Dmalformed')),historyHref(7,{seq:1}));
});

test('a Worker round is never applied to a multi-message or unrelated selection',()=>{
  for (const params of ['seq=1&worker=other&round=1','seq=1&worker=t2&round=-1','seq=1,2&worker=t2&round=2',
    'seq=1&run=01234567-0000-1234-5678-9abcdef01234&worker=t2&round=3']) {
    assert.doesNotMatch(switchRange(7,new URLSearchParams('view=history&'+params)),/worker|round/);
  }
});

test('each candidate is counted in only one evidence category',()=>{
  const messages=[{seq:1,seed:true},{seq:2,seed:true,via:'worker'},{seq:3},{seq:4,via:'quote'},
    {seq:5,via:'reply'},{seq:6,via:'worker'},{seq:7,via:'origin'}].map(m=>({type:'message',...m}));
  assert.deepEqual(contextGroups(messages).map(g=>[g.key,g.count]),
    [['seed',2],['dialogue',1],['worker',1],['reference',2],['origin',1]]);
});

test('search by follow-up message opens its goal even if the review started in another group',()=>{
  const item={seqs:[1,3],goals:[{name:'API',main:[1,220]},{name:'Website',main:[2,22]}]};
  for (const term of ['#22','22','website']) assert.equal(matchingGoal(item,term),1);
  for (const term of ['#3','api','']) assert.equal(matchingGoal(item,term),0);
  assert.equal(matchingGoal(item,'#9'),-1);
});

test('timeline summaries separate retained input, task ownership and the actual reply target',()=>{
  const byId=new Map([['A51',{type:'tool',tool:'task_create',activity:51}]]);
  const input={type:'input',seqs:[8,9],retained:[9],clipped:true};
  assert.equal(eventSummary(input,byId).detail,translate('保留了 {0}/{1} 条正文',1,2));
  assert.equal(eventSummary({...input,retained:[]},byId).status,translate('仅有消息编号'));
  const assignment={type:'assign',decisionActivity:51,seqs:[8,9]};
  assert.equal(eventSummary(assignment,byId).status,translate('新建任务'));
  assert.equal(eventSummary({...assignment,type:'context'},byId).status,translate('仅供参考'));
  assert.equal(eventSummary({...assignment,decisionActivity:52},byId).status,translate('派发任务'));
  const reply={type:'send',state:'UNCERTAIN',target:20,seqs:[8,9]};
  assert.equal(eventSummary(reply,byId).detail,translate('回复对象 #{0}',20));
  byId.set('M20',{type:'message',seq:20,actor:'u47'});
  assert.equal(eventSummary(reply,byId).detail,translate('回复 {0}',translate('成员 {0}',47))+' · #20');
  assert.equal(eventSummary(reply,byId).status,translate('结果不确定'));
  assert.equal(eventSummary({...reply,target:undefined},byId).detail,undefined);
  assert.equal(eventSummary({...reply,state:'FAILED'},byId).tone,'bad');
  assert.equal(eventSummary({type:'report',state:'needs_user'},byId).status,translate('需要用户补充'));
  assert.equal(eventSummary({type:'blocked',state:'stale_decision'},byId).status,translate('收到新消息，需要重新判断'));
  assert.equal(eventSummary({type:'workerTool',state:'RUNNING'},byId).status,translate('发起调用'));
});

test('timeline links and timings require an unambiguous match to the recorded call',()=>{
  const call={type:'tool',tool:'reply_message',activity:45,at:200,seqs:[1]};
  const byId=new Map([['A45',call],['A46',{...call,activity:46,at:201}]]);
  const result={type:'result',tool:call.tool,state:'COMPLETED',call:45,at:222};
  assert.equal(eventSummary(result,byId).detail,translate('耗时 {0} 毫秒',22));
  assert.equal(eventSummary(result,byId).status,translate('调用成功'));
  assert.equal(eventSummary({...result,state:'FAILED'},byId).status,translate('调用失败'));
  for (const override of [{at:199},{call:undefined},{call:47},{tool:'task_create'}]) {
    assert.equal(eventSummary({...result,...override},byId).detail,undefined);
  }
  const sent={type:'send',id:'S1',decisionActivity:45,seqs:[1]};
  const retry={...sent,id:'S2',decisionActivity:46};
  const receipts=callReceipts([call,result,sent,retry,{...sent,background:true},{...retry,id:'S3'}]);
  assert.equal(receipts.get(45),sent);
  assert.equal(receipts.get(46),null);
});

test('a task node links every visible input to its own thread, without guessing decisions or pulling in a hidden message',()=>{
  const message=(seq,thread)=>({type:'message',seq,source:{chat:'group'+seq,connector:'lark',thread,at:seq*10}});
  const a=message(1,'alpha'), b=message(2,null), visible=new Map([['M1',a],['M2',b]]);
  const pick=(scope,channel,focus)=>[scope.chat,scope.view,scope.thread,focus.seq,focus.at];
  const links=eventMessages(visible,{type:'assign',seqs:[1,2,2,99]});
  assert.deepEqual(links.map(m=>messageHref(pick,m)),[['group1','thread','alpha',1,10],['group2','main',null,2,20]]);
  assert.deepEqual(eventMessages(visible,b),[b]);
  assert.deepEqual(eventMessages(visible,{type:'report',seqs:[99]}),[]);
});

test('task history preserves the compact operation through the return and drops arbitrary arguments', t=>{
  const f=fixture(t);
  const labels=['新建任务','转入已有任务','交给 Worker 作参考','叫停任务','任务操作'];
  const actions=['create','route','route','stop','tool_secret'];
  for (const [i,action] of actions.entries()) {
    const tool={toolName:'mcp__personal_agent__task',toolId:'compact'+i};
    const input={action,task_id:'t1',role:i===2?'context':'owner',reason:'tool_secret'};
    f.activity(30+i*2,'agent.tool_called',1,120+i*2,{...tool,input:JSON.stringify(input)});
    f.activity(31+i*2,'agent.tool_completed',1,121+i*2,tool,'COMPLETED');
  }
  const worker={task:'t1',round:1,toolName:'messages',toolId:'search'};
  f.activity(50,'task.tool_called',1,232,{...worker,input:{action:'search',query:'tool_secret'}});
  f.activity(51,'task.tool_completed',1,233,worker,'COMPLETED');
  const {rows}=localTimeline(f.plan());
  const byId=new Map(rows.map(row=>[row.id,row]));
  for (const [i,label] of labels.entries()) {
    for (const id of [30+i*2,31+i*2]) {
      const row=byId.get('A'+id);
      assert.equal(row.tool,'task');
      assert.equal(eventSummary(row,byId).title,'Router · '+translate(label));
    }
  }
  for (const id of ['A50','A51']) {
    assert.equal(eventSummary(byId.get(id),byId).title,'Worker · '+translate('搜索消息'));
  }
  assert.doesNotMatch(JSON.stringify(rows),/tool_secret/);
});

test('join by target, report and Worker round, keep retries, separate parallel activity and old owners',t=>{
  const f=fixture(t),plan=f.plan(),local=localTimeline(plan);
  const main=local.rows.filter(e=>!e.background);
  assert.deepEqual(main.filter(e=>e.type==='assign').map(e=>[e.task,e.round]),[['t1',1],['t2',3],['t3',4]]);
  assert.equal(main.filter(e=>e.outbox===10 && e.type==='send').length,1);
  assert.ok(main.find(e=>e.id==='S10').body);
  assert.match(main.find(e=>e.id==='S10').text,/card body/);
  assert.equal(main.find(e=>e.id==='S10').report,1);
  assert.equal(main.find(e=>e.id==='A4').text,'Write a guide');
  assert.equal(main.find(e=>e.id==='A5').tool,'read_file');
  assert.equal(main.find(e=>e.id==='A9').state,'FAILED');
  assert.deepEqual(main.find(e=>e.id==='A10').seqs,[1]);
  assert.equal(main.find(e=>e.id==='H4').text,'Different goal');
  assert.equal(main.find(e=>e.id==='S13').state,'UNCERTAIN');
  assert.doesNotMatch(JSON.stringify(main),/unrelated_round|Correction delivered|unsent_draft/);
  assert.doesNotMatch(JSON.stringify(plan),/private_message|hidden_payload|do_not_send|hidden_draft|outside_chat|tool_secret/);
  assert.deepEqual(local.rows.map(e=>e.at),local.rows.map(e=>e.at).sort((a,b)=>a-b));
  assert.equal(new Set(local.rows.map(e=>e.id)).size,local.rows.length);
  const anchor=plan.messages.find(m=>m.seed);
  assert.ok(anchor.peers.includes(2));
  assert.notEqual(anchor.actor,plan.messages.find(m=>m.seq===2).actor);
  const quoted=localTimeline(f.plan([5]));
  assert.deepEqual(quoted.rows.find(r=>r.seq===5).refs,[1,2]);
  assert.equal(quoted.rows.find(r=>r.id==='S10').background,true);
  assert.equal(quoted.rows.find(r=>r.id==='S10').association,'related');
  assert.ok(quoted.gaps.some(g=>g.need==='scope'));
  assert.doesNotMatch(JSON.stringify(quoted),/private_report|hidden_payload/);
  const controls=localTimeline(f.plan([3]));
  assert.equal(controls.rows.some(r=>!r.background && r.id==='A10'),false);
  f.db.exec("UPDATE task_inputs SET handed_back_at_ms=245 WHERE id=1");
  const early=localTimeline(f.plan([1])).rows.filter(r=>!r.background);
  assert.ok(early.find(e=>e.id==='H1'));
  assert.ok(!early.some(e=>e.id==='R1'));
});

test('cross-group reading is explicit, tenant collisions cannot grant outbox access and no reply stays unknown',t=>{
  const {db,plan}=fixture(t);
  assert.deepEqual(plan([8]).messages.map(m=>m.seq),[8]);
  assert.throws(()=>plan([8,1]),{code:'history_scope'});
  assert.equal(plan([10]).messages.find(m=>m.seq===10).text,'password: [REDACTED]');
  assert.throws(()=>plan([1],{start:200}),{code:'history_scope'});
  assert.equal(plan([1]).messages.some(m=>m.seq===9),false);
  assert.equal(plan([1,9]).groups.length,2);
  const lone=localTimeline(plan([11]));
  assert.ok(lone.gaps.some(g=>g.need==='input'));
  assert.ok(lone.gaps.some(g=>g.need==='response'));
  assert.deepEqual(lone.main,[11]);
  assert.ok(!lone.rows.some(r=>r.choice));
  db.exec("UPDATE connector_events SET tenant_key='different' WHERE seq=2");
  assert.throws(()=>plan([1,2]),{code:'history_scope'});
  assert.ok(!plan().events.some(e=>e.id==='S10'));
  db.exec('DROP TABLE task_inputs; DROP TABLE decisions; DROP TABLE activities; DROP TABLE outbox');
  assert.ok(localTimeline(plan()).gaps.some(g=>g.need==='tasks'));
});

const requestStep=(id,kind='request')=>({id,kind,change:'Relevant instruction'});
const group=(steps,needs=[])=>({goals:[{name:'Publish the guide',steps,needs}],unrelated:[]});
const statement=(text,...evidence)=>({text,evidence});
const vote=(input,action=input.action)=>({
  verdict:'reasonable',expected:'Use the original requirement',reason:'Related to the request',
  evidence:[action,...input.records.at(-1).inputs.slice(0,1)],
});
function simulate(input) {
  if (input.dialogue) return group([requestStep(input.seeds[0])]);
  if (input.proposals) {
    const steps=[requestStep(input.seeds[0])];
    const peer=input.records.find(m=>m.text==='Add an external link');
    if (peer) steps.push(requestStep(peer.id,'add'));
    return group(steps);
  }
  if (input.action) return vote(input);
  if (input.goal) {
    const message=input.goal.steps[0].id;
    const receipt=input.records.find(r=>r.type==='send' && r.state==='SENT' && !input.background.includes(r.id));
    if (!receipt) return {status:'insufficient',outcome:statement('No evidence of a reply',message)};
    return {status:'sent',outcome:statement('Sent without independent confirmation',message,receipt.id)};
  }
  assert.fail('unexpected request');
}

test('a saved task can reopen its original request outside the filter and keep in-range amendments in place',()=>{
  const window={start:800,end:1000},study={start:100,end:950};
  assert.deepEqual(originalDates(study,window,300),study);
  assert.equal(originalDates(study,window,800),undefined);
  assert.equal(originalDates(study,window,900),undefined);
  assert.equal(originalDates(undefined,window,300),undefined);
});

test('message lookup reopens the exact saved goal, including a later requirement',()=>{
  const item={seqs:[12],goals:[{main:[12,23]},{main:[12,42]}]};
  assert.equal(messageNumber(' #42 '),42);
  for (const invalid of ['0','-1','2,3','12e3','##1','t22','9999999999999999']) assert.equal(messageNumber(invalid),null);
  assert.deepEqual(savedForMessage([item],42),{item,index:1});
  assert.equal(savedForMessage([item],2),undefined);
  assert.equal(savedForMessage([item],14),undefined);
  assert.equal(savedForMessage([{seqs:[42],goals:[]}],42).index,0);
  assert.equal(recordedProgress([{type:'send',state:'SENT'}]),translate('已发送回复，是否完成待核实'));
  assert.equal(recordedProgress([{type:'send',state:'SENT',background:true}]),translate('尚未核实任务结果'));
});

test('one message reaches another group only through a shared Worker round, then the model checks relevance',async t=>{
  const {db,message,plan}=fixture(t);
  db.exec("UPDATE connector_events SET chat_id='second' WHERE seq IN (2,3)");
  message(88,204,'Unrelated from other group',{chat:'second',thread:'blue',sender:'peer'});
  const p=plan();
  assert.deepEqual(p.groups.map(g=>g.chat),['room','second']);
  assert.deepEqual(p.messages.filter(m=>m.room===2).map(m=>m.seq),[2]);
  assert.ok(!p.messages.some(m=>m.seq===8));
  const {goals:[g]}=await studyHistory(p,{infer:async(_,input)=>({tokens:1,raw:simulate(input)})});
  assert.deepEqual(g.main,[1,2]);
  assert.equal(g.assessment.status,'sent');
  const rows=g.rows.filter(r=>!r.background);
  for (const mode of ['person','room']) {
    const {lanes,bands}=processLanes(rows,mode);
    assert.equal(lanes[0].id,'agent');
    assert.equal(lanes.filter(l=>l.kind==='person').length,2);
    assert.ok(lanes.some(l=>l.id==='worker-t1'));
    assert.deepEqual(bands.flatMap(b=>[...b.events.values()]),rows);
    assert.ok(bands.some(b=>b.events.get(lanes[0])?.type==='assign'));
  }
  db.exec("UPDATE connector_events SET tenant_key='elsewhere' WHERE seq=2");
  assert.equal(plan().groups.length,1);
});

test('participant and conversation columns keep distinct starts for messages handled in one batch',()=>{
  const rows=[
    {type:'message',seq:2,actor:'u1',room:1,thread:3,at:20},
    {type:'message',seq:3,actor:'u2',room:1,thread:3,at:30},
    {type:'input',id:'A1',at:31,seqs:[2,3]},
    {type:'work',task:'t2',at:32,seqs:[2,3]},
    {type:'runtime',task:'t2',at:33,seqs:[2]},
    {type:'message',seq:4,actor:'u2',room:1,thread:3,at:34},
  ];
  const {lanes,bands}=processLanes(rows);
  assert.deepEqual(lanes.map(l=>l.kind),['agent','person','person','worker']);
  assert.deepEqual(bands.map(b=>[...b.events.values()]),[rows.slice(0,4),rows.slice(4)]);
  assert.deepEqual(bands[0].cells.map(c=>c.span),[2,2,1,1]);
  assert.deepEqual(processLanes(rows,'room').lanes.map(l=>l.kind),['agent','person','worker']);
});

test('role columns keep batched messages and parallel Worker events in their original order',()=>{
  const rows=[
    {type:'message',id:'M2',seq:2,actor:'u1',at:20},
    {type:'message',id:'M3',seq:3,actor:'u2',at:30},
    {type:'input',id:'A1',at:31,seqs:[2,3]},
    {type:'work',id:'A2',task:'t2',at:32,seqs:[2]},
    {type:'work',id:'A3',task:'t3',at:33,seqs:[3]},
    {type:'report',id:'R4',task:'t2',at:34,seqs:[2]},
    {type:'message',id:'M4',seq:4,actor:'u2',at:35},
  ];
  const {lanes,bands}=processLanes(rows,'role');
  assert.deepEqual(lanes.map(l=>l.kind),['agent','person','worker']);
  assert.deepEqual(bands.map(b=>[...b.events.values()]),[
    [rows[0]],rows.slice(1,4),[rows[4]],rows.slice(5),
  ]);
  assert.equal(processLanes(rows,'person').lanes.length,5);
});

test('same-second dispatch and Worker start align below the previous reply in all column layouts',()=>{
  const t=new Date(2026,11,8,11,34,4).getTime();
  const msg={id:'M1',type:'message',at:t-1,seq:1,actor:'u1'};
  const reply={id:'S2',type:'send',at:t+216,seqs:[1]};
  const assign={id:'I3',type:'assign',at:t+288,seqs:[1],task:'t1'};
  const work={id:'A4',type:'work',at:t+293,seqs:[1],task:'t1'};
  const follow={id:'M5',type:'message',at:t+1000,seq:5,actor:'u1'};
  for (const mode of ['role','person','room']) {
    const {bands}=processLanes([work,reply,assign,follow,msg],mode);
    assert.deepEqual(bands.map(b=>[...b.events.values()]),[[msg],[reply],[assign,work],[follow]]);
    assert.deepEqual(bands[2].cells.map(c=>c.event),[assign,work]);
  }
});

test('a shared dispatch cannot place a later reply above work or a user correction in another lane',()=>{
  const day=new Date(2026,11,9).getTime();
  const rows=[
    {id:'M1',type:'message',actor:'u1',seq:1,at:day-331},
    {id:'A2',type:'input',seqs:[1],at:day-210},
    {id:'I3',type:'assign',seqs:[1],task:'t1',at:day-193},
    {id:'V3',type:'seen',seqs:[1],task:'t1',at:day-183},
    {id:'A4',type:'work',seqs:[1],task:'t1',at:day-183},
    {id:'M5',type:'message',actor:'u2',seq:5,at:day-81},
    {id:'R6',type:'report',seqs:[1,5],task:'t1',at:day-5},
    {id:'S7',type:'send',seqs:[1,5],decisionAt:day-100,at:day-1},
    {id:'S8',type:'send',seqs:[1,5],at:day+1},
  ];
  const mixed=Object.freeze([rows[8],rows[0],rows[2],rows[1],rows[7],...rows.slice(3,7)]);
  for (const mode of ['role','person','room']) {
    const {lanes,bands}=processLanes(mixed,mode);
    assert.deepEqual(bands.flatMap(b=>[...b.events.values()]),rows);
    assert.notEqual(bands.at(-1).day,bands.at(-2).day);
    assert.deepEqual(bands.map(b=>b.events.size),[2,2,2,2,1]);
    // Each event starts in the correct open column. Spanning cells cannot
    // cross midnight or cover a later card in the same column.
    const free=lanes.map(()=>0);
    for (const [i,band] of bands.entries()) {
      assert.deepEqual(band.cells.map(c=>c.lane),lanes.filter((_,col)=>free[col]===i));
      assert.equal(band.cells.filter(c=>c.event).length,band.events.size);
      for (const {lane,span} of band.cells) {
        assert.equal(bands[i+span-1].day,band.day);
        free[lanes.indexOf(lane)]=i+span;
      }
    }
    assert.ok(free.every(end=>end===bands.length));
  }
});

test('direct messages include only the same person and conversation',t=>{
  const {plan,message}=fixture(t);
  const direct={chat:'private',privateChat:true};
  message(50,145,'A follow-up',direct);
  message(51,146,'Someone else',{...direct,sender:'peer'});
  message(52,147,'Separate conversation',{...direct,thread:'other'});
  assert.deepEqual(plan([8]).messages.map(m=>m.seq),[8,50]);
});

test('the local summary follows a quoted send across threads without inferring user sentiment',t=>{
  const {plan,message}=fixture(t);
  message(15,615,'Automated reaction',{parent:'out-reply',kind:'bot'});
  const {rows,main}=localTimeline(plan());
  const followUp=latestResponse(rows);
  assert.equal(followUp.seq,5);
  assert.equal(followUp.background,true);
  assert.deepEqual(main,[1]);
  assert.equal(latestResponse(rows.filter(e=>e.id!=='S10')),undefined);
});

test('the outcome quote leads the summary without reordering history or inferring sentiment',()=>{
  const byId=new Map([['M1','request'],['M2','feedback'],['M3','takeover']].map(([id,kind])=>[id,{id,change:{kind}}]));
  const feedback=[{id:'M1',tone:'neutral'},{id:'M2',tone:'negative'},{id:'M3',tone:'neutral'}];
  const summary={outcome:{evidence:['M1','M3']},feedback};
  assert.deepEqual(featuredFeedback(summary,byId).map(v=>v.id),['M3','M2','M1']);
  assert.deepEqual(feedback.map(v=>v.id),['M1','M2','M3']);
  const fallback=featuredFeedback({...summary,feedback:[]},byId);
  assert.deepEqual(fallback,[{id:'M3',reason:translate('用户补做')}]);
  byId.get('M3').background=true;
  assert.deepEqual(featuredFeedback({...summary,feedback:[]},byId),[]);
});

test('feedback cites goal participants independently of the outcome, preserving mixed reactions',async t=>{
  const {plan}=fixture(t);
  const analyze=(seqs,signals)=>studyHistory(plan(seqs),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group(i.seeds.map((id,index)=>requestStep(id,['request','feedback','accept'][index]))),tokens:1};
    if (!i.goal) return {raw:simulate(i),tokens:1};
    const ids=i.goal.steps.map(s=>s.id);
    const sent=i.records.findLast(r=>r.type==='send' && r.state==='SENT' && !i.background.includes(r.id));
    return {raw:{status:ids.length>2?'accepted':'sent',outcome:statement('Delivered',sent.id,ids.at(-1)),feedback:signals(ids,i)},tokens:1};
  }});
  const signal=(id,tone='negative')=>({id,tone,reason:'Explicit feedback'});
  const {goals:[goal]}=await analyze([1,4,6],ids=>[signal(ids[2],'positive'),signal(ids[1])]);
  assert.equal(goal.assessment.status,'accepted');
  assert.deepEqual(goal.assessment.feedback.map(s=>s.id),['M4','M6']);
  assert.equal(feedbackSummary(goal.assessment.feedback),translate('有肯定，也有不满'));
  assert.equal(feedbackSummary([]),translate('未见明确表态'));
  assert.equal(feedbackSummary(undefined),translate('未评估'));
  await assert.rejects(analyze([1,7],ids=>[signal(ids[1])]),/invalid_assessment/);
  await assert.rejects(analyze([1],(_,i)=>[signal(i.background[0])]),/invalid_assessment/);
  await assert.rejects(analyze([1],ids=>[signal(ids[0]),signal(ids[0])]),/invalid_assessment/);
});

test('a sent card with only a title cannot establish a usable delivery',async t=>{
  const {db,plan}=fixture(t);
  const payload={message_id:'msg1',content:{type:'card',card:{header:{title:{content:'Guide'}}}}};
  db.prepare('UPDATE outbox SET payload_json=? WHERE id=10').run(JSON.stringify(payload));
  const {goals:[goal]}=await studyHistory(plan(),{infer:async(_,i)=>({raw:simulate(i),tokens:1})});
  assert.equal(goal.rows.find(row=>row.id==='S10').body,false);
  assert.equal(goal.assessment.status,'insufficient');
});

test('a closing message is a candidate, not a predetermined correction by the user',async t=>{
  const {plan,message}=fixture(t);
  message(60,720,'验收通过，已上线');
  const {goals:[g]}=await studyHistory(plan(),{infer:async(prompt,i)=>{
    if (i.proposals) {
      const signoff=i.records.find(r=>r.text==='验收通过，已上线');
      assert.equal(i.followups[0].after,signoff.id);
      assert.doesNotMatch(prompt,/末条说用户亲自修正|选 takeover/);
      return {raw:group([requestStep(i.seeds[0]),requestStep(signoff.id,'accept')]),tokens:1};
    }
    if (!i.goal) return {raw:simulate(i),tokens:1};
    assert.ok(i.statusOptions.includes('accepted'));
    return {raw:{status:'accepted',outcome:statement('验收通过',i.milestones.sent[0],i.milestones.accept)},tokens:1};
  }});
  assert.equal(g.assessment.status,'accepted');
  assert.deepEqual(g.assessment.outcome.evidence,['S10','M60']);
});

test('feedback preserves the last effective decision until requirements or acceptance change',async t=>{
  const {plan,message}=fixture(t);
  message(60,720,'验收通过');
  message(61,730,'排版很漂亮',{sender:'peer'});
  message(62,740,'需要重新核对');
  const run=async kinds=>{
    let options;
    const {goals:[g]}=await studyHistory(plan([1,60,61,62].slice(0,kinds.length)),{infer:async(_,i)=>{
      if (i.seeds) return {raw:group(i.seeds.map((id,k)=>requestStep(id,kinds[k]))),tokens:1};
      if (!i.goal) return {raw:simulate(i),tokens:1};
      options=i.statusOptions;
      return {raw:{status:'accepted',outcome:statement('Confirmed',i.records.find(r=>r.type==='send').id,
        i.goal.steps[1].id)},tokens:1};
    }});
    return {options,status:g.assessment.status};
  };
  const accepted=['request','accept','feedback'];
  assert.equal((await run(accepted)).status,'accepted');
  for (const kind of ['revoke','change','add','withdraw','stop','resume','conflict']) {
    const {options,status}=await run([...accepted,kind]);
    assert.ok(!options.includes('accepted'),kind);
    assert.equal(status,'insufficient',kind);
  }
  assert.deepEqual((await run(['request','conflict','feedback'])).options,['insufficient']);
  assert.deepEqual((await run(['request','takeover','feedback'])).options,['unmet','insufficient']);
});

test('a user finishing an omitted requirement must cite both the earlier assistant promise and the correction',async t=>{
  const {plan,message,db}=fixture(t);
  db.prepare('UPDATE outbox SET payload_json=? WHERE id=10').run(JSON.stringify({
    message_id:'msg1',content:{text:'I will include the public link in the guide.'},
  }));
  message(60,720,'Merged after I fixed the link myself.',{sender:'reviewer'});
  const run=(status,skip)=>studyHistory(plan([1,60]),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group([requestStep(i.seeds[0]),requestStep(i.seeds[1],'takeover')]),tokens:1};
    if (!i.goal) return {raw:simulate(i),tokens:1};
    const [request,fix]=i.goal.steps;
    assert.equal(i.milestones.takeover,fix.id);
    assert.deepEqual(historyFormat(i).schema.properties.status.enum,['unmet','insufficient']);
    const refs=[request.id];
    if (skip!=='promise') refs.push(...i.milestones.sent);
    if (skip!=='correction') refs.push(fix.id);
    return {raw:{status,outcome:statement('The reviewer fixed it',...refs)},tokens:1};
  }});
  assert.equal((await run('unmet')).goals[0].assessment.status,'unmet');
  for (const skip of ['promise','correction']) {
    assert.equal((await run('unmet',skip)).goals[0].assessment.status,'insufficient');
  }
  for (const status of ['sent','accepted']) {
    assert.equal((await run(status)).goals[0].assessment.status,'insufficient');
  }
});

test('a system notice or a later assistant reply cannot establish an earlier promise',async t=>{
  const {plan,message,db}=fixture(t);
  message(60,720,'I had to finish it myself.');
  db.exec(`
    ALTER TABLE outbox ADD COLUMN caller;
    UPDATE outbox SET caller='daemon',payload_json='{"message_id":"msg1","content":{"text":"Service notice"}}' WHERE id=10;
    INSERT INTO outbox VALUES(14,1,'message.reply','SENT',800,780,800,
      '{"message_id":"msg1","content":{"text":"I will check."}}','lark','room','conv-red','out-ack','agent');
  `);
  const {goals:[goal]}=await studyHistory(plan([1,60]),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group([requestStep(i.seeds[0]),requestStep(i.seeds[1],'takeover')]),tokens:1};
    if (!i.goal) return {raw:simulate(i),tokens:1};
    assert.deepEqual(i.statusOptions,['insufficient']);
    const notice=i.records.find(r=>r.role==='daemon');
    assert.equal(notice.text,'Service notice');
    assert.ok(!i.milestones.sent.includes(notice.id));
    return {raw:{status:'unmet',outcome:statement('Unsupported claim',notice.id,i.milestones.takeover)},tokens:1};
  }});
  assert.equal(goal.assessment.status,'insufficient');
  assert.ok(!goal.checks.some(c=>c.id==='S10'));
  assert.match(factLabel(goal.rows.find(r=>r.id==='S10')),new RegExp(translate('系统通知')));
});

test('progress is retrospective evidence even before a Router receipt and does not end execution',async t=>{
  const {plan,db}=fixture(t);
  db.exec(`
    INSERT INTO task_reports VALUES(5,'t1',1,'progress','Reviewing the document',NULL,190);
    INSERT INTO outbox VALUES(14,1,'message.reply','SENT',196,195,196,
      '{"message_id":"msg1","content":{"text":"I will check."}}','lark','room','conv-red','out-ack');
  `);
  const run=async end=>{
    let reply,options;
    const {goals:[g]}=await studyHistory(plan([1],{end}),{infer:async(prompt,i)=>{
      if (i.action && i.records.at(-1).type==='send') {
        reply=i;
        assert.match(prompt,/不能.*Router 已/);
      }
      if (!i.goal) return {raw:simulate(i),tokens:1};
      options=i.statusOptions;
      const work=i.records.find(r=>r.type==='work');
      return {raw:{status:'ongoing',outcome:statement('Working on it',work.id)},tokens:1};
    }});
    return {reply,options,status:g.assessment.status};
  };
  assert.equal((await run(190)).status,'ongoing');
  const {reply,options,status}=await run(200);
  assert.ok(options.includes('ongoing'));
  assert.equal(status,'ongoing');
  const progress=reply.records.find(r=>r.type==='report' && r.state==='progress');
  assert.equal(progress.text,'Reviewing the document');
  assert.ok(!reply.confirmedRead.includes(progress.id));
  for (const state of ['done','failed','dropped','blocked','needs_user']) {
    db.prepare("UPDATE task_reports SET state=? WHERE id=5").run(state);
    assert.ok(!(await run(200)).options.includes('ongoing'),state);
  }
});

test('a report-only input changes the Router evidence only once it is recorded',async t=>{
  const {plan,db,activity}=fixture(t);
  const run=async()=>{
    let reply,final;
    const {goals:[goal]}=await studyHistory(plan([1],{end:320}),{infer:async(_,i)=>{
      if (i.action && i.records.at(-1).type==='send') reply=i;
      if (i.goal) final=i;
      return {raw:simulate(i),tokens:1};
    }});
    return {reply,final,goal};
  };
  const report=p=>p.records.find(r=>r.type==='report' && r.state==='done');
  const receipt=p=>p.records.find(r=>r.type==='reportSeen');
  const withPrompt=await run();
  const event=receipt(withPrompt.reply);
  assert.equal(event.via,'input');
  assert.equal(event.report,report(withPrompt.reply).id);
  assert.deepEqual(report(withPrompt.reply).routerEvidence,[event.id]);
  assert.ok(!withPrompt.reply.confirmedRead.includes(event.id));
  assert.equal(withPrompt.goal.rows.find(e=>e.id==='A7-1').at,293);
  assert.doesNotMatch(JSON.stringify(withPrompt),/hidden_note|hidden_draft/);

  db.exec('UPDATE activities SET recorded_at_ms=311 WHERE id=7');
  const late=await run();
  assert.equal(receipt(late.reply),undefined);
  assert.equal(report(late.reply).routerEvidence,'unknown');
  assert.ok(receipt(late.final));
  db.exec('DELETE FROM activities WHERE id=7');
  const absent=await run();
  assert.equal(report(absent.reply).text,report(withPrompt.reply).text);
  assert.equal(report(absent.final).routerEvidence,'unknown');
  assert.equal(receipt(absent.reply),undefined);
  assert.notDeepEqual(withPrompt.reply,absent.reply);

  // A trusted ledger ID is independent of clipped text and the inbound
  // seqs in the same batch. It must not import future or unrelated reports.
  activity(20,'agent.turn_started',3,298,{inboundSeqs:[3],taskReportIds:[1,1,2,4],input:'hidden_note…'});
  const mixed=await run();
  const seen=mixed.goal.rows.filter(e=>e.type==='reportSeen');
  assert.deepEqual(seen.map(r=>[r.id,r.report,r.seqs]),[['A20-1',1,[1,2]]]);
  assert.equal(receipt(mixed.reply).clipped,true);
  assert.doesNotMatch(JSON.stringify(mixed),/hidden_note|private_report|unrelated_round/);
});

test('task_list must return the scoped summary before a decision to prove it was available',async t=>{
  const {plan,db,activity}=fixture(t);
  db.exec(`
    INSERT INTO task_reports VALUES(5,'t1',1,'progress','Checking the numbers',NULL,190);
    INSERT INTO outbox VALUES(14,1,'message.reply','SENT',208,195,208,
      '{"message_id":"msg1","content":{"text":"I will check."}}','lark','room','conv-red','out-ack');
  `);
  const tool={toolName:'mcp__personal_agent__task_list',toolId:'lookup',input:'{"task_id":"t1"}'};
  activity(20,'agent.tool_called',null,191,tool);
  activity(24,'agent.tool_called',1,194,{toolName:'reply_message',toolId:'ack',input:'{"message_id":"msg1"}'});
  activity(25,'agent.tool_completed',1,209,{toolName:'reply_message',toolId:'ack'},'COMPLETED');
  const run=async(output,status='COMPLETED',at=193)=>{
    db.exec('DELETE FROM activities WHERE id=23');
    activity(23,'agent.tool_completed',null,at,{toolName:tool.toolName,toolId:tool.toolId,output},status);
    let reply,final;
    const {goals:[goal]}=await studyHistory(plan([1],{end:210}),{infer:async(_,i)=>{
      if (i.action && i.records.at(-1).type==='send') reply=i;
      if (i.goal) final=i;
      return {raw:simulate(i),tokens:1};
    }});
    return {reply,final,goal};
  };
  const card='t1 [running] "Guide" for Person in chat=room\norigin: message_id=msg1 event=evt1\n'+
    'summary: Checking the numbers\ndraft never sent:\n| hidden_output';
  const progress=p=>p.records.find(r=>r.type==='report' && r.state==='progress');
  const yes=await run(card);
  const receipt=yes.reply.records.find(r=>r.type==='reportSeen');
  assert.equal(receipt.via,'task_list');
  assert.equal(receipt.queryStartedSeconds,-1,'the decision packet uses the call at 194 as its time origin');
  assert.equal(receipt.report,progress(yes.reply).id);
  assert.deepEqual(progress(yes.reply).routerEvidence,[receipt.id]);
  assert.equal(yes.goal.rows.find(e=>e.id==='A23-5').call,20);
  assert.equal(yes.goal.rows.find(e=>e.id==='A23-5').queryAt,191);
  assert.doesNotMatch(JSON.stringify(yes),/hidden_output|chat=room|evt1/);
  const later=await run(card,'COMPLETED',198);
  assert.equal(progress(later.reply).routerEvidence,'unknown');
  assert.equal(progress(later.final).routerEvidence.length,1);

  for (const [answer,status] of [[card,'FAILED'],['No tasks.'],[card.split('\nsummary:')[0]],
      [card.replace('Checking the numbers','Work on something else')],[card.replace('evt1','evt8')],[card.replace('msg1','msg8')],
      [card.replace('t1 ','t4 ')],[card.replace('numbers','numbers…')],[card.replace('chat=room','chat=room (2 rounds)')]]) {
    const other=await run(answer,status);
    assert.equal(progress(other.reply).routerEvidence,'unknown');
    assert.equal(other.reply.records.some(r=>r.type==='reportSeen'),false);
  }
  db.exec("INSERT INTO task_reports VALUES(6,'t1',1,'progress','Checking the numbers',NULL,191)");
  assert.equal(progress((await run(card)).reply).routerEvidence,'unknown','the summary cannot identify one of two reports');
});

test('old receipt headers require a unique report and matching origin, never just task proximity',t=>{
  const {plan,db,activity}=fixture(t);
  const header='[task report] task=t1 state=done title="Guide"\norigin: chat=room message_id=msg1 event=evt1';
  const seen=()=>plan([1]).events.filter(e=>e.type==='reportSeen').map(e=>e.id);
  db.exec('DELETE FROM activities WHERE id=7');
  activity(24,'agent.turn_started',null,280,{input:header});
  activity(25,'agent.steered',null,295,{input:header.replace('evt1','evt8')});
  activity(26,'agent.steered',null,296,{input:'| '+header});
  activity(27,'agent.steered',null,297,{input:header,taskReportIds:[]});
  activity(28,'agent.steered',null,298,{input:header.replace('t1 state','t1 round=2 state')});
  activity(29,'agent.turn_started',null,299,{input:header});
  assert.deepEqual(seen(),['A29-1']);
  db.exec("INSERT INTO task_reports VALUES(6,'t1',1,'done','Another answer',NULL,294)");
  assert.deepEqual(seen(),[]);
  activity(30,'agent.turn_started',null,302,{taskReportIds:[6]});
  assert.deepEqual(seen(),['A30-6']);
});

test('an amendment read by an active Worker can be ongoing without a second start',async t=>{
  const {plan,db,activity}=fixture(t);
  db.exec("INSERT INTO task_reports VALUES(5,'t1',1,'progress','Adding the link',NULL,225)");
  async function review(end=230,onlyAmendment=false) {
    let packet;
    const {goals:[goal]}=await studyHistory(plan([onlyAmendment?2:1],{end}),{infer:async(_,input)=>{
      if (!input.goal) {
        if (onlyAmendment && input.seeds) return {raw:group([requestStep(input.seeds[0])]),tokens:1};
        return {raw:simulate(input),tokens:1};
      }
      packet=input;
      return {raw:{status:'ongoing',outcome:statement('Adding the link',input.goal.steps.at(-1).id)},tokens:1};
    }});
    return {packet,goal};
  }
  assert.ok(!(await review(222)).packet.statusOptions.includes('ongoing'), 'routed but not yet read');
  for (const only of [false,true]) {
    const {packet,goal}=await review(230,only);
    const latest=packet.goal.steps.at(-1).id;
    const seen=packet.records.find(e=>e.type==='seen' && e.inputs.includes(latest));
    assert.ok(seen);
    assert.deepEqual(packet.milestones.running,[seen.id]);
    assert.equal(goal.assessment.status,'ongoing');
    assert.deepEqual(goal.assessment.outcome.evidence,['M2','V2']);
    assert.equal(goal.rows.find(e=>e.id==='V2').workingSince,180);
    assert.equal(packet.records.filter(e=>e.type==='work').length,only?0:1);
  }
  assert.ok(!(await review(300)).packet.statusOptions.includes('ongoing'), 'reported done');
  db.exec("UPDATE task_inputs SET handed_back_at_ms=227 WHERE id=2");
  assert.ok(!(await review()).packet.statusOptions.includes('ongoing'), 'returned');
  db.exec("UPDATE task_inputs SET handed_back_at_ms=NULL WHERE id=2");
  activity(18,'task.turn_completed',1,226,{task:'t1',round:1},'completed');
  assert.ok(!(await review()).packet.statusOptions.includes('ongoing'), 'worker ended');
  db.exec("UPDATE activities SET occurred_at_ms=205 WHERE id=18");
  assert.ok(!(await review()).packet.statusOptions.includes('ongoing'), 'read after the retained turn ended');
  db.exec("DELETE FROM activities WHERE id IN (4,18)");
  activity(19,'task.turn_started',1,180,{task:'t1',round:2});
  assert.ok(!(await review()).packet.statusOptions.includes('ongoing'), 'no matching start in this round');
});

test('round-qualified starts survive a rapid reopen without guessing between adjacent rounds',t=>{
  const {plan,activity,db}=fixture(t);
  activity(18,'task.turn_started',3,335,{task:'t1',round:2});
  const events=()=>plan([1,3]).events;
  assert.equal(events().find(e=>e.id==='A18').round,2);
  db.prepare('UPDATE activities SET detail_json=? WHERE id=18').run(JSON.stringify({task:'t1'}));
  assert.ok(!events().find(e=>e.id==='A18'));
});

test('an ongoing task needs a cited start and cannot already have ended',async t=>{
  const {plan}=fixture(t);
  // #2 adds a new requirement after the first Worker started.
  for (const [end,status] of [[200,'ongoing'],[230,'insufficient'],[400,'insufficient']]) {
    const {goals:[g]}=await studyHistory(plan([1],{end}),{infer:async(_,i)=>{
      if (i.action) assert.ok(!Object.hasOwn(i,'observationEndSeconds'));
      if (!i.goal) return {raw:simulate(i),tokens:1};
      assert.equal(i.observationEndSeconds,Math.floor((end-1-100)/1000));
      assert.ok(i.records.every(r=>r.seconds<=i.observationEndSeconds));
      const work=i.records.find(e=>e.type==='work');
      return {raw:{status:'ongoing',outcome:statement('Running',work.id)},tokens:1};
    }});
    assert.equal(g.assessment.status,status);
  }
});

test('ongoing can recover a single start on the cited input, never an ambiguous or unrelated one',async t=>{
  const {plan}=fixture(t);
  const run=async mode=>{
    const p=plan([1],{end:200});
    const start=p.events.find(e=>e.type==='work');
    if (mode==='multiple') p.events.push({...start,id:'A99',task:'t99'});
    if (mode==='other') start.seqs=[13];
    const {goals:[g]}=await studyHistory(p,{infer:async(_,input)=>{
      if (!input.goal) return {raw:simulate(input),tokens:1};
      return {raw:{status:'ongoing',outcome:statement('Being reviewed',input.goal.steps[0].id)},tokens:1};
    }});
    return g.assessment;
  };
  const unique=await run('unique');
  assert.equal(unique.status,'ongoing');
  assert.deepEqual(unique.outcome.evidence,['M1','A4']);
  assert.equal((await run('multiple')).status,'insufficient');
  assert.equal((await run('other')).status,'insufficient');
});

test('a missing quote still permits verifying progress only on the exact open input',async t=>{
  const {plan}=fixture(t);
  const run=async(need,{other=false,end=200}={})=>{
    const p=plan([1],{end});
    if (other) p.events.find(e=>e.type==='work').seqs=[13];
    const {goals:[g]}=await studyHistory(p,{infer:async(_,i)=>{
      if (i.seeds) {
        const [id]=i.seeds;
        return {raw:group([requestStep(id)],[{id,need}]),tokens:1};
      }
      if (i.action) return {raw:vote(i),tokens:1};
      const open=need==='quote' && !other && end===200;
      assert.deepEqual(i.statusOptions,open ? ['ongoing','insufficient'] : ['insufficient']);
      assert.equal(i.milestones.running.length,open ? 1 : 0);
      return {raw:{status:'ongoing',outcome:statement('Started',i.goal.steps[0].id)},tokens:1};
    }});
    assert.equal(g.needs[0].need,need);
    return g.assessment.status;
  };
  assert.equal(await run('quote'),'ongoing');
  assert.equal(await run('quote',{other:true}),'insufficient');
  assert.equal(await run('quote',{end:400}),'insufficient');
  assert.equal(await run('permission'),'insufficient');
  assert.equal(await run('delivery'),'insufficient');
});

test('each independent prompt gives the product context, but only the final review has time-checked milestones',async t=>{
  const {plan,db,activity}=fixture(t);
  db.exec("UPDATE task_reports SET summary='Two files +36 / -21' WHERE id=1");
  activity(20,'delivery.blocked',1,290,{code:'stale_decision'});
  const phases=new Set();
  await studyHistory(plan(),{infer:async(prompt,input)=>{
    assert.match(prompt,/OVSA/);
    assert.match(prompt,/Router/);
    assert.match(prompt,/Worker/);
    if (input.dialogue) phases.add('dialogue');
    if (input.proposals) phases.add('check');
    if (input.action) {
      phases.add('action');
      if (input.records.at(-1).type==='blocked') {
        phases.add('blocked');
        assert.match(prompt,/stale_decision.*重新判断/);
      }
      assert.equal(input.milestones,undefined);
      if (!input.records.some(r=>r.type==='report')) assert.doesNotMatch(JSON.stringify(input),/Two files|net":15/);
    }
    if (input.goal) {
      phases.add('goal');
      assert.deepEqual(input.milestones.running,[]);
      assert.deepEqual(input.milestones.sent,[input.records.find(r=>r.type==='send' && r.state==='SENT').id]);
      const report=input.records.find(r=>r.type==='report' && r.text.includes('Two files'));
      assert.deepEqual(report.deltas,[{excerpt:'+36 / -21',net:15}]);
    }
    return {raw:simulate(input),tokens:1};
  }});
  assert.deepEqual([...phases],['dialogue','check','action','blocked','goal']);
});

test('a continuing task can recover an earlier owner for a follow-up without importing other rounds',async t=>{
  const {plan,db,message}=fixture(t);
  message(50,665,'Was that part of it?',{thread:'later'});
  db.exec("INSERT INTO task_inputs VALUES(10,'t1',50,'owner',670,NULL,3,680);"+
    "INSERT INTO task_rounds VALUES('t1',3,50,'done',670,750)");
  const p=plan([50]);
  assert.deepEqual(p.messages.find(m=>m.seq===50).origins,[1]);
  assert.equal(p.messages.find(m=>m.seq===1).via,'origin');
  assert.ok(!p.initial.includes(1));
  const {goals:[g]}=await studyHistory(p,{infer:async(_,input)=>{
    if (!input.seeds) return {raw:simulate(input),tokens:1};
    const seed=input.seeds[0];
    const steps=[requestStep(seed,'feedback')];
    if (input.dialogue) assert.doesNotMatch(JSON.stringify(input),/write a guide|unrelated_round/);
    else {
      const first=input.records.find(m=>m.text?.includes('write a guide'));
      const reply=input.records.find(r=>r.type==='send' && r.state==='SENT' && r.target===first.id);
      assert.deepEqual(input.origins,[{seed,first:first.id,reply:reply.id}]);
      assert.doesNotMatch(JSON.stringify(input),/unrelated_round|private_message/);
      steps.unshift(requestStep(first.id));
    }
    return {raw:group(steps),tokens:1};
  }});
  assert.deepEqual(g.main,[1,50]);
  db.exec("UPDATE task_inputs SET task_id='t4' WHERE id=10");
  assert.equal(plan([50]).messages.find(m=>m.seq===50).origins,undefined);
});

test('starting at a request, an unrouted amendment or a later round prepares the same dialogue',async t=>{
  const {message,plan,activity,line,db}=fixture(t);
  const thread='docs';
  const texts=['Write the onboarding guide','Also include a public link','Make the link read-only','I will try it tonight'];
  message(20,1000,texts[0],{thread});
  message(21,1050,texts[1],{thread,parent:'msg20',sender:'bob'});
  message(22,1070,texts[2],{thread,parent:'msg21'});
  message(23,4000,texts[3],{thread});
  message(24,1010,'Parallel discussion',{thread});
  for (let i=0;i<100;i++) message(100+i,1200+i,'中间的另一段讨论'.repeat(650),{thread});
  activity(20,'agent.turn_started',20,1010,{inboundSeqs:[20],input:line(20,texts[0],thread)});
  db.exec(`INSERT INTO task_inputs VALUES (20,'t20',20,'owner',1030,NULL,1,1031),
    (23,'t20',23,'owner',4010,NULL,2,4011),(24,'t20',24,'owner',1035,1040,1,1037);
    INSERT INTO task_rounds VALUES ('t20',1,20,'done',1030,1045),('t20',2,23,'done',4010,4100)`);
  let baseline;
  for (const seq of [23,20,21,22]) {
    const p=plan([seq]),preview=localTimeline(p),parts=[];
    assert.deepEqual(preview.main,[seq]);
    assert.deepEqual(preview.rows.filter(m=>m.type==='message' && (!m.background || m.via==='related')).map(m=>m.seq),[20,21,22,23]);
    assert.ok(!p.context.includes(24),'a returned assignment does not connect rounds');
    let firstChecked=false;
    const {goals:[goal]}=await studyHistory(p,{infer:async(_,input)=>{
      if (input.seeds) {
        const rows=input.dialogue??input.records;
        assert.deepEqual(input.focus.map(m=>m.text),[texts[seq-20]]);
        if (input.dialogue) {
          assert.ok(rows.every(m=>m.type==='message' && !m.task && !m.round && !m.via));
          assert.equal(new Set(rows.map(m=>m.id)).size,rows.length);
          assert.ok(rows.every(m=>m.repliesTo.every(id=>rows.some(row=>row.id===id))));
          parts.push(rows.map(m=>m.text));
        }
        return {raw:group(texts.map((text,i)=>requestStep(rows.find(m=>m.text===text).id,
          ['request','add','change','feedback'][i]))),tokens:1};
      }
      if (input.action && input.records.at(-1).round===1 && input.records.at(-1).type==='assign') {
        firstChecked=true;
        assert.doesNotMatch(JSON.stringify(input),/public link|read-only|tonight|Parallel discussion/);
      }
      return {raw:simulate(input),tokens:1};
    }});
    assert.ok(firstChecked);
    assert.deepEqual(goal.main,[20,21,22,23]);
    assert.ok(parts.length>1);
    assert.equal(parts.length,historyEstimate(p).chunks);
    baseline??={initial:p.initial,parts};
    assert.deepEqual({initial:p.initial,parts},baseline);
  }
});

test('a quoted exchange without a Worker keeps earlier requirements and the end of a long request',async t=>{
  const {plan,message}=fixture(t);
  const thread='no-worker';
  message(20,1000,'Export the results. '+'Context. '.repeat(500)+'Only publish totals.',{thread});
  message(21,1100,'Include charts.',{thread,parent:'msg20'});
  message(22,1200,'Use the new style.',{thread,parent:'msg21'});
  const p=plan([22]);
  assert.deepEqual(p.context,[20,21]);
  assert.ok(!p.events.some(e=>e.seqs.includes(22)));
  const {goals:[g]}=await studyHistory(p,{infer:async(prompt,input)=>{
    if (input.seeds) {
      const rows=input.dialogue??input.records;
      const first=rows.find(m=>m.text?.startsWith('Export the results.'));
      assert.equal(first.text,'Export the results. '+'Context. '.repeat(500)+'Only publish totals.');
      return {raw:group([requestStep(first.id),requestStep(input.seeds[0],'change')]),tokens:1};
    }
    return {raw:simulate(input),tokens:1};
  }});
  assert.deepEqual(g.main,[20,22],'even an explicit quotation is only a candidate');
  assert.equal(g.rows.find(m=>m.seq===21).background,true);
  const narrow=plan([22],{start:1100});
  assert.equal(narrow.earlierAt,1000);
  assert.deepEqual(narrow.context,[21]);
  assert.doesNotMatch(JSON.stringify(narrow),/Export the results|publish totals/);
  assert.equal(plan([22],{start:1100,availableStart:1100}).earlierAt,undefined);
});

test('an in-topic request can start work through a reply without importing a generic group root',t=>{
  const {message,plan,db}=fixture(t);
  const thread='artwork';
  message(20,1000,'Prepare a poster',{thread});
  message(21,1100,'Make two versions',{thread,parent:'msg20'});
  message(22,1200,'I will check the drafts',{thread});
  db.exec("UPDATE connector_events SET root_id=parent_id WHERE seq=21");
  assert.deepEqual(plan([20]).context,[21]);
  assert.deepEqual(plan([21]).context,[20]);
  db.exec(`INSERT INTO task_inputs VALUES (20,'t20',21,'owner',1110,NULL,1,1111),
    (21,'t20',22,'owner',1210,NULL,2,1211)`);
  for (const seq of [20,21,22]) assert.deepEqual(plan([seq]).context,[20,21,22].filter(n=>n!==seq));
  db.exec("UPDATE connector_events SET thread_id=NULL,scope_key='group' WHERE seq=20");
  assert.deepEqual(plan([22]).context,[21],'a shared topic root outside the thread is not a requirement');
});

test('a busy topic opener stays in the dialogue without pulling in every sibling',t=>{
  const {message,plan,db}=fixture(t);
  const thread='busy';
  message(20,1000,'General discussion',{thread});
  for (let i=21;i<=240;i++) {
    message(i,1000+i,'Independent work '+i,{thread,parent:'msg20'});
  }
  message(241,1300,'Also support tablets',{thread,parent:'msg80'});
  db.exec("UPDATE connector_events SET root_id='msg20' WHERE seq>20");
  for (const seq of [80,241]) {
    const p=plan([seq]);
    assert.deepEqual(p.context,[seq===80?241:80]);
    assert.ok(p.initial.includes(20),'the shared opener is still available as background');
    assert.ok(p.initial.length<90,'other topic replies remain subject to the ordinary selection budget');
  }
  assert.ok(plan([20]).initial.length<90,'opening the topic itself is also bounded');
});

test('date hints require a verified quote or owner in scope and never fetch excluded text',t=>{
  const {plan,message,db}=fixture(t);
  const narrow=seq=>plan([seq],{start:225});
  const task=narrow(3);
  assert.equal(task.earlierAt,100);
  assert.doesNotMatch(JSON.stringify(task),/Please write a guide|Add an external link/);
  db.exec("UPDATE task_inputs SET handed_back_at_ms=400 WHERE id=1");
  assert.equal(plan([3],{start:225,end:400}).earlierAt,100);
  assert.ok(plan([3],{end:400}).context.includes(1));
  assert.ok(!plan([3],{end:401}).context.includes(1));
  db.exec("UPDATE task_inputs SET handed_back_at_ms=180 WHERE id=1");
  assert.equal(narrow(3).earlierAt,undefined,'a different topic or a returned owner cannot open the window');
  assert.equal(plan([5],{start:500}).earlierAt,310,'only the date of the quoted reply is known');
  const dm={chat:'private',privateChat:true};
  message(20,450,'More details',{...dm,parent:'msg8'});
  assert.equal(narrow(20).earlierAt,50);
  db.exec("UPDATE connector_events SET sender_id='someone_else' WHERE seq=8");
  assert.equal(narrow(20).earlierAt,undefined);
  db.exec("UPDATE connector_events SET sender_id='author',conv_key='different' WHERE seq=8");
  assert.equal(narrow(20).earlierAt,undefined);
  message(21,450,'Same quoted ID',{thread:'solo',parent:'msg1'});
  assert.equal(narrow(21).earlierAt,100);
  message(22,120,'Duplicate message ID');
  db.exec("UPDATE connector_events SET message_id='msg1' WHERE seq=22");
  assert.equal(narrow(21).earlierAt,undefined);
  db.exec("UPDATE connector_events SET tenant_key='elsewhere' WHERE seq IN (1,22)");
  assert.equal(narrow(21).earlierAt,undefined);
  assert.equal(plan([5],{start:500}).earlierAt,undefined,'outbox has no tenant key');
});

test('a long-running task reserves the original and latest wording within a bounded context',t=>{
  const {plan,message,db}=fixture(t);
  for (let i=0;i<22;i++) {
    message(20+i,1000+i*20,'Amendment '+i,{thread:'large'});
    db.prepare("INSERT INTO task_inputs VALUES(?, 't20', ?, 'owner', ?, NULL, ?, NULL)").run(20+i,20+i,1001+i*20,i+1);
  }
  const p=plan([32]);
  assert.equal(p.context.length,8);
  assert.equal(p.context[0],20);
  assert.equal(p.context.at(-1),41);
  assert.ok(!p.context.includes(32));
  const earlier=plan([32],{end:1300});
  assert.ok(earlier.messages.every(m=>m.at<1300));
  assert.doesNotMatch(JSON.stringify(earlier),/Amendment 21/);
});

test('a later correction is a candidate even if the first pass missed it, not proof of acceptance',async t=>{
  const {plan,message}=fixture(t);
  message(50,880,'合了，最后一步我自己改了。',{sender:'reviewer'});
  message(51,899,'合了，另一份也改了。',{thread:'other'});
  const {goals:[g]}=await studyHistory(plan(),{infer:async(_,input)=>{
    if (input.proposals) {
      const correction=input.records.find(m=>m.text?.includes('最后一步'));
      assert.deepEqual(input.followups.map(x=>x.after),[correction.id]);
      assert.doesNotMatch(JSON.stringify(input),/另一份也改了/);
      return {raw:group([requestStep(input.seeds[0]),requestStep(correction.id,'feedback')]),tokens:1};
    }
    if (input.goal) {
      assert.equal(input.milestones.accept,undefined);
      return {raw:{status:'unmet',outcome:statement('Corrected by the reviewer',...input.goal.steps.map(s=>s.id))},tokens:1};
    }
    if (input.action) assert.doesNotMatch(JSON.stringify(input),/最后一步|followups/);
    return {raw:simulate(input),tokens:1};
  }});
  assert.deepEqual(g.main,[1,50]);
  assert.equal(g.assessment.status,'unmet');
});

test('only goals involving a selected message are reviewed and their other references are still validated',async t=>{
  const {plan}=fixture(t);
  const run=bad=>studyHistory(plan(),{infer:async(_,i)=>{
    if (!i.dialogue) return {raw:simulate(i),tokens:1};
    const other=i.dialogue.find(m=>!i.seeds.includes(m.id)).id;
    const raw=simulate(i);
    raw.goals.push(...group([requestStep(other)]).goals);
    raw.unrelated=[{id:other}];
    if (bad) raw.goals[0].steps.push(requestStep('M99999'));
    return {raw,tokens:1};
  }});
  assert.equal((await run(false)).goals.length,1);
  await assert.rejects(run(true),/invalid_assessment/);
});

test('a second pass can explicitly split a separate deliverable off the proposed goal',async t=>{
  const {plan}=fixture(t);
  for (const split of ['goals','excluded']) {
    let other;
    const {goals:[g]}=await studyHistory(plan(),{infer:async(_,input)=>{
      if (input.dialogue) {
        other=input.dialogue.find(m=>m.text==='Run an unrelated test').id;
        return {raw:group([requestStep(input.seeds[0]),requestStep(other,'add')]),tokens:1};
      }
      const raw=simulate(input);
      if (input.proposals) {
        const reply=input.records.find(r=>r.type==='send');
        raw.goals[0].steps.push(requestStep(reply.id,'context'));
        if (input.records.some(r=>r.id===other)) {
          if (split==='excluded') raw.excluded=[other];
          else raw.goals.push({name:'Another deliverable',steps:[requestStep(other)]});
        }
      }
      return {raw,tokens:1};
    }});
    assert.deepEqual(g.main,[1,2]);
    assert.ok(g.steps.every(s=>s.id.startsWith('M')));
  }
});

test('the call limit leaves room for the final judgment and flags unreviewed actions',async t=>{
  const {plan}=fixture(t);
  let left=3,outcomes=0;
  const {goals:[g]}=await studyHistory(plan(),{remaining:()=>left,infer:async(_,input)=>{
    if (!input.seeds) { assert.ok(left>0); left--; }
    const raw=simulate(input);
    if (input.goal) {
      assert.equal(input.checks.length,1);
      assert.ok(input.records.some(r=>r.type==='send' && r.state==='SENT'));
      if (++outcomes===1) raw.missing='not a statement';
    }
    return {raw,tokens:1};
  }});
  assert.equal(left,0);
  assert.equal(g.assessment.status,'sent');
  assert.ok(g.checks.some(c=>c.skipped));
  assert.ok(g.checks.filter(c=>c.skipped).every(c=>c.verdict==='insufficient'));
});

test('a long timeline keeps direct evidence and cited background without resending every parallel reply',async t=>{
  const {plan}=fixture(t);
  const p=plan();
  for (let n=0;n<132;n++) p.events.push({type:'send',state:'SENT',id:'S'+(200+n),target:3,seqs:[3],
    text:'Separate reply '+n+' '+'文'.repeat(1700),at:300+n/2});
  let selected,final;
  const {goals:[g]}=await studyHistory(p,{infer:async(prompt,input)=>{
    if (input.goal) final=input;
    if (!input.action) return {raw:simulate(input),tokens:1};
    const raw=vote(input);
    if (prompt.includes('条其他记录')) {
      const target=input.records.at(-1);
      assert.equal(target.id,input.action);
      assert.ok(input.records.length>60 && input.records.length<132);
      assert.ok(materialTokens(input)<=historyInputTokens);
      assert.ok(input.records.every(r=>r.seconds<=0));
      assert.ok(input.records.some(r=>r.type==='message' && r.text.includes('Original request')));
      assert.ok(!input.records.some(r=>r.text?.startsWith('Separate reply 0 ')));
      const recent=input.records.findLast(r=>r.text?.startsWith('Separate reply'));
      if (recent && !selected) {
        selected=recent;
        raw.evidence.push(recent.id);
      }
    }
    return {raw,tokens:1};
  }});
  assert.ok(selected);
  assert.equal(g.rows.filter(r=>r.text?.startsWith('Separate reply')).length,132);
  assert.deepEqual(final.records.filter(r=>r.text?.startsWith('Separate reply')).map(r=>r.id),[selected.id]);
  assert.ok(final.background.includes(selected.id));
  assert.ok(final.checks.flatMap(c=>c.evidence).every(id=>final.records.some(r=>r.id===id)));
});

test('decision prompts use the current action and direct input IDs, then correct the failed constraint only',async t=>{
  const {plan}=fixture(t);
  let retry,checked=0;
  const result=await studyHistory(plan(),{infer:async(prompt,input)=>{
    if (!input.action) return {raw:simulate(input),tokens:1};
    const target=input.records.at(-1);
    const refs=[target.id,...target.inputs.slice(0,1)];
    assert.ok(prompt.includes('"evidence":'+JSON.stringify(refs)));
    assert.doesNotMatch(prompt,/Write a guide|Add an external link|Publish the guide|hidden_memory/);
    if (!retry && target.inputs.length && target.id!=='E1') {
      retry=input;
      return {raw:{...vote(input),evidence:[target.id]},tokens:1};
    }
    if (retry?.action===input.action) {
      assert.deepEqual(input,retry);
      assert.ok(prompt.includes('缺少本次动作的直接输入'));
      assert.ok(prompt.includes(target.inputs[0]));
      assert.doesNotMatch(prompt,/无法定位异常就选/);
      checked++;
    }
    return {raw:{...vote(input),evidence:refs.map(ref=>' '+ref+' ')},tokens:1};
  }});
  assert.equal(checked,1);
  assert.ok(result.goals[0].checks.length);
});

test('model identifiers in prose resolve to local records only for validated citations',async t=>{
  const {plan}=fixture(t);
  const {goals:[goal]}=await studyHistory(plan(),{infer:async(_,input)=>{
    const raw=simulate(input);
    if (input.action && input.records.at(-1).type==='assign') {
      const [action,message]=raw.evidence;
      const {task}=input.records.at(-1);
      raw.reason=message+' joined '+task+' at '+action;
    }
    if (input.goal) {
      const [message,receipt]=raw.outcome.evidence;
      const other=input.goal.steps[1].id;
      raw.outcome.text=message+' via '+receipt+' / '+other+' / '+message+'x';
    }
    return {raw,tokens:1};
  }});
  assert.equal(goal.checks.find(c=>c.id==='I1').reason,'#1 joined t1 at 任务输入 #1');
  assert.match(goal.assessment.outcome.text,/^#1 via 发送记录 #10 \/ M\d+ \/ M\d+x$/);
  assert.deepEqual(goal.assessment.outcome.evidence,['M1','S10']);
});

test('malformed provider responses get specific safe retry instructions and count their tokens',async()=>{
  for (const [status,reason] of [['completed','无法解析'],['incomplete','未完整返回']]) {
    const prompts=[];
    const infer=arkJudge({ep,key:'test-key',fetchImpl:async(_,init)=>{
      prompts.push(JSON.parse(init.body).input[0].content);
      return Response.json({status:prompts.length===1?status:'completed',usage:{total_tokens:19},
        output:[{type:'message',content:[{type:'output_text',text:prompts.length===1?'private_bad_payload':'{"ok":true}'}]}]});
    }});
    const result=await inferStep(infer,'instructions',{},value=>value);
    assert.deepEqual(result,{value:{ok:true},calls:2,tokens:38});
    assert.ok(prompts[1].includes(reason));
    assert.doesNotMatch(prompts[1],/private_bad_payload|test-key|insufficient/);
  }
});

test('a second author found in a Worker round is judged by the model, not by the join',async t=>{
  const {plan}=fixture(t);
  const p=plan();
  assert.ok(!p.initial.includes(2));
  assert.ok(p.messages.find(m=>m.seq===2 && m.via==='worker'));
  const requests=[];
  const {goals:[goal],stages}=await studyHistory(p,{infer:async(_,input)=>{
    requests.push(input);
    return {raw:simulate(input),tokens:5};
  }});
  assert.deepEqual(goal.main,[1,2]);
  assert.ok(stages[0].added.includes('M2'));
  assert.equal(goal.steps[1].kind,'add');
  assert.ok(goal.rows.find(r=>r.id==='M3').background);
  assert.ok(!goal.rows.find(r=>r.id==='M2').background);
  assert.equal(goal.rows.filter(r=>r.id==='S10').length,1);
  assert.equal(goal.assessment.status,'sent');
  assert.ok(goal.checks.some(r=>r.id==='I1'));
  const before=requests.find(r=>r.action);
  assert.doesNotMatch(JSON.stringify(before),/Add an external link|The draft was sent|Publish the guide|"Write a guide"|"replies"|handover|expected/);
  assert.doesNotMatch(JSON.stringify(requests),/tenant|chat_id|msg1|evt1|private_message|tool_secret|hidden_draft|hidden_memory|hidden_payload/);
  assert.match(JSON.stringify(requests),/example\.test/);
  const views=requests.filter(p=>p.action);
  for (const payload of views) {
    assert.ok(payload.records.every(r=>r.seconds<=0));
    assert.equal(payload.records.at(-1).id,payload.action);
    assert.equal(Object.hasOwn(payload,'goal'),false);
  }
  const ignored=await studyHistory(p,{infer:async(_,input)=>({raw:input.proposals?
    group([requestStep(input.seeds[0])]):simulate(input),tokens:1})});
  assert.deepEqual(ignored.goals[0].main,[1]);
  assert.ok(ignored.goals[0].rows.find(r=>r.id==='M2').background);
  assert.deepEqual(ignored.goals[0].rows.filter(r=>r.type==='assign' && !r.background).map(e=>e.id),['I1','I4','I5']);
});

test('a referenced card is available for audit, without importing unrelated operations or implying the Router read it',async t=>{
  const {plan,db,activity,line}=fixture(t);
  activity(16,'agent.turn_started',5,583,{inboundSeqs:[5],input:line(5,'Make it shorter','green')+
    '\n[daemon context message_id=msg5: recent]\n- 2026-01-01T10:12Z from=me: [interactive card]'});
  db.exec("INSERT INTO task_inputs VALUES(9,'t7',2,'owner',250,NULL,1,251);"+
    "INSERT INTO task_rounds VALUES('t7',1,2,'done',250,280);"+
    "INSERT INTO task_reports VALUES(5,'t7',1,'done','another task altogether',NULL,276)");
  const p=plan([5]);
  const calls=[];
  const {goals:[g]}=await studyHistory(p,{infer:async(_,i)=>{
    if (i.seeds) return {raw:group([requestStep(i.seeds[0])]),tokens:1};
    if (i.action || i.goal) calls.push(i);
    return {raw:simulate(i),tokens:1};
  }});
  assert.ok(calls.some(c=>c.action) && calls.some(c=>c.goal));
  for (const call of calls) {
    const card=call.records.find(r=>r.card);
    assert.match(card.text,/card body/);
    if (call.goal) assert.ok(call.background.includes(card.id));
    if (call.action) assert.deepEqual(call.confirmedRead,call.records.at(-1).inputs);
    assert.doesNotMatch(JSON.stringify(call),/another task altogether|hidden_payload/);
  }
  assert.equal(g.assessment.status,'insufficient');
  assert.ok(!g.rows.some(r=>r.task==='t7'));
});

test('a neighbouring message is visible in the timeline but not in a decision until read',async t=>{
  const {plan,activity,line}=fixture(t);
  activity(16,'agent.steered',3,415,{inboundSeqs:[3],input:line(3,'Run an unrelated test')});
  const views=[];
  await studyHistory(plan(),{infer:async(_,i)=>{
    if (i.action) views.push(i);
    return {raw:simulate(i),tokens:1};
  }});
  const read=i=>i.records.some(r=>r.type==='message' && r.text==='Run an unrelated test' && i.confirmedRead.includes(r.id));
  assert.ok(views.some(i=>i.records.at(-1).type==='handback'));
  const before=views.find(i=>i.records.at(-1).type==='handback');
  assert.doesNotMatch(JSON.stringify(before),/Run an unrelated test/);
  assert.ok(views.some(read));
});

test('a long dialogue keeps the same seeds in every chunk, merges across channels, and permits two goals for one message',async t=>{
  const {plan,message}=fixture(t);
  for (let i=0;i<80;i++) message(i+100,1000+i,'另一段独立对话。'.repeat(1400));
  const p=plan([1,9]);
  const {chunks}=historyEstimate(p);
  assert.ok(chunks>=3);
  let first=0;
  const study=await studyHistory(p,{infer:async(_,input)=>{
    if (input.seeds) {
      if (input.dialogue) {
        first++;
        assert.equal(input.dialogue.filter(m=>input.seeds.includes(m.id)).length,2);
      }
      const [s1,s2]=input.seeds;
      return {raw:{goals:[
        {name:'One',steps:[requestStep(s1),requestStep(s2,'add')]},
        {name:'Two',steps:[requestStep(s1)]},
      ]},tokens:1};
    }
    return {raw:simulate(input),tokens:1};
  }});
  assert.equal(first,chunks);
  assert.equal(study.goals.length,2);
  assert.deepEqual(study.goals[0].main,[9,1]);
  assert.deepEqual(study.goals[1].main,[1]);
  for (const g of study.goals) assert.equal(g.rows.filter(r=>r.id==='M1').length,1);
});

test('a withdrawal changes the final assessment without rewriting the earlier decisions or hiding cost',async t=>{
  const {plan}=fixture(t);
  const early=[];
  const {goals:[goal]}=await studyHistory(plan([1,6]),{infer:async(_,input)=>{
    if (input.seeds) return {raw:group([requestStep(input.seeds[0]),requestStep(input.seeds[1],'stop')]),tokens:1};
    if (input.action) early.push(input);
    if (input.goal) {
      const [request,withdraw]=input.goal.steps;
      const sent=input.records.find(e=>e.type==='send'&&e.state==='SENT');
      return {raw:{status:'withdrawn',outcome:statement('User cancelled',withdraw.id),first:statement('Old error',request.id),
        repair:statement('Stopped after feedback',withdraw.id),cost:statement('An extra reply',sent.id)},tokens:1};
    }
    return {raw:simulate(input),tokens:1};
  }});
  assert.equal(goal.assessment.status,'withdrawn');
  assert.equal(goal.assessment.first.text,'Old error');
  assert.equal(goal.assessment.cost.evidence[0],'S10');
  assert.equal(goal.assessment.repair.evidence[0],'M6');
  assert.doesNotMatch(JSON.stringify(early),/Stop working on it|withdraw/);
});

test('no reply, open authority conflicts and unverified receipt claims cannot become a successful delivery',async t=>{
  const {plan}=fixture(t);
  const lone=await studyHistory(plan([11]),{infer:async(_,input)=>({raw:simulate(input),tokens:1})});
  assert.deepEqual(lone.goals[0].main,[11]);
  assert.deepEqual(lone.goals[0].checks,[]);
  assert.equal(lone.goals[0].assessment.status,'insufficient');
  for (const status of ['accepted','unmet','sent','withdrawn']) {
    const {goals:[g]}=await studyHistory(plan([11]),{infer:async(_,i)=>({
      raw:i.goal?{status,outcome:statement('unsupported',i.goal.steps[0].id)}:simulate(i),tokens:1})});
    assert.equal(g.assessment.status,'insufficient');
    assert.doesNotMatch(g.assessment.outcome.text,/unsupported/);
  }
  for (const kind of ['conflict','feedback','accept']) {
    const {goals:[g]}=await studyHistory(plan([1,4]),{infer:async(_,i)=>{
      if (i.seeds) return {raw:group([requestStep(i.seeds[0]),requestStep(i.seeds[1],kind)],
        kind==='conflict'?[{id:i.seeds[1],need:'permission'}]:[]),tokens:1};
      if (i.goal) return {raw:{status:'accepted',outcome:statement('Confirmed',i.goal.steps[1].id,
        i.records.find(r=>r.type==='send' && r.state==='SENT').id)},tokens:1};
      return {raw:simulate(i),tokens:1};
    }});
    assert.equal(g.assessment.status,kind==='accept'?'accepted':'insufficient');
  }
  const {goals:[noReceipt]}=await studyHistory(plan([1,4]),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group([requestStep(i.seeds[0]),requestStep(i.seeds[1],'accept')]),tokens:1};
    if (i.goal) return {raw:{status:'accepted',outcome:statement('Confirmed',i.goal.steps[1].id)},tokens:1};
    return {raw:simulate(i),tokens:1};
  }});
  assert.equal(noReceipt.assessment.status,'insufficient');
});

test('reject invented references, a bot signing off and references to a later event',async t=>{
  const {plan}=fixture(t);
  const bad=async(p,wrong)=>assert.rejects(studyHistory(p,{infer:async(_,input)=>({raw:wrong(input),tokens:1})}),/invalid_assessment/);
  await bad(plan(),()=>group([requestStep('M99999')]));
  await bad(plan([7]),i=>group([requestStep(i.seeds[0],'accept')]));
  await bad(plan([7]),i=>group([requestStep(i.seeds[0],'revoke')]));
  await bad(plan([7]),i=>group([requestStep(i.seeds[0],'takeover')]));
  await bad(plan(),i=>i.action?vote(i,'E99999'):simulate(i));
  await bad(plan(),i=>i.goal?{status:'insufficient',outcome:statement('Invalid','E99999')}:simulate(i));
});

test('task history preserves a mention after a quoted reply and recognises Lark app senders',async t=>{
  const {plan,activity,message}=fixture(t);
  message(61,710,'Please check',{parent:'msg1',sender:'peer'});
  message(62,730,'Bot reply',{kind:'app',sender:'app-id'});
  const input=formatInboundLine({chatId:'room',threadId:'red',source:'lark',chatType:'group',
    messageId:'msg61',eventId:'evt61',senderId:'peer',createTimeMs:710,content:'Please check'},
    null,{replyTo:{kind:'user',senderId:'author',text:'Original request'},mention:'me'});
  activity(16,'agent.turn_started',61,715,{inboundSeqs:[61],input});
  const p=plan([61]);
  assert.equal(p.messages.find(m=>m.seq===61).address,'me');
  assert.equal(p.events.find(e=>e.activity===16).direct[0].address,'me');
  assert.equal(p.messages.find(m=>m.seq===62).actor,'bot');
  await studyHistory(p,{infer:async(_,i)=>{
    if (i.dialogue) {
      assert.equal(i.dialogue.find(r=>r.id===i.seeds[0]).address,'me');
      assert.equal(i.dialogue.find(r=>r.text==='Bot reply').actor,'bot');
    }
    return {raw:simulate(i),tokens:1};
  }});
});

// The omitted requirement never reaches a Worker. It must already be in
// the conversation-only pass, independently of the later SQL joins.
test('two authors, one dispatch: check the unforwarded requirement against the actual delivery',async t=>{
  const {db,plan,message,activity,line}=fixture(t);
  const thread='guide';
  message(21,1000,'Send the guide as a document',{thread});
  message(22,1005,'Please include a public link too',{thread,sender:'second'});
  message(23,1180,'The document has no link. Please fix it.',{thread,sender:'second'});
  activity(30,'agent.turn_started',22,1010,{inboundSeqs:[21,22],
    input:line(21,'Send the guide as a document',thread)+'\n'+line(22,'Please include a public link too',thread)});
  const call=(id,name,seq,at,args)=>{
    activity(id,'agent.tool_called',seq,at,{toolName:name,toolId:'call'+id,input:JSON.stringify(args)});
    activity(id+1,'agent.tool_completed',seq,at+5,{toolName:name,toolId:'call'+id},'COMPLETED');
  };
  call(31,'task_route',22,1030,{role:'owner',task_id:'t8',trigger_ids:['evt21']});
  db.exec(`
    INSERT INTO task_inputs VALUES(8,'t8',21,'owner',1031,NULL,1,1040);
    INSERT INTO task_rounds VALUES('t8',1,21,'done',1031,1100);
    INSERT INTO task_reports VALUES(8,'t8',1,'done','Prepared document only',NULL,1099);
    INSERT INTO task_report_deliveries VALUES(8,18);
    INSERT INTO outbox VALUES(18,22,'message.reply','SENT',1140,1130,1140,
      '{"message_id":"msg21","content":{"text":"Here is the document without a link"}}',
      'lark','room','conv-guide','out-doc');
  `);
  activity(33,'agent.steered',null,1101,{inboundSeqs:[],input:
    '[task report] task=t8 round=1 state=done title="Guide"\norigin: chat=room thread=guide msg=msg21 event=evt21\nsummary:\n| Prepared document only'});
  call(34,'reply_message',22,1130,{message_id:'msg21'});
  activity(36,'agent.steered',23,1185,{inboundSeqs:[23],input:line(23,'The document has no link. Please fix it.',thread)});
  call(37,'reply_message',23,1190,{message_id:'msg23'});
  const p=plan([21]);
  assert.ok(p.initial.includes(22));
  assert.equal(p.events.some(e=>e.seqs.includes(22) && ['assign','context','send'].includes(e.type)),false);
  const decisions=[];
  let dialogue,final;
  const {goals:[g]}=await studyHistory(p,{infer:async(_,i)=>{
    if (i.seeds) {
      const rows=i.dialogue??i.records;
      if (i.dialogue) dialogue=i;
      const add=rows.find(m=>m.text==='Please include a public link too');
      const complaint=rows.find(m=>m.text?.startsWith('The document has no link'));
      assert.ok(add && complaint);
      return {raw:group([requestStep(i.seeds[0]),requestStep(add.id,'add'),requestStep(complaint.id,'feedback')]),tokens:1};
    }
    if (i.action) {
      decisions.push(i);
      return {raw:vote(i),tokens:1};
    }
    final=i;
    const add=i.goal.steps[1].id;
    const sent=i.records.find(e=>e.type==='send' && e.state==='SENT');
    return {raw:{status:'unmet',outcome:statement('The requested link was missing',add,sent.id),
      first:statement('The second requirement was omitted',add,i.records.find(e=>e.type==='assign').id)},tokens:1};
  }});
  assert.doesNotMatch(JSON.stringify(dialogue),/task_route|assign|Worker|t8|handback|report|Prepared document/);
  assert.deepEqual(g.main,[21,22,23]);
  assert.equal(g.assessment.status,'unmet');
  assert.deepEqual(g.assessment.outcome.evidence,['M22','S18']);
  const [a,b]=final.goal.steps;
  assert.deepEqual(final.records.find(r=>r.type==='assign').inputs,[a.id]);
  assert.deepEqual(final.records.find(r=>r.type==='input').retained,[a.id,b.id]);
  assert.deepEqual(decisions[0].confirmedRead,[a.id,b.id]);
  assert.doesNotMatch(JSON.stringify(decisions[0]),/document only|without a link|Please fix/);
  // A second pass that follows only Worker associations must not silently
  // erase the other author's requirement from the independent reading.
  const reconcile=async answer=>studyHistory(p,{infer:async(_,input)=>{
    if (input.dialogue) {
      const second=input.dialogue.find(m=>m.text==='Please include a public link too');
      return {raw:group([requestStep(input.seeds[0]),requestStep(second.id,'add')]),tokens:1};
    }
    if (input.pending) {
      const [id]=input.pending;
      assert.equal(input.pending.length,1);
      assert.equal(input.records.find(r=>r.id===id).text,'Please include a public link too');
      assert.deepEqual(historyFormat(input).schema.required,[id]);
      assert.ok(input.records.every(r=>r.type==='message'));
      return {raw:answer ? {[id]:answer} : {},tokens:1};
    }
    if (input.proposals) return {raw:group([requestStep(input.seeds[0])]),tokens:1};
    return {raw:simulate(input),tokens:1};
  }});
  await assert.rejects(reconcile(),/invalid_assessment/);
  await assert.rejects(reconcile('guess'),/invalid_assessment/);
  const kept=(await reconcile('keep')).goals[0];
  assert.deepEqual(kept.main,[21,22]);
  assert.equal(kept.steps[1].kind,'add');
  assert.ok(!Object.hasOwn(kept,'pending'));
  const context=(await reconcile('context')).goals[0];
  assert.deepEqual(context.main,[21]);
  assert.equal(context.steps[1].kind,'context');
  const excluded=(await reconcile('exclude')).goals[0];
  assert.deepEqual(excluded.steps.map(s=>s.id),['M21']);
});

test('the selected document retains the final questions without expanding the historical Router read',async t=>{
  const {db,plan}=fixture(t);
  const long='Review my plan. '+'正文 '.repeat(1800)+'Only at the end: verify the migration. https://example.test/private';
  db.prepare('UPDATE connector_events SET content=? WHERE seq IN (1,2)').run(long);
  const p=plan();
  const selected=p.messages.find(m=>m.seq===1);
  assert.equal(selected.text,long);
  assert.equal(p.messages.find(m=>m.seq===2).text,long);
  let actions=0;
  await studyHistory(p,{infer:async(prompt,input)=>{
    if (input.focus) {
      assert.equal(input.focus[0].text,selected.text);
    }
    if (input.action) {
      actions++;
      assert.doesNotMatch(JSON.stringify(input),/verify the migration/);
    }
    if (input.goal) assert.match(JSON.stringify(input.records),/verify the migration/);
    return {raw:simulate(input),tokens:1};
  }});
  assert.ok(actions>0);
  db.prepare('UPDATE connector_events SET content=? WHERE seq=1').run(long+' password: private_canary');
  const retained=plan().messages.find(m=>m.seq===1).text;
  assert.match(retained,/verify the migration/);
  assert.doesNotMatch(retained,/private_canary/);
});

test('a recorded context excerpt never authorises the rest of the original message',async t=>{
  const {plan,message,line,db}=fixture(t);
  message(70,90,'Include references. Unseen private continuation.',{sender:'other'});
  const input=line(1,'Write a guide')+'\n[daemon context message_id=msg1: recent]\n'+
    '- 2026-01-01T10:10Z from=Beth message_id=msg70: Include references.';
  db.prepare('UPDATE activities SET detail_json=? WHERE id=1').run(JSON.stringify({inboundSeqs:[1],input}));
  const views=[];
  const {goals:[g]}=await studyHistory(plan([1]),{infer:async(_,i)=>{
    if (i.seeds) {
      const m=(i.dialogue??i.records).find(m=>m.text?.includes('references'));
      return {raw:group([requestStep(m.id),requestStep(i.seeds[0],'add')]),tokens:1};
    }
    if (i.action) views.push(i);
    return {raw:simulate(i),tokens:1};
  }});
  assert.deepEqual(g.main,[70,1]);
  assert.equal(views[0].records[0].text,'Include references.');
  assert.ok(views[0].confirmedRead.includes(views[0].records[0].id));
  assert.doesNotMatch(JSON.stringify(views),/private continuation/);
});

test('removing one condition leaves the main request eligible for acceptance',async t=>{
  const {plan,message}=fixture(t);
  message(71,119,'Please include references too',{sender:'other'});
  message(72,136,'No references needed. Just deliver the guide.');
  message(73,407,'Guide received and accepted.');
  const {goals:[g]}=await studyHistory(plan([1,71,72,73]),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group(i.seeds.map((id,k)=>requestStep(id,['request','add','withdraw','accept'][k]))),tokens:1};
    if (i.goal) return {raw:{status:'accepted',outcome:statement('Guide received',i.goal.steps.at(-1).id,
      i.records.find(r=>r.type==='send' && r.state==='SENT').id)},tokens:1};
    return {raw:simulate(i),tokens:1};
  }});
  assert.equal(g.assessment.status,'accepted');
});

test('audit stops before a reliable call, not the later input write, send or receipt',async t=>{
  const {db,plan,message,activity,line}=fixture(t);
  const thread='calendar';
  for (const [seq,at,text] of [[74,1010,'Organise a meeting'],[75,1041,'Send the minutes'],[76,1061,'Invite another person']]) {
    message(seq,at,text,{thread});
    activity(30+2*(seq-74)+(seq===76?1:0),seq===74?'agent.turn_started':'agent.steered',seq,at+1,
      {inboundSeqs:[seq],input:line(seq,text,thread)});
  }
  activity(31,'agent.tool_called',74,1040,{toolName:'task_route',toolId:'route',
    input:{trigger_ids:['evt74'],task_id:'t70',role:'owner'}});
  activity(33,'agent.tool_completed',74,1050,{toolName:'task_route',toolId:'route',
    output:'Routed 1 input(s) to t70 as owner'},'COMPLETED');
  activity(34,'agent.tool_called',74,1060,{toolName:'reply_message',toolId:'reply',
    input:{message_id:'msg74',decision_id:'evt74'}});
  activity(36,'agent.tool_completed',74,1080,{toolName:'reply_message',toolId:'reply'},'COMPLETED');
  db.exec(`
    INSERT INTO task_inputs VALUES(37,'t70',74,'owner',1045,NULL,1,1047);
    INSERT INTO task_rounds VALUES('t70',1,74,'done',1018,1120);
    INSERT INTO outbox VALUES(58,74,'message.reply','SENT',1078,1065,1078,
      '{"message_id":"msg74","content":{"text":"I have sent an invitation"}}','lark','room','conv-calendar','out-event');
  `);
  const views=[];
  const {goals:[g]}=await studyHistory(plan([74,75,76]),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group(i.seeds.map((id,k)=>requestStep(id,k?'add':'request'))),tokens:1};
    if (i.action) views.push(i);
    return {raw:simulate(i),tokens:1};
  }});
  const moments=g.rows.filter(e=>e.choice).map(e=>[e.type,e.decisionAt,e.decisionActivity,e.at]);
  assert.deepEqual(moments,[['assign',1040,31,1045],['send',1060,34,1078]]);
  assert.equal(views.length,2);
  const [assign,send]=views;
  assert.doesNotMatch(JSON.stringify(assign),/Send the minutes|Invite another/);
  assert.equal(send.records.at(-1).type,'send');
  assert.equal(send.records.at(-1).state,undefined);
  assert.match(JSON.stringify(send),/Send the minutes/);
  assert.doesNotMatch(JSON.stringify(send),/Invite another/);
});

test('one proven call can have multiple input receipts, but similar calls and uncertain matches stay separate',async t=>{
  const {db,plan,message,activity,line}=fixture(t);
  const thread='team';
  message(81,1010,'Write a schedule',{thread});
  message(82,1015,'Use local dates',{thread,sender:'other'});
  activity(30,'agent.turn_started',82,1020,{inboundSeqs:[81,82],
    input:line(81,'Write a schedule',thread)+'\n'+line(82,'Use local dates',thread)});
  const request=ids=>({trigger_ids:ids.map(s=>'evt'+s),task_id:'t80',role:'owner'});
  function route(id,ids) {
    const tool={toolName:'task_route',toolId:'route'+id};
    activity(id,'agent.tool_called',82,1040,{...tool,input:request(ids)});
    activity(id+1,'agent.tool_completed',82,1050,{...tool,output:'Routed '+ids.length+' input(s) to t80 as owner'},'COMPLETED');
  }
  route(31,[81,82]);
  db.exec(`
    INSERT INTO task_inputs VALUES(40,'t80',81,'owner',1045,NULL,1,1047),(41,'t80',82,'owner',1045,NULL,1,1047),
      (42,'t81',81,'owner',1150,NULL,1,1155);
    INSERT INTO task_rounds VALUES('t80',1,81,'done',1045,1100),('t81',1,81,'done',1150,1190);
  `);
  const views=[];
  const {goals:[g]}=await studyHistory(plan([81,82]),{infer:async(_,i)=>{
    if (i.seeds) return {raw:group(i.seeds.map((id,k)=>requestStep(id,k?'add':'request'))),tokens:1};
    if (i.action) views.push(i);
    return {raw:simulate(i),tokens:1};
  }});
  const choices=g.rows.filter(r=>r.choice && r.type==='assign');
  assert.deepEqual(choices.map(e=>e.task),['t80','t81']);
  assert.deepEqual(choices[0].seqs,[81,82]);
  assert.deepEqual(choices[0].inputs.map(i=>[i.id,i.seq]),[[40,81],[41,82]]);
  assert.deepEqual(views.map(i=>i.records.at(-1).inputs.length),[2,1]);
  const dispatches=()=>localTimeline(plan([81,82])).rows.filter(e=>e.type==='assign' && e.task==='t80');
  route(33,[81,82]);
  assert.ok(dispatches().every(e=>e.ambiguousTime && !e.decisionActivity));
  db.exec("DELETE FROM activities WHERE id>=31");
  route(31,[81]);
  route(33,[82]);
  assert.deepEqual(dispatches().map(e=>e.decisionActivity),[31,33]);
});

async function serverFixture(t,respond) {
  const f=fixture(t),historyDir=join(f.root,'separate'),old=join(f.root,'analysis','lifecycle'),config=join(f.root,'agents.json');
  mkdirSync(old,{recursive:true});
  writeFileSync(join(old,'original.txt'),'prior analysis');
  writeFileSync(config,JSON.stringify({version:1,defaultInstance:'demo',env:{},agents:[{
    id:'demo',displayName:'Local',channel:'lark',profile:'demo',port:1,model:'mock',
    dataDir:f.agent.dataDir,workspace:join(f.root,'work'),ovConfig:join(f.root,'ov.json'),
  }]}));
  const packets=[];
  const fetchImpl=async(url,init)=>{
    assert.equal(url,arkEndpoint);
    assert.equal(init.headers.Authorization,'Bearer test-key');
    const body=JSON.parse(init.body);
    assert.equal(body.store,false);
    assert.equal(body.model,ep);
    assert.equal(body.tools,undefined);
    const payload=JSON.parse(body.input[1].content);
    packets.push(payload);
    const result=await respond(payload,init);
    return Response.json({status:'completed',usage:{total_tokens:11},
      output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
  };
  const server=await createConsoleServer({port:0,apiKey:null,host:'127.0.0.1',readOnly:true,
    env:{HOME:f.root,OV_SUPERAGENT_CONFIG:config},archiveWindow:{start,end},
    qualityAnalysis:{fetchImpl,historyDir}});
  t.after(()=>server.close());
  const origin=new URL(server.url).origin;
  const client=createConsoleClient({baseUrl:origin,fetch:(url,init)=>fetch(url,{...init,headers:{...init.headers,origin}})});
  const api=client.instance('demo').analysis.history;
  const call=(action,props={})=>api({action,...props});
  async function done(){
    for(let i=0;i<120;i++) {
      const {job}=await call('status');
      if (job && !['running','stopping'].includes(job.state)) return job;
      await delay(12);
    }
    assert.fail('job did not complete');
  }
  return {...f,origin,client,old,historyDir,packets,call,done};
}

test('Ark settings are shared within a page session, isolated from console sign-in and clearable',()=>{
  const values=new Map([['superagent-console-key','login']]);
  const store={getItem:k=>values.get(k),setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
  const first=arkSession(store);
  first.ep.write(' '+ep+' ');
  first.key.write(' sample-key ');
  const second=arkSession(store);
  assert.deepEqual([second.ep.read(),second.key.read()],[ep,'sample-key']);
  assert.equal(arkSession(browserStorage(()=>null)).key.read(),'');
  second.key.write('replacement');
  assert.equal(first.key.read(),'replacement');
  second.clear();
  assert.deepEqual([first.ep.read(),first.key.read()],['','']);
  assert.deepEqual([...values],[['superagent-console-key','login']]);
  first.ep.write('https://untrusted.invalid');
  first.key.write('invalid key');
  assert.deepEqual([first.ep.read(),first.key.read()],['','']);
  const blocked=arkSession(browserStorage(()=>{throw new Error('storage blocked');}));
  blocked.key.write('temporary');
  assert.equal(blocked.key.read(),'temporary');
  blocked.clear();
  assert.equal(blocked.key.read(),'');
});

test('transport is non-streaming, fixed destination and opt-out of storage, with no tools or secret in body',async () => {
  const prior = {state:'ok'};
  const fetchImpl = async (url,opts) => {
    assert.equal(url,'https://ark.cn-beijing.volces.com/api/v3/responses');
    assert.equal(opts.headers.Authorization,'Bearer test-key');
    assert.equal(opts.redirect,'error');
    assert.doesNotMatch(opts.body,/test-key/);
    const body = JSON.parse(opts.body);
    assert.equal(body.model,ep);
    assert.equal(body.store,false);
    assert.equal(body.tools,undefined);
    assert.deepEqual(body.input.map(i=>i.role),['system','user']);
    return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(prior)}]}],usage:{total_tokens:99}});
  };
  assert.deepEqual(await arkJudge({ep,key:'test-key',fetchImpl})('research',{context:'hello'}),{raw:prior,tokens:99});
  assert.throws(()=>arkJudge({ep,key:''}),/invalid_configuration/);
  assert.throws(()=>arkJudge({key:'test-key',ep:'https://invalid.test'}),/invalid_configuration/);
  const denied = arkJudge({ep,key:'test-key',fetchImpl:async()=>new Response('private provider diagnostic',{status:403})});
  await assert.rejects(denied('research',{}),{message:'http_403'});
});

test('history masks credential values and retains adjacent evidence', () => {
  const context = 'my@example.org ou_12345789 /Users/me/notes 11.22.33.44 @someone\n' +
    'inputTokens=42 API_KEY_ID=resource password_hint=hint\n'+
    '如何修改密码？API Key 是什么？apikey_id_1234567890 username=abc';
  assert.equal(maskText(context),context);
  assert.equal(maskText('token=42 cookie=example secret=word Bearer xxxxxx'),
    'token=[REDACTED] cookie=[REDACTED] secret=[REDACTED] Bearer [REDACTED]');
  assert.equal(maskText('密码：例子，口令=1234。API Key: sample；APIKEY=another'),
    '密码：[REDACTED]，口令=[REDACTED]。API Key: [REDACTED]；APIKEY=[REDACTED]');
  const json=JSON.stringify({password:'a "quoted" value',apiKey:'a,b&c',token:'example',inputTokens:42});
  assert.deepEqual(JSON.parse(maskText(json)),{password:'[REDACTED]',apiKey:'[REDACTED]',token:'[REDACTED]',inputTokens:42});
  assert.equal(maskText("export ARK_API_KEY='a b'\nDB_PASSWORD=example"),
    "export ARK_API_KEY='[REDACTED]'\nDB_PASSWORD=[REDACTED]");
  assert.equal(maskText('API-Key: Bearer example --password a&b --api-key example'),
    'API-Key: Bearer [REDACTED] --password [REDACTED] --api-key [REDACTED]');
  assert.equal(maskText('https://user:example@host/path?api_key=test&topic=123&password=xyz#details'),
    'https://user:[REDACTED]@host/path?api_key=[REDACTED]&topic=123&password=[REDACTED]#details');
  assert.equal(maskText('密码是example。password="partial'),'密码是[REDACTED]。password="[REDACTED]');
});

test('history distinguishes current Ark keys and legacy credentials from IDs', () => {
  const id='00000000-1111-2222-3333-444444444444';
  const text='模型 ark-code-latest ep-123-test，任务 '+id+'，请求 Bearer '+id+'\n'+
    '方舟 Key：'+id+'，原文 ark-'+id+'-demo.key_v2-x，下一句';
  const result='模型 ark-code-latest ep-123-test，任务 '+id+'，请求 Bearer [REDACTED]\n'+
    '方舟 Key：[REDACTED]，原文 [REDACTED]，下一句';
  assert.equal(maskText(text),result);
  assert.equal(maskText(result),result);
  assert.equal(maskText('API Key '+id+'，trace='+id),'API Key [REDACTED]，trace='+id);
  assert.equal(maskText('API key is '+id),'API key is [REDACTED]');
  assert.equal(maskText('sk-'+'x'.repeat(24)+' ark-'+id+'-last. Next'),'[REDACTED] [REDACTED]. Next');
});

test('history masks credentials before preview, Ark requests and persistence',async t=>{
  const {db,line,call,done,packets,historyDir}=await serverFixture(t,simulate);
  const id='00000000-1111-2222-3333-444444444444';
  const request='@Alice 密码：password-canary，见 https://example.org/a Bearer bearer-canary ghp_canary1234567890 '+
    'AKLTcanary1234567890 app_secret=app-canary access_token=token-canary xoxb-canary-1234567890';
  const recall=[
    '记录 ark-'+id+'-suffix.canary_1-2 保留召回',
    'SecretAccessKey=key-canary',
    'Cookie: session=sid-canary; csrf=csrf-canary',
    '密钥：key-canary 令牌=token-canary',
    '-----BEGIN PRIVATE KEY-----\npem-canary\n-----END PRIVATE KEY-----',
  ].join('\n');
  const input=line(1,request)+'\n[daemon preferences message_id=msg1: preferences]\n'+
    '<memory who="sender" type="preferences">\nARK_API_KEY='+id+' 保留偏好\n</memory>\n'+
    '[daemon recall event=evt1: recall]\n<memory type="facts" uri="viking://~/a">\n'+
    recall+'\n</memory>';
  db.prepare('UPDATE connector_events SET content=? WHERE seq=1').run(request);
  db.prepare('UPDATE activities SET detail_json=? WHERE id=1').run(JSON.stringify({input,inboundSeqs:[1]}));
  const p=await call('prepare',{days:7,seqs:[1]});
  const visible='@Alice 密码：[REDACTED]，见 https://example.org/a Bearer [REDACTED] [REDACTED] '+
    '[REDACTED] app_secret=[REDACTED] access_token=[REDACTED] [REDACTED]';
  assert.equal(p.messages.find(m=>m.seq===1).text,visible);
  const memory=['ARK_API_KEY=[REDACTED] 保留偏好','记录 [REDACTED] 保留召回\n'+
    'SecretAccessKey=[REDACTED]\nCookie: [REDACTED]\n密钥：[REDACTED] 令牌=[REDACTED]\n[REDACTED]'];
  assert.deepEqual(p.rows.find(e=>e.id==='A1').direct[0].memory.map(m=>m.text),memory);
  await call('start',{id:p.id,ep,key:'test-key',confirm:true});
  const job=await done();
  assert.equal(job.state,'done');
  const review=packets.find(i=>i.action && i.records.some(r=>r.memory));
  assert.equal(review.records.find(r=>r.memory).text,visible);
  assert.deepEqual(review.records.find(r=>r.memory).memory.map(m=>m.text),memory);
  const file=join(historyDir,readdirSync(historyDir)[0],job.saved+'.json');
  const reopened=await call('open',{id:job.saved});
  for (const item of [p,packets,readFileSync(file,'utf8'),reopened]) {
    assert.doesNotMatch(JSON.stringify(item),/canary|00000000-1111/);
  }
  assert.equal(db.prepare('SELECT content FROM connector_events WHERE seq=1').get().content,request);
});

test('listing and opening a legacy study masks credentials without changing the file',async t=>{
  const {call,done,historyDir}=await serverFixture(t,simulate);
  const p=await call('prepare',{days:7,seqs:[1]});
  await call('start',{id:p.id,ep,key:'test-key',confirm:true});
  const {saved}=await done();
  const file=join(historyDir,readdirSync(historyDir)[0],saved+'.json');
  const old=JSON.parse(readFileSync(file,'utf8'));
  old.goals[0].name='@Alice 密码：legacy-example Bearer legacy-example';
  old.goals[0].rows[0].text='apiKey=old-example SecretAccessKey=old-example';
  const raw=JSON.stringify(old);
  writeFileSync(file,raw);
  const list=await call('list',{days:7});
  assert.equal(list.items[0].goals[0].name,'@Alice 密码：[REDACTED] Bearer [REDACTED]');
  const study=await call('open',{id:saved});
  assert.equal(study.goals[0].rows[0].text,'apiKey=[REDACTED] SecretAccessKey=[REDACTED]');
  assert.equal(readFileSync(file,'utf8'),raw);
});

test('task history labels explain blocked actions and keep report and delivery states separate', () => {
  assert.equal(factLabel({type:'blocked',state:'stale_decision'}),translate('操作被拦截')+' · '+translate('收到新消息，需要重新判断'));
  assert.equal(factLabel({type:'decision',state:'delivered'}),translate('Router 记录')+' · '+translate('已决定发送'));
  assert.equal(factLabel({type:'send',state:'SENT'}),translate('助手回复')+' · '+translate('已发送'));
  assert.equal(factLabel({type:'report',state:'needs_user'}),translate('Worker 报告')+' · '+translate('需要用户补充'));
  assert.equal(factLabel({type:'report',state:'new_code'}),translate('Worker 报告')+' · '+translate('状态未知'));
});

test('quality serves only rules and cannot run or delete a message study',async t=>{
  const {origin,client,old,packets,call}=await serverFixture(t,()=>assert.fail('unexpected model call'));
  const instance=client.instance('demo');
  assert.deepEqual(Object.keys(instance.analysis),['history']);
  const base=origin+'/api/instances/demo/quality';
  const legacy=join(old,'lifecycle.json');
  writeFileSync(legacy,'unreadable legacy data');
  const data=await instance.quality(7);
  assert.ok(data.messages>0 && data.audit.length>0);
  for (const key of ['studies','study','lifecycleStudy','feedbackSeqs']) assert.ok(!(key in data));
  assert.deepEqual(await (await fetch(base+'?days=7&mode=overview&study=old')).json(),data);
  assert.equal((await fetch(base+'/analysis')).status,404);
  for (const endpoint of ['counts','preview','start','cancel','cleanup']) {
    const response=await fetch(base+'/analysis/'+endpoint,{method:'POST',headers:{origin,'content-type':'application/json'},
      body:JSON.stringify({confirm:true,study:'all'})});
    assert.equal(response.status,405,endpoint);
  }
  assert.equal(readFileSync(legacy,'utf8'),'unreadable legacy data');
  assert.deepEqual((await call('list',{days:7})).items,[]);
  assert.deepEqual(packets,[]);
});

test('a normal Console has no batch routes even when local analysis is enabled',async t=>{
  const server=await createConsoleServer({port:0,host:'127.0.0.1',apiKey:null});
  t.after(()=>server.close());
  const {origin}=new URL(server.url);
  const base=origin+'/api/instances/demo/quality/analysis';
  for (const endpoint of ['counts','preview','start','cancel','cleanup']) {
    const response=await fetch(base+'/'+endpoint,{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'});
    assert.equal(response.status,404,endpoint);
    assert.equal((await response.json()).error,'not_found');
  }
});

test('Ark receives a strict schema limited to the IDs of each independent request',async t=>{
  const phases=new Set();
  const {call,done}=await serverFixture(t,(input,init)=>{
    const body=JSON.parse(init.body);
    assert.equal(body.max_output_tokens,4096);
    assert.equal(body.temperature,0);
    const format=body.text.format;
    assert.equal(format.type,'json_schema');
    assert.equal(format.strict,true);
    const {properties,required,additionalProperties}=format.schema;
    assert.deepEqual(Object.keys(properties),required);
    assert.equal(additionalProperties,false);
    if (input.seeds) {
      phases.add(input.dialogue?'group':'check');
      const ids=(input.dialogue??input.records).filter(r=>r.type==='message').map(r=>r.id);
      assert.equal(properties.goals.items.required[0],'question');
      const step=properties.goals.items.properties.steps.items;
      assert.deepEqual(new Set(step.properties.id.enum),new Set(ids));
      assert.deepEqual(step.properties.id.enum.slice(0,input.seeds.length),input.seeds);
      assert.deepEqual(input.focus.map(m=>m.id),input.seeds);
      assert.deepEqual(properties.unrelated.items.enum,input.seeds);
      assert.equal(!!properties.excluded,!!input.proposals);
      if (input.proposals) assert.deepEqual(new Set(properties.excluded.items.enum),new Set(ids));
    } else if (input.action) {
      phases.add('decision');
      assert.deepEqual(properties.evidence.items.enum,input.records.map(r=>r.id));
      assert.deepEqual(properties.verdict.enum,['reasonable','risk','insufficient']);
      assert.doesNotMatch(JSON.stringify(format),/milestones|accepted|outcome/);
    } else {
      phases.add('outcome');
      assert.ok(properties.missing.anyOf.some(v=>v.type==='null'));
      assert.deepEqual(properties.status.enum,input.statusOptions);
      assert.ok(!input.statusOptions.includes('accepted'));
      assert.ok(properties.feedback.items.properties.id.enum.every(id=>!input.background.includes(id)));
    }
    return simulate(input);
  });
  const p=await call('prepare',{days:7,seqs:[1]});
  await call('start',{id:p.id,ep,key:'test-key',confirm:true});
  assert.equal((await done()).state,'done');
  assert.deepEqual([...phases],['group','check','decision','outcome']);
});

test('fall back only for the explicitly rejected option, within the same study and retry budget',async()=>{
  const input={seeds:['M1'],dialogue:[{type:'message',id:'M1'}]};
  const make=param=>{
    const seen=[],temperatures=[];
    const infer=arkJudge({ep,key:'test-key',responseFormat:historyFormat,temperature:0,fetchImpl:async(_,init)=>{
      const body=JSON.parse(init.body);
      seen.push(body.text?.format.type);
      temperatures.push(body.temperature);
      if (seen.length===1) return Response.json({error:{param,message:'private diagnostic'}},{status:400});
      assert.doesNotMatch(JSON.stringify(body),/private diagnostic/);
      return Response.json({status:'completed',output:[{type:'message',content:[{type:'output_text',text:'{}'}]}]});
    }});
    return {seen,temperatures,run:()=>inferStep(infer,'Use JSON',input,v=>v)};
  };
  const supported=make('text.format');
  assert.equal((await supported.run()).calls,2);
  assert.equal((await supported.run()).calls,1);
  assert.deepEqual(supported.seen,['json_schema',undefined,undefined]);
  assert.deepEqual(supported.temperatures,[0,0,0]);
  const fixed=make('temperature');
  assert.equal((await fixed.run()).calls,2);
  assert.equal((await fixed.run()).calls,1);
  assert.deepEqual(fixed.seen,['json_schema','json_schema','json_schema']);
  assert.deepEqual(fixed.temperatures,[0,undefined,undefined]);
  const other=make('model');
  await assert.rejects(other.run(),/http_400/);
  assert.deepEqual(other.seen,['json_schema']);
});

test('an invalid optional annotation is corrected once, then omitted without losing a supported outcome',async t=>{
  const prompts=[];
  const {call,done}=await serverFixture(t,(input,init)=>{
    const raw=simulate(input);
    if (!input.goal) return raw;
    prompts.push(JSON.parse(init.body).input[0].content);
    return {...raw,missing:prompts.length===1?'bad_private_detail':statement('invented','E9999')};
  });
  const p=await call('prepare',{days:7,seqs:[1]});
  await call('start',{id:p.id,ep,key:'test-key',confirm:true});
  const job=await done();
  assert.equal(job.state,'done');
  assert.equal(prompts.length,2);
  assert.match(prompts[1],/missing 格式或引用错误/);
  assert.doesNotMatch(prompts[1],/bad_private_detail/);
  const saved=await call('open',{id:job.saved});
  const summary=saved.goals[0].assessment;
  assert.equal(summary.status,'sent');
  assert.deepEqual(summary.omitted,['missing']);
  assert.equal(summary.missing,null);
  assert.ok(summary.outcome.evidence.includes('S10'));
  assert.doesNotMatch(JSON.stringify(saved),/bad_private_detail|invented|E9999/);
});

test('a corrected annotation replaces the whole answer and invalid prose cannot create an issue',async t=>{
  const {plan}=fixture(t);
  let badAction,attempts=0,verdicts=0;
  const {goals:[g]}=await studyHistory(plan(),{infer:async(_,input)=>{
    let raw=simulate(input);
    if (input.action && (badAction??=input.action)===input.action) {
      verdicts++;
      raw={...raw,verdict:'unknown_verdict',reason:'discard this guess'};
    }
    if (input.goal) {
      assert.equal(input.checks.find(c=>c.id===badAction).verdict,'insufficient');
      assert.doesNotMatch(JSON.stringify(input),/discard this guess/);
      if (++attempts===1) raw={...raw,cost:statement('first response',input.goal.steps[0].id),missing:{}};
      else raw={...raw,missing:statement('No sign-off',...raw.outcome.evidence)};
    }
    return {raw,tokens:1};
  }});
  assert.equal(verdicts,2);
  assert.equal(attempts,2);
  assert.equal(g.assessment.omitted,undefined);
  assert.equal(g.assessment.cost,null);
  assert.equal(g.assessment.missing.text,'No sign-off');
  assert.equal(g.checks.filter(c=>c.verdict==='insufficient').length,1);
});

test('opening two history links keeps each preview independent, including after a failed read',async t=>{
  const {packets,call}=await serverFixture(t,simulate);
  const preview=seq=>call('prepare',{days:7,seqs:[seq]});
  const [a,b]=await Promise.all([preview(1),preview(5)]);
  assert.deepEqual(a.main,[1]);
  assert.deepEqual(b.main,[5]);
  assert.notEqual(a.id,b.id);
  const [invalid,valid]=await Promise.allSettled([preview(99999),preview(1)]);
  assert.equal(invalid.reason.code,'history_scope');
  assert.deepEqual(valid.value.main,[1]);
  assert.deepEqual(packets,[]);
});

test('saved reviews can be found by a later requirement but not by background messages or actions',async t=>{
  const {call,done,packets}=await serverFixture(t,simulate);
  const p=await call('prepare',{days:7,seqs:[1]});
  await call('start',{id:p.id,ep,key:'test-key',confirm:true});
  const {saved}=await done();
  const before=packets.length;
  const matching=async (start,end)=>(await call('list',{start,end})).items.map(item=>item.id);
  assert.deepEqual(await matching(100,101),[saved]); // Original seed.
  assert.deepEqual(await matching(200,230),[saved]); // #2 adds a requirement after the seed.
  assert.deepEqual(await matching(230,250),[]); // #3 is background only.
  assert.deepEqual(await matching(285,311),[]); // Report and send.
  const item=await call('open',{id:saved});
  assert.deepEqual([item.start,item.end,item.seqs],[p.start,p.end,[1]]);
  assert.deepEqual(item.goals[0].main,[1,2]);
  assert.equal(packets.length,before);
});

test('read-only local API previews, confirms one scoped run, reopens and removes only its own study',async t=>{
  const {historyDir,old,packets,call,done,file,origin,client,db}=await serverFixture(t,simulate);
  const savedBefore=readFileSync(file);
  const p=await call('prepare',{days:7,seqs:[1]});
  const legacy=await call('prepare',{days:7,seqs:[1],wide:false});
  assert.equal(Object.hasOwn(p,'wide'),false);
  assert.equal(legacy.wide,false);
  assert.deepEqual(legacy.rows,p.rows);
  assert.deepEqual(legacy.messages,p.messages);
  assert.ok(p.estimate.chunks);
  assert.deepEqual((await call('list',{days:7})).items,[]);
  assert.ok((await call('inspect',{id:p.id,seq:2})).events.length);
  assert.deepEqual(packets,[]);
  const run={id:p.id,ep,key:'test-key',confirm:true};
  const invalid=async (action,props,code='invalid_analysis')=>assert.rejects(call(action,props),e=>e.code===code);
  await invalid('prepare',{days:7,seqs:[1],flags:{unanswered:1}});
  await invalid('prepare',{days:7,seqs:[1],review:{verdict:'risk'}});
  await invalid('start',{...run,input:'fake'});
  await invalid('start',{...run,ep:'wrong_name'},'invalid_configuration');
  await invalid('start',{...run,key:''},'analysis_key_required');
  await invalid('start',{...run,confirm:false});
  await invalid('point',{id:p.id,seq:1,activity:14});
  await invalid('play',run);
  await invalid('prepare',{days:7,seqs:[1,2]});
  await invalid('prepare',{days:7,seqs:[1],wide:true});
  await invalid('prepare',{days:7,seqs:[1],wide:'false'});
  await invalid('prepare',{days:7,seqs:[1,2],wide:false});
  await invalid('start',{...run,wide:false});
  await invalid('open',{id:'../old'});
  assert.equal(createConsoleClient({baseUrl:origin,source:'another'}).instance('demo').analysis,null);
  const http=origin+'/api/instances/demo/quality/analysis/history';
  for (const headers of [{},{origin:'https://external.invalid'},{origin,'x-forwarded-for':'127.0.0.1'}]) {
    const res=await fetch(http,{method:'POST',headers:{'content-type':'application/json',...headers},body:'{"action":"status"}'});
    assert.equal(res.status,403);
  }
  assert.deepEqual(packets,[]);
  await call('start',run);
  const result=await done();
  assert.equal(result.state,'done',JSON.stringify(result));
  assert.equal(result.tokens,packets.length*11);
  assert.equal(result.calls,packets.length);
  assert.ok(result.calls<=p.estimate.limit);
  await invalid('start',run,'preview_expired');
  const {items,window}=await call('list',{days:7});
  assert.equal(items.length,1);
  assert.equal(window.start,p.start);
  assert.equal(window.end,p.end);
  assert.deepEqual((await call('list',{start:250,end:500})).items,[]);
  const id=items[0].id;
  const read=await call('open',{id});
  assert.equal(read.goals[0].assessment.status,'sent');
  assert.deepEqual(items[0].goals[0].main,read.goals[0].main);
  const stored=join(historyDir,readdirSync(historyDir)[0],id+'.json');
  assert.doesNotMatch(readFileSync(stored,'utf8'),/test-key|hidden_payload|hidden_memory|private_message|unsent_draft/);
  if (process.platform!=='win32') assert.equal(statSync(stored).mode & 0o777,0o600);
  assert.equal((await call('list',{days:7})).items.length,1);
  assert.deepEqual(readFileSync(file),savedBefore);
  await invalid('remove',{id,confirm:false});
  assert.deepEqual(await call('remove',{id,confirm:true}),{removed:true});
  assert.equal((await call('list',{days:7})).items.length,0);
  assert.equal(readFileSync(join(old,'original.txt'),'utf8'),'prior analysis');
});

test('resuming a failed study requires confirmation and reuses only validated steps in the same preview',async t=>{
  let decisions=0;
  const {call,done,packets}=await serverFixture(t,input=>{
    if (input.action && ++decisions>=2 && decisions<=3) {
      return {...vote(input),evidence:['invented_private_reference'],reason:'private_bad_answer'};
    }
    return simulate(input);
  });
  const p=await call('prepare',{days:7,seqs:[1]});
  const run={id:p.id,ep,key:'test-key',confirm:true};
  await assert.rejects(call('resume',{id:p.id}),e=>e.code==='preview_expired');
  await call('start',run);
  const failed=await done();
  assert.deepEqual([failed.state,failed.error,failed.stage,failed.step,failed.problem],
    ['failed','invalid_assessment','decision',2,'evidence']);
  assert.equal(failed.retry.steps,packets.length-2);
  assert.equal(failed.calls,packets.length);
  assert.equal(failed.tokens,packets.length*11);
  assert.deepEqual(packets.at(-1),packets.at(-2));
  assert.deepEqual((await call('list',{days:7})).items,[]);
  const id=failed.retry.id;
  const retry=await call('resume',{id});
  assert.deepEqual(retry.messages,p.messages);
  assert.deepEqual(retry.resume,{model:ep,steps:failed.retry.steps});
  assert.doesNotMatch(JSON.stringify([failed,retry]),/test-key|invented_private_reference|private_bad_answer|checkpoint/);
  await assert.rejects(call('start',run),e=>e.code==='preview_expired');
  await assert.rejects(call('start',{...run,id,ep:'ep-new-model'}),e=>e.code==='invalid_configuration');
  await assert.rejects(call('start',{...run,id,confirm:false}),e=>e.code==='invalid_analysis');
  assert.equal(packets.length,failed.calls);
  await call('start',{...run,id});
  const finished=await done();
  assert.equal(finished.state,'done');
  assert.equal(finished.reused,failed.retry.steps);
  assert.deepEqual(packets[failed.calls],packets[failed.calls-1]);
  assert.equal(packets.filter(p=>p.dialogue).length,1);
  assert.equal(finished.calls,packets.length-failed.calls);
  const saved=await call('open',{id:finished.saved});
  assert.equal(saved.calls,packets.length);
  assert.equal(saved.tokens,packets.length*11);
  assert.equal(saved.goals[0].assessment.status,'sent');
  assert.doesNotMatch(JSON.stringify(saved),/test-key|invented_private_reference|private_bad_answer|checkpoint/);
  await assert.rejects(call('start',{...run,id}),e=>e.code==='preview_expired');
  await assert.rejects(call('resume',{id}),e=>e.code==='preview_expired');
});

test('stopping an analysis prevents follow-up calls and committing partial results',async t=>{
  const {call,done,packets}=await serverFixture(t,(_,init)=>new Promise((_,reject)=>{
    init.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
  }));
  const p=await call('prepare',{days:7,seqs:[1]});
  const args={id:p.id,ep,key:'test-key',confirm:true};
  const {job}=await call('start',args);
  await assert.rejects(call('start',args),e=>e.code==='analysis_busy');
  await call('cancel',{id:job.id});
  assert.equal((await done()).state,'stopped');
  assert.equal(packets.length,1);
  assert.deepEqual((await call('list',{days:7})).items,[]);
});

test('task history keeps scoped preference and recall text through the decision cutoff', async t => {
  const {db,plan,line,activity}=fixture(t);
  db.exec(`ALTER TABLE connector_events ADD COLUMN event_json TEXT;
    UPDATE connector_events SET event_json='{"actor":{"name":"Alice"}}' WHERE seq=1;`);
  const owner='主人偏好'.repeat(1500);
  const sender='只回答 DSH 和 dspk。@Alice https://example.org/a';
  const memory=(id,text)=>'[daemon preferences message_id=msg'+id+': standing preferences for this line]\n'+
    '<memory who="owner" type="preferences">\n'+owner+'\n</memory>\n'+
    '<memory who="sender" type="preferences">\n'+text+'\n</memory>\n'+
    '[daemon recall event=evt'+id+': OpenViking memory that may bear on this line]\n'+
    '<memory type="facts" uri="viking://~/a">\nrecalled document\n</memory>';
  const input=line(1,'Original request')+'\n'+memory(1,sender)+'\n'+line(8,'private')+'\n'+memory(8,'private peer');
  db.prepare('UPDATE activities SET detail_json=? WHERE id=1').run(JSON.stringify({input,inboundSeqs:[1,8]}));
  activity(800,'agent.steered',1,799,{input:line(1,'Later')+'\n'+memory(1,'future preference'),inboundSeqs:[1]});
  const p=plan();
  const first=localTimeline(p).rows.find(e=>e.id==='A1');
  assert.deepEqual(first.direct[0].memory.map(m=>m.text),[owner,sender,'recalled document']);
  assert.doesNotMatch(JSON.stringify(p),/private peer/);
  let checked=false;
  await studyHistory(p,{infer:async(_,i)=>{
    if (i.action && !checked) {
      const m=i.records.find(r=>r.memory);
      assert.equal(m.sender,'Alice');
      assert.deepEqual(m.memory.map(b=>b.text),[owner,sender,'recalled document']);
      assert.doesNotMatch(JSON.stringify(i),/future preference|private peer/);
      checked=true;
    }
    return {tokens:1,raw:simulate(i)};
  }});
  assert.ok(checked);
});

test('budget includes the whole packet without the old 52,000-character cliff', () => {
  const preference = 'a'.repeat(990)+'只回答项目相关问题。';
  const input = {action:'E1',records:[
    {id:'M1',memory:[{kind:'preferences',text:preference}]},
    {id:'E1',inputs:['M1'],text:''},
  ]};
  for (const length of [52000,52001]) {
    input.records[1].text='';
    input.records[1].text='文'.repeat(length-JSON.stringify(input).length);
    assert.equal(JSON.stringify(input).length,length);
    assert.equal(fitHistoryInput(input),input);
    assert.equal(input.records[0].memory[0].text,preference);
  }
});

test('oversized requests budget escaped JSON, nested evidence, and actual memory before background', () => {
  const text='start\n'+'⚡️"\n文🚀'.repeat(31000)+'\nend';
  const memory=[{kind:'preferences',text:'规则'.repeat(2500)},{kind:'recall',text:'背景'.repeat(4000),clipped:true}];
  const input={action:'E1',confirmedRead:['M1'],records:[
    {id:'M1',text:'核对项目'.repeat(200),memory},
    {id:'M2',text,excerpts:[{id:'M2',text}],deltas:[{net:41}]},
    {id:'E1',inputs:['M1'],text:'delivered'},
  ]};
  const fitted=fitHistoryInput(input);
  assert.ok(materialTokens(fitted)<=historyInputTokens);
  assert.deepEqual(fitted.records[0],input.records[0]);
  assert.deepEqual(fitted.records.at(-1),input.records.at(-1));
  assert.equal(fitted.records[1].deltas,undefined);
  for (const part of [fitted.records[1],fitted.records[1].excerpts[0]]) {
    assert.ok(part.text.isWellFormed());
    assert.ok(part.text.startsWith('start') && part.text.endsWith('end'));
    assert.equal(part.clipped,true);
  }
  assert.equal(input.records[1].text,text);
  assert.deepEqual(fitHistoryInput(input),fitted);
  assert.throws(()=>fitHistoryInput({records:[],metadata:text.repeat(2)}),/history_too_large/);
});

test('a repeated focus gives up the duplicate before shortening the original', () => {
  const text='长'.repeat(90000);
  const input={seeds:['M1'],focus:[{id:'M1',text}],dialogue:[{id:'M1',text}]};
  const fitted=fitHistoryInput(input);
  assert.deepEqual(fitted.focus,[{id:'M1'}]);
  assert.equal(fitted.dialogue[0].text,text);
  assert.equal(input.focus[0].text,text);
  assert.ok(materialTokens(fitted)<=historyInputTokens);
});

test('short evidence is not discarded at 60 decisions or 120 overview rows',async t=>{
  const {plan}=fixture(t);
  const p=plan();
  for (let n=0;n<132;n++) p.events.push({type:'send',state:'SENT',id:'S'+(200+n),target:3,seqs:[3],
    text:'Parallel reply '+n,at:300+n/2});
  let decisions=0, overview=0;
  await studyHistory(p,{infer:async(_,input)=>{
    assert.ok(materialTokens(input)<=historyInputTokens);
    if (input.action) decisions=Math.max(decisions,input.records.length);
    if (input.goal) overview=input.records.filter(r=>r.text?.startsWith('Parallel reply')).length;
    return {raw:simulate(input),tokens:1};
  }});
  assert.ok(decisions>120);
  assert.equal(overview,132);
});

test('oversized historical preferences keep their ends and never displace the direct input',async t=>{
  const {db,plan,line}=fixture(t);
  const owner='首条规则'+'业务'.repeat(90000)+'最后一条规则';
  const sender='只回答当前项目的问题。';
  const input=line(1,'Original request')+'\n[daemon preferences message_id=msg1: standing preferences for this line]\n'+
    '<memory who="owner" type="preferences">\n'+owner+'\n</memory>\n'+
    '<memory who="sender" type="preferences">\n'+sender+'\n</memory>';
  db.prepare('UPDATE activities SET detail_json=? WHERE id=1').run(JSON.stringify({input,inboundSeqs:[1]}));
  const reason='原任务只要求整理资料。'.repeat(90)+'请重新安排。';
  db.prepare('UPDATE activities SET summary=? WHERE id=11').run('t2 handed back 1: '+reason);
  const p=plan();
  let checked=false, handback=false;
  await studyHistory(p,{infer:async(prompt,body)=>{
    assert.ok(materialTokens(body)<=historyInputTokens);
    if (body.action && body.records.at(-1).type==='handback') {
      assert.equal(body.records.at(-1).text,reason);
      handback=true;
    }
    const message=body.records?.find(r=>r.memory);
    if (message) {
      assert.ok(body.action);
      assert.match(prompt,/clipped/);
      assert.equal(message.text,'Original request');
      assert.equal(message.memory[0].clipped,true);
      assert.ok(message.memory[0].text.startsWith('首条规则') && message.memory[0].text.endsWith('最后一条规则'));
      assert.equal(message.memory[1].text,sender);
      checked=true;
    }
    return {raw:simulate(body),tokens:1};
  }});
  assert.ok(checked && handback);
  assert.ok(localTimeline(p).rows.find(r=>r.id==='A1').direct[0].memory[0].text===owner);
});

test('derived counts can be omitted without marking a complete message as clipped',()=>{
  const text='+128/-4 '.repeat(24000);
  const deltas=Array.from({length:24000},()=>({excerpt:'+128/-4',net:124}));
  const result=fitHistoryInput({records:[{id:'E1',text,deltas}]});
  assert.ok(result.records[0].text===text);
  assert.equal(result.records[0].clipped,undefined);
  assert.equal(result.records[0].deltas,undefined);
  assert.ok(materialTokens(result)<=historyInputTokens);
});
