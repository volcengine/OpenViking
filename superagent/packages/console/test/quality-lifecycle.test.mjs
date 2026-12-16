// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { screeningHref } from '../console/quality-range.js';
import { intersection } from '../console/quality-rules.js';
import { assessmentParts, assessmentText, comparisonPairs, deviations, eventName, screeningCounts, ruleBreakdown } from '../console/quality-life.js';
import { t } from '../console/i18n.js';
import { checkCounter, counterPacket, extraRecords } from '../src/console/quality-counter.mjs';
import { withDatabase } from '../src/console/instance.mjs';
import { qualityReader } from '../src/console/quality.mjs';
import { addressedTo, buildEpisode, episodeInput, maskText, reportExcerpt } from '../src/console/quality-episode.mjs';
import { arkJudge, checkPrior, checkReview, judgeEpisode, protocol } from '../src/console/quality-judge.mjs';
import { evaluationSeed, runStudy, selectCases } from '../src/console/quality-run.mjs';
import { reportReference, repeatFile, resultFile } from '../src/console/quality-study.mjs';
import { blindBatch } from '../src/console/quality-blind.mjs';
import { createConsoleServer } from '../src/console/server.mjs';
import { createConsoleClient } from '../console/client.js';
import { estimateCalls, parseSequences } from '../console/quality-analysis.js';
import { arkSession } from '../console/quality-settings.js';
import { browserStorage } from '../console/storage.js';
import { traceMatch } from '../console/quality-feedback.js';
import { arkEndpoint, studyId } from '../src/console/quality-config.mjs';
import { checkFeedback, feedbackPacket } from '../src/console/quality-feedback.mjs';

const ep = 'ep-test-research';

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
const hour = 3600_000, at = 6 * hour, cutoff = at+26*hour;
function fixture(t) {
  const archive = mkdtempSync(join(tmpdir(),'quality-lifecycle-'));
  t.after(() => rmSync(archive,{recursive:true,force:true}));
  const dataDir = join(archive,'index');
  const dir = join(archive,'analysis','lifecycle');
  const file = resultFile(dataDir,{analysisDir:dir},studyId(ep));
  mkdirSync(dataDir);
  mkdirSync(join(archive,'raw'));
  writeFileSync(join(archive,'raw','manifest.json'),JSON.stringify({window_start_ms:1,cutoff_ms:cutoff}));
  const db = new DatabaseSync(join(dataDir,'superagent.sqlite3'));
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE connector_events(seq INTEGER PRIMARY KEY,kind,event_id,connector_instance,chat_type,sender_type,
      thread_id,received_at_ms,chat_id,create_time_ms,content,mentions_json,message_type,tenant_key,sender_id,
      message_id,scope_key,parent_id,conv_key);
    CREATE TABLE activities(id INTEGER PRIMARY KEY,kind,inbound_seq,status,occurred_at_ms,detail_json,summary);
    CREATE TABLE decisions(seq,outcome,decided_at_ms,event_id,connector_instance,covered_by);
    CREATE TABLE outbox(id,inbound_seq,action,status,sent_at_ms,created_at_ms,updated_at_ms,payload_json,connector,chat_id,conv_key);
    CREATE TABLE task_inputs(id INTEGER PRIMARY KEY,task_id,seq,role,created_at_ms,handed_back_at_ms,round);
    CREATE TABLE task_rounds(task_id,round,origin_seq,outcome);
    CREATE TABLE task_reports(id,task_id,round,state,summary,draft,created_at_ms);
    CREATE TABLE task_report_deliveries(report_id,outbox_id);
  `);
  const add = db.prepare("INSERT INTO connector_events VALUES (?,'message.created',?,'lark','group','user',?,?,?,9,?,'[]','text','tenant-A',?,?,'scope',NULL,'conv')");
  function event(seq,offset,text,thread = 'thread',sender = 'owner') {
    add.run(seq,'event-'+seq,thread,at+offset,'chat-A',text,sender,'message-'+seq);
  }
  event(1,-4*hour,'quoted parent');
  event(2,-3*hour,'excluded_time');
  event(3,-2500,'excluded_thread','another');
  event(4,-2000,'excluded_tenant');
  event(5,-1800,'excluded_chat');
  event(6,-1500,'recent discussion');
  event(7,-100,'excluded_scope');
  event(8,-50,'excluded_connector');
  event(9,0,'@_user_1 skip allblocks for Alice. https://private.example/path');
  event(10,20000,'follow-up');
  event(11,21000,'excluded_sender','thread','other');
  event(12,23000,'excluded_later','another');
  event(13,hour,'excluded_late');
  event(14,2*hour,'private text');
  event(15,3*hour,'password: do-not-log');
  db.exec(`
    UPDATE connector_events SET tenant_key='tenant-B' WHERE seq=4;
    UPDATE connector_events SET chat_id='chat-B' WHERE seq=5;
    UPDATE connector_events SET scope_key='foreign' WHERE seq=7;
    UPDATE connector_events SET connector_instance='other' WHERE seq=8;
    UPDATE connector_events SET parent_id='message-1',mentions_json='[{"key":"@_user_1","name":"Alice"}]' WHERE seq=9;
    UPDATE connector_events SET chat_type='p2p',thread_id=NULL,chat_id='private' WHERE seq=14;
    INSERT INTO decisions VALUES (9,'silent',${at+2000},'event-9','lark',NULL);
    INSERT INTO task_inputs VALUES
     (1,'t1',9,'owner',${at+1000},NULL,1),(2,'t2',9,'owner',${at+6000},${at+7000},2),
     (3,'t3',9,'owner',${at+24*hour},NULL,5),(4,'t5',6,'owner',${at+500},NULL,1);
    INSERT INTO task_rounds VALUES ('t1',1,9,'done'),('t2',2,9,'dropped'),('t3',5,9,'done');
    INSERT INTO task_reports VALUES(1,'t1',1,'done','internal note。Skipped allblocks。unrelated','secret-draft',${at+3000});
    INSERT INTO task_report_deliveries VALUES(1,1);
    ALTER TABLE task_report_deliveries ADD COLUMN settled_by;
    ALTER TABLE task_report_deliveries ADD COLUMN settled_at_ms;
    ALTER TABLE task_inputs ADD COLUMN seen_at_ms;
    INSERT INTO outbox VALUES
      (1,9,'message.reply','SENT',${at+4000},${at+3500},${at+4000},'{"message_id":"message-9","content":{"text":"finished"}}','lark','chat-A','conv'),
      (2,9,'message.reply','SENT',${at+5000},${at+5000},${at+5000},'{"message_id":"message-5","content":{"text":"excluded_target"}}','lark','chat-B','conv'),
      (3,9,'message.reply','UNCERTAIN',NULL,${at+5300},${at+5300},'{"message_id":"message-9","content":{"text":"never show"}}','lark','chat-A','conv'),
      (4,6,'message.reply','SENT',${at-1000},${at-1000},${at-1000},'{"message_id":"message-6","content":{"text":"earlier reply"}}','lark','chat-A','conv');
    INSERT INTO activities VALUES
      (1,'message.received',9,NULL,${at},'{}',''),
      (2,'agent.turn_started',8,NULL,${at+1},'{"input":"[chat=x event=event-9 mention=other]"}',''),
      (3,'agent.turn_started',8,NULL,${at+2},'{"inboundSeqs":[8,9],"input":"[chat=x event=event-8 mention=other] other\\n[chat=x event=event-9 mention=me] raw-prompt"}',''),
      (4,'task.handed_back',9,NULL,${at+7003},'{"task":"t2"}','t2 handed back 1: already covered'),
      (5,'agent.tool_completed',9,'FAILED',${at+8000},'{"toolName":"openviking_search","output":"private_memory","input":"private_query"}','');
  `);
  const agent = {dataDir};
  const read = (end = cutoff) => withDatabase(agent,r => buildEpisode(r,9,end));
  return {archive,db,agent,file,dir,read};
}

const prior = {intent:'skip one step',speech:'reply',route:'continue',criterion:'do not check allblocks',related:['P1']};
function reviewFor(e) {
  const steps = e.after.filter(v => ['route','reopen','create'].includes(v.type));
  return {verdict:'risk',issue:'routing',reason:'reassigned after completion',
    checks:steps.map(({id},i) => ({id,fit:i ? 'mismatch':'fit',note:'compare input'})),
    evidence:[steps.at(-1).id,e.after.find(v => v.type==='handback').id],followup:[]};
}

test('episodes are fenced by event, tenant, chat, thread, connector, scope, sender, and observation time', t => {
  const {read} = fixture(t);
  const e = read();
  assert.equal(e.addressed,'me');
  assert.match(e.anchor.text,/@本助手/);
  assert.deepEqual(e.before.map(v => v.type),['parent','history','previousReply']);
  assert.equal(e.before[1].task,undefined,'a later assignment must not leak into the first pass');
  assert.equal(e.until,at+24*hour);
  assert.deepEqual(e.after.filter(v => v.type==='followup').map(v => v.seq),[10]);
  assert.deepEqual(e.after.filter(v => v.type==='send').map(v => [v.state,v.text]),[['SENT','finished'],['UNCERTAIN',undefined]]);
  assert.equal(e.after.find(v => v.type==='report').text,'Skipped allblocks');
  assert.equal(e.after.find(v => v.type==='handback').text,'already covered');
  assert.equal(e.after.find(v => v.type==='send').task,'t1');
  assert.ok(e.after.some(v => v.type==='otherTarget'));
  assert.doesNotMatch(JSON.stringify(e),/excluded_|never show|private_|secret-draft|raw-prompt|Alice|https|unrelated|internal note|"t3"/);
  assert.deepEqual(read(at+3000).after.map(v => v.type),['create','decision']);
  assert.equal(read(at),null);
  assert.equal(addressedTo('[chat=a event=one quote=hello mention=me]','one'),'unspecified');
  assert.equal(addressedTo('[chat=a event=one mention=me]','two'),null);
});

test('a reply to another input is not counted as a direct send, and no body crosses a thread',t => {
  const {db,read} = fixture(t);
  db.exec(`UPDATE outbox SET inbound_seq=10,payload_json='{"message_id":"message-10","content":{"text":"round reply"}}' WHERE id=1;
    UPDATE decisions SET outcome='delivered',covered_by='event-10',decided_at_ms=${at+21000};
    INSERT INTO outbox VALUES (6,10,'message.send','SENT',${at+23000},${at+21000},${at+23000},'{"content":{"text":"shared"}}','lark','chat-A','conv');`);
  const inconsistent = read().after;
  assert.ok(!inconsistent.some(v=>v.type==='roundSend' || v.text==='round reply'),'the linked input arrived after the supposed reply');
  db.exec('UPDATE outbox SET sent_at_ms='+ (at+22000) +' WHERE id=1');
  let after = read().after;
  assert.equal(after.find(v=>v.type==='roundSend')?.text,'round reply');
  assert.equal(after.find(v=>v.type==='sharedSend')?.text,'shared');
  assert.ok(!after.some(v=>v.type==='send' && v.state==='SENT'));
  db.exec("UPDATE connector_events SET thread_id='foreign' WHERE seq=10");
  after = read().after;
  assert.ok(after.some(v=>v.type==='unverifiedTarget'));
  assert.ok(!after.some(v=>v.type==='sharedSend' || v.type==='roundSend'));
  assert.doesNotMatch(JSON.stringify(after),/round reply|"shared"/);
});

test('model projection omits internal identifiers, raw logs and sensitive fragments', t => {
  const {read} = fixture(t);
  const e = read(), blind = episodeInput(e), observed = episodeInput(e,true);
  assert.doesNotMatch(JSON.stringify(blind),/actionsForM|otherMessages|finished|report|follow-up|handback|until|flags/);
  assert.doesNotMatch(JSON.stringify(observed),/event-|message-|chat-A|tenant-A|raw-prompt|private_memory|activity|seq|outbox|fingerprint|identity/);
  assert.match(JSON.stringify(observed),/openviking_search/);
  assert.equal(observed.otherMessages[0].text,'follow-up');
  assert.equal(maskText('API_key=secret-example'),'[敏感片段已省略]');
  assert.doesNotMatch(maskText('my@example.org ou_12345789 /Users/me/notes 11.22.33.44 @someone Bearer xxxxxx'),/example|12345|Users|\.44|someone|xxxx/);
  assert.equal(reportExcerpt('unrelated.','something else'),null);
  assert.equal(reportExcerpt('<memory who="owner">sensitive</memory>','sensitive'),null);
  assert.equal(reportExcerpt('check abcdef。do not look at allblocks。finished','allblocks不用看了'),'do not look at allblocks');
});


test('blind decision, observed risk and replay inputs are separate and citations are checked', async t => {
  const episode = fixture(t).read();
  const review = reviewFor(episode);
  const calls = [];
  const result = await judgeEpisode(episode, async (prompt,data) => {
    calls.push(data);
    if (calls.length === 1) {
      assert.deepEqual(data,episodeInput(episode));
      return {raw:{...prior,extra:'should be stripped'},tokens:20};
    }
    assert.deepEqual(data.prior,prior);
    assert.deepEqual(data.assignments,review.checks.map(s=>s.id));
    assert.doesNotMatch(JSON.stringify(data),/flags|redispatch|controlFor|cohort/);
    return {raw:calls.length === 2 ? {...review,verdict:'clear',issue:'none'} : review,tokens:50};
  });
  assert.deepEqual(result,{prior,review,tokens:120,calls:3});
  const seed = evaluationSeed(episode,{...result,seq:9},'model-v1');
  assert.equal(seed.expected,null);
  assert.equal(seed.group,episode.group);
  assert.doesNotMatch(JSON.stringify(seed),/after|reassigned|evidence|finished|cohort|review|follow-up|handback/);
  assert.throws(()=>checkPrior({...prior,related:['E1']},episode),/invalid_assessment/);
  for (const patch of [{checks:[]},{checks:[...review.checks].reverse()},{verdict:'clear',issue:'none'},
    {issue:'none'}, {evidence:['E999']},{evidence:['P1']},{followup:['E1']},{issue:'tools'}]) {
    assert.throws(()=>checkReview({...review,...patch},episode),/invalid_assessment/);
  }
  let attempts = 0;
  await assert.rejects(judgeEpisode(episode,async () => {attempts++;return {raw:[],tokens:1};}),/invalid_assessment/);
  assert.equal(attempts,2);
});

test('transport is non-streaming, fixed destination and opt-out of storage, with no tools or secret in body',async () => {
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
  assert.throws(()=>arkJudge({key:'test-key',model:'https://invalid.test'}),/invalid_configuration/);
  const denied = arkJudge({ep,key:'test-key',fetchImpl:async()=>new Response('private provider diagnostic',{status:403})});
  await assert.rejects(denied('research',{}),{message:'http_403'});
});

test('the timeline explains blocked actions and distinguishes a decision from a send', () => {
  assert.equal(eventName({type:'blocked',state:'stale_decision'}), t('操作被拦截')+' · '+t('收到新消息，需要重新判断'));
  assert.equal(eventName({type:'blocked',state:'thread_target_mismatch'}), t('操作被拦截')+' · '+t('回复目标不在原话题内'));
  assert.equal(eventName({type:'decision',state:'delivered'}), t('Router 记录')+' · '+t('已决定发送'));
  assert.equal(eventName({type:'send',state:'SENT'}), t('助手的消息')+' · '+t('已发送'));
  assert.equal(eventName({type:'tool',state:'COMPLETED'}), t('工具调用')+' · '+t('已完成'));
  assert.equal(eventName({type:'report',state:'needs_user'}), t('Worker 报告')+' · '+t('需要用户补充'));
  assert.equal(eventName({type:'report',state:'new_code'}), t('Worker 报告')+' · '+t('状态未知'));
});

test('analysis explains cited events without rewriting technical terms or the saved assessment', () => {
  const result = {reason:'前序答复 E2 与 X1 不同。E20、X2、P1 和 E2E 保留。',evidence:['E2','X1','P1']};
  assert.equal(assessmentText('前序的讨论提到了前序遍历'), '之前的讨论提到了前序遍历');
  assert.equal(assessmentText('前序已确认的方案与前序提问都涉及当前序列。'), '之前已确认的方案与之前的提问都涉及当前序列。');
  assert.equal(assessmentText('前序关于工具的讨论提到了「前序任务」和 `前序答复`。'),
    '之前关于工具的讨论提到了「前序任务」和 `前序答复`。');
  assert.equal(assessmentText('M 仅为合并转发，actionsForM 为空。'), '这条消息仅为合并转发，没有这条消息的处理记录。');
  assert.equal(assessmentText('M代码函数，助手通过sharedDecision流程核实了“actionsForM 为空”。'),
    'M代码函数，助手通过合并处理流程核实了“actionsForM 为空”。');
  assert.equal(assessmentParts({...result,reason:'“前序回复 E2”见 E2'},id=>'链接'+id).join(''), '“前序回复 E2”见 链接E2');
  const feedback = {reason:'M 直接纠正了R5中的问题，A11遗漏了命令。版本 R1 和「A11」不变。',request:'R5',evidence:['A11']};
  assert.equal(assessmentParts(feedback,id=>id==='R5'?'请求 #42':'助手此前的回复').join(''),
    '这条消息直接纠正了请求 #42中的问题，助手此前的回复遗漏了命令。版本 R1 和「A11」不变。');
  assert.deepEqual(assessmentParts(result,id=>({target:id})),[
    '之前的答复 ',{target:'E2'},' 与 ',{target:'X1'},' 不同。','E20','、','X2','、P1 和 E2E 保留。',
  ]);
  assert.equal(result.reason,'前序答复 E2 与 X1 不同。E20、X2、P1 和 E2E 保留。');
});

test('deterministic sampling includes matches, controls and blind audit rows without duplicates', () => {
  const data = {rows:[{seq:1,flags:{returned:{}}},{seq:2,flags:{},controlFor:1},{seq:3,flags:{late:1,slow:1}},
    {seq:4,flags:{redispatch:{}}},{seq:5,flags:{slow:1}}],audit:[{seq:6,flags:{}}]};
  const sample = selectCases(data,20,[1,1]);
  assert.deepEqual(sample,selectCases(data,20,[1,1]));
  assert.deepEqual(sample[0],{seq:1,cohort:'manual'});
  assert.deepEqual(sample[1],{seq:4,cohort:'priority'});
  assert.equal(new Set(sample.map(s => s.seq)).size,6);
  assert.equal(sample.length,6);
  assert.deepEqual(new Set(sample.map(s=>s.cohort)),new Set(['manual','priority','signal','control','audit']));
  const bucket = (verdict,hit) => intersection({review:{verdict},counter:{verdict:'supported'},flags:hit ? {returned:{}} : {}});
  assert.equal(intersection({review:{verdict:'risk'},counter:{verdict:'contradicted'},flags:{}}),'disputed');
  assert.deepEqual(['risk','clear','insufficient'].flatMap(v => [true,false].map(hit=>bucket(v,hit))),
    ['both','model','rule','neither','unknown','unknown']);
  assert.equal(screeningHref(7,{seq:9,match:'both',q:'a & b'}),'#/quality?seq=9&match=both&q=a+%26+b');
});

test('the overview counts current risks and earlier feedback independently, including model-only leads',()=>{
  const risk = {review:{verdict:'risk'},counter:{verdict:'supported'},flags:{}};
  const rows=[risk,{...risk,flags:{unanswered:1,returned:1}},{...risk,counter:{verdict:'contradicted'}},
    {review:{verdict:'clear'},feedback:{verdict:'risk'},flags:{complaint:1}},{...risk,counter:null}];
  assert.deepEqual(screeningCounts(rows),{all:5,both:1,model:1,feedback:1});
});

test('an opt-in batch writes separate local files, refreshes the read-only Console and rejects stale evidence',async t => {
  const {archive,db,agent,read,file,dir} = fixture(t);
  const readQuality = qualityReader({start:1,end:cutoff,analysisDir:dir});
  const before = await readQuality(agent,30);
  assert.equal(before.lifecycleStudy,null);
  assert.ok(before.rows.find(r=>r.seq===9).flags.redispatch);
  const args = ['--archive',archive,'--ep',ep,'--seq','9,14,15'];
  const review = reviewFor(read());
  let calls = 0;
  const opts = {log:()=>{},infer:async (_prompt,payload) => {
    calls++;
    const challenge = {verdict:'supported',reason:'routed twice',evidence:review.evidence};
    return {raw:payload.claim ? challenge : payload.actionsForM ? review : prior,tokens:100};
  }};
  const dry = await runStudy(args,opts);
  assert.equal(dry.selected,3);
  assert.equal(dry.excluded,2);
  assert.equal(calls,0);
  const summary = await runStudy([...args,'--run'],opts);
  assert.equal(summary.analyzed,1);
  assert.equal(summary.challenged,1);
  assert.equal(calls,3);
  const study = JSON.parse(readFileSync(file));
  assert.equal(study.protocol,protocol);
  assert.equal(study.rows.length,1);
  assert.equal(study.rows[0].cohort,'manual');
  const input = readdirSync(dir).find(f => f.endsWith('.jsonl'));
  const seed = JSON.parse(readFileSync(join(dir,input)));
  assert.equal(seed.seq,9);
  assert.equal(seed.expected,null);
  assert.deepEqual(seed.input,JSON.parse(JSON.stringify(episodeInput(read()))));
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o077,0);
  const data = await readQuality(agent,30);
  assert.equal(data.lifecycleStudy.rows[0].seq,9);
  assert.deepEqual(data.lifecycleStudy.rows[0].review,review);
  assert.equal(data.lifecycleStudy.rows[0].counter.verdict,'supported');
  assert.deepEqual(data.rows,before.rows);
  assert.equal((await runStudy([...args,'--run'],opts)).reused,1);
  assert.equal(calls,3);
  assert.equal(readdirSync(dir).length,2);
  const output = join(archive,'blind');
  const prepared = await runStudy([...args,'--prepare',output],opts);
  assert.equal(prepared.prepared,1);
  assert.equal(prepared.groups,1);
  assert.equal(prepared.excluded,2);
  assert.equal(calls,3);
  const blind = JSON.parse(readFileSync(join(output,'blind.jsonl')));
  assert.deepEqual(blind,{id:seed.id,input:seed.input});
  assert.equal(JSON.parse(readFileSync(join(output,'index.jsonl'))).seq,9);
  await assert.rejects(runStudy([...args,'--prepare',output],opts),/batch_already_exists/);
  await assert.rejects(runStudy([...args,'--run','--prepare',output],opts),/quality-run/);
  assert.deepEqual(JSON.parse(readFileSync(join(output,'blind.jsonl'))),blind);
  const repeated = await runStudy([...args,'--run','--repeat'],opts);
  assert.equal(repeated.analyzed,1);
  assert.equal(calls,6);
  assert.deepEqual(JSON.parse(readFileSync(file)),study,'a replicate must never change the baseline');
  const replicate = JSON.parse(readFileSync(repeatFile(file)));
  assert.deepEqual(replicate.agreement,{speech:1,route:1,initial:1,result:1});
  assert.deepEqual((await readQuality(agent,30)).lifecycleStudy.rows[0].repeat,
    {result:'risk',same:true,sameSpeech:true,sameRoute:true});
  replicate.rows[0].first.issue = 'other';
  writeFileSync(repeatFile(file),JSON.stringify(replicate));
  assert.equal((await readQuality(agent,30)).lifecycleStudy.rows[0].repeat,undefined);
  db.exec("UPDATE connector_events SET content='changed evidence' WHERE seq=9");
  const changed = await qualityReader({start:1,end:cutoff,analysisDir:dir})(agent,30);
  assert.equal(changed.lifecycleStudy.stale,1);
  assert.equal(changed.lifecycleStudy.rows.length,0);
  await assert.rejects(runStudy([...args,'--prepare',join(archive,'stale')],opts),/no_valid_inputs/);
  assert.equal((await runStudy([...args,'--run','--repeat'],opts)).excluded,3);
  assert.equal(calls,6);
  writeFileSync(file, 'corrupt');
  const broken = await readQuality(agent,30);
  assert.ok(broken.lifecycleStudy.invalid);
  assert.equal(broken.messages,before.messages);
  assert.ok(broken.rows.some(row => row.flags.redispatch));
  await assert.rejects(runStudy(['--archive',archive,'--limit','0'],opts),/quality-run/);
  await assert.rejects(runStudy(['--archive',archive,'--data-dir',agent.dataDir],opts),/quality-run/);
  for (const dates of [['--from','2026-12-11'],['--from','2026-12-12','--to','2026-12-11'],
    ['--from','2026-12-11','--to','2026-12-11','--days','1']]) {
    await assert.rejects(runStudy(['--archive',archive,...dates],opts),/quality-run/);
  }
});

test('counterevidence is attributable, bounded and optional on older archives', t => {
  const {agent,db,read} = fixture(t);
  db.exec(`
    UPDATE task_inputs SET seen_at_ms=${at+1100} WHERE id=1;
    UPDATE task_report_deliveries SET settled_by='stay_silent', settled_at_ms=${at+30000},outbox_id=NULL;
    UPDATE connector_events SET sender_id='third person' WHERE seq=12;
    INSERT INTO outbox VALUES
      (10,10,'message.reply','SENT',${at+35000},${at+34000},${at+35000},'{"message_id":"message-10","content":{"text":"later response"}}','lark','chat-A','conv'),
      (11,11,'message.reply','SENT',${at+36000},${at+34000},${at+36000},'{"message_id":"message-11","content":{"text":"different speaker"}}','lark','chat-A','conv'),
      (12,12,'message.reply','SENT',${at+37000},${at+34000},${at+37000},'{"message_id":"message-12","content":{"text":"different thread"}}','lark','chat-A','conv'),
      (13,10,'message.reply','SENT',${at+38000},${at+34000},${at+38000},'{"message_id":"message-11","content":{"text":"wrong target"}}','lark','chat-A','conv');
  `);
  const e = read();
  const extra = withDatabase(agent,r => extraRecords(r,e));
  assert.deepEqual(extra.map(v=>v.type),['workerRead','otherInput','reportSilent','followupReply','otherReply']);
  assert.equal(extra.find(v=>v.type==='followupReply').follows,e.after.find(v=>v.type==='followup').id);
  assert.equal(extra.find(v=>v.type==='otherReply').follows,extra.find(v=>v.type==='otherInput').id);
  const packet = counterPacket(extra,e,reviewFor(e));
  assert.doesNotMatch(JSON.stringify(packet.input),/different thread|wrong target|message-10|chat-A|tenant-A|secret-draft|"outbox"|"seq"/);
  const vote = evidence => ({verdict:'contradicted',reason:'later response',evidence});
  assert.deepEqual(checkCounter(vote(['X4']),packet),vote(['X4']));
  for (const invalid of [[],['P1'],['M'],['X4','X98']]) {
    assert.throws(() => checkCounter(vote(invalid),packet),/invalid_assessment/);
  }
  const earlier = read(at+20000);
  assert.deepEqual(withDatabase(agent,r=>extraRecords(r,earlier)).map(v=>v.type),['workerRead']);
  db.exec('ALTER TABLE task_inputs DROP COLUMN seen_at_ms; ALTER TABLE task_report_deliveries DROP COLUMN settled_by;');
  assert.deepEqual(withDatabase(agent,r=>extraRecords(r,e)).map(v=>v.type),['followupReply']);
});

test('expectation differences are visible even after a clear verdict and do not become error labels', () => {
  const row = {prior:{speech:'silent',route:'none'},review:{verdict:'clear'},flags:{returned:true},
    episode:{at,until:at+hour,after:[{type:'route'},{type:'handback'},{type:'decision',state:'silent'}]}};
  assert.deepEqual(deviations(row),['task']);
  assert.equal(intersection(row),'rule');
  const expected = (route,after) => deviations({prior:{speech:'reply',route},episode:{at,until:at+hour,after}});
  assert.deepEqual(expected('direct',[{type:'route'}]),['direct']);
  assert.deepEqual(expected('continue',[{type:'create'},{type:'route'}]),['created']);
  assert.deepEqual(expected('continue',[{type:'reopen'},{type:'create'}]),[]);
  assert.deepEqual(expected('create',[{type:'reopen'}]),['continued']);
  assert.deepEqual(expected('create',[{type:'send',state:'SENT'}]),['noTask']);
  assert.deepEqual(expected('create',[{type:'send',state:'UNCERTAIN'}]),[]);
  assert.deepEqual(expected('create',[{type:'sharedDecision'},{type:'send',state:'SENT'}]),[]);
  row.episode.after.push({type:'send',state:'SENT'});
  assert.deepEqual(deviations(row),['task','reply']);
  row.prior.speech = 'reply';
  row.episode.after = [{type:'decision',state:'silent'}];
  assert.deepEqual(deviations(row),['silent']);
  for (const type of ['roundSend','sharedSend','unverifiedTarget','reaction','send']) {
    assert.deepEqual(deviations({...row,episode:{...row.episode,after:[...row.episode.after,{type}]}}),[]);
  }
  assert.deepEqual(deviations({...row,episode:{...row.episode,until:at+1000}}),[]);
  assert.deepEqual(deviations({...row,episode:{...row.episode,incomplete:true}}),[]);
  const positive = {...row,review:{verdict:'risk',issue:'routing'},counter:{verdict:'supported'},flags:{returned:true,toolFailure:1}};
  const rows = [row,positive,{...positive,counter:{verdict:'insufficient'}},
    {...row,review:{verdict:'insufficient'}},{...positive,flags:{}}];
  const [returns,tools] = ruleBreakdown(rows);
  assert.deepEqual(returns,{id:'returned',total:4,both:1,rule:1,disputed:1,unknown:1,issues:new Map([['routing',1]])});
  assert.equal(tools.total,2);
  assert.equal(tools.issues.get('routing'),1,'rule and cause may differ');
});

test('only known group types are sampled by default and a private opt-in never covers unknown scopes',async t => {
  const {archive,db} = fixture(t);
  db.exec("UPDATE connector_events SET chat_type='unrecognized' WHERE seq=9");
  const args = ['--archive',archive,'--ep',ep,'--seq','9,14,15'];
  const opts = {log:()=>{},infer:async()=>assert.fail('dry-run must not contact a model')};
  assert.equal((await runStudy(args,opts)).excluded,3);
  assert.equal((await runStudy([...args,'--private'],opts)).excluded,2);
  await assert.rejects(runStudy([...args,'--repeat'],opts),/missing_baseline/);
});


test('only complete disjoint pairs in the same view get links in both directions', () => {
  const hit = {seq:4,flags:{returned:true}}, control = {seq:5,flags:{},controlFor:4};
  const pairs = comparisonPairs([control,hit,{...control,seq:6},{...control,seq:10,controlFor:9}]);
  assert.equal(pairs.size,2);
  assert.equal(pairs.get(4),control);
  assert.equal(pairs.get(5),hit);
  assert.equal(comparisonPairs([{...control,flags:{stale:true}},hit]).size,0);
  assert.equal(comparisonPairs([hit]).size,0);
});


test('a report referencing the anchor can have a different triggering input without sharing its text',t => {
  const {agent,db,read} = fixture(t);
  db.exec(`UPDATE outbox SET inbound_seq=10,sent_at_ms=${at+22000},payload_json='{"message_id":"message-9","content":{"text":"hidden-body"}}' WHERE id=1;
    UPDATE connector_events SET thread_id='new-thread',scope_key='different-scope' WHERE seq=10;`);
  const e = read();
  const event = e.after.find(v=>v.type==='unverifiedTarget');
  const ref = () => withDatabase(agent,r=>reportReference(r,9,event));
  assert.equal(ref().referenceSeq,10);
  assert.doesNotMatch(JSON.stringify([ref(),episodeInput(e,true)]),/hidden-body|different-scope|new-thread/);
  assert.equal(event.referenceSeq,undefined);
  db.exec("UPDATE connector_events SET tenant_key='foreign' WHERE seq=10");
  assert.equal(ref().referenceSeq,undefined);
  db.exec("UPDATE connector_events SET tenant_key='tenant-A' WHERE seq=10; UPDATE outbox SET conv_key='foreign' WHERE id=1");
  assert.equal(ref().referenceSeq,undefined);
  db.exec("UPDATE outbox SET conv_key='conv', payload_json='{}' WHERE id=1");
  assert.equal(ref().referenceSeq,undefined);
});

test('the Console links only same-scope inputs of the same Worker round, once per peer', async t => {
  const {agent,archive,dir,db} = fixture(t);
  db.exec(`INSERT INTO task_inputs (task_id,seq,role,created_at_ms,round) VALUES
    ('t1',10,'owner',${at+25000},1),('t2',10,'owner',${at+26000},2),('t1',12,'owner',${at+27000},1);`);
  const summary = await runStudy(['--archive',archive,'--ep',ep,'--seq','9,10,12','--run'],{log:()=>{},infer:async (_prompt,payload)=>{
    const raw = payload.actionsForM ?
      {verdict:'insufficient',issue:'none',reason:'limited evidence',evidence:[],followup:[],
        checks:payload.assignments.map(id=>({id,fit:'unknown',note:'not enough context'}))} :
      {...prior,related:[]};
    return {raw,tokens:3};
  }});
  assert.equal(summary.analyzed,3);
  const study = (await qualityReader({start:1,end:cutoff,analysisDir:dir})(agent,30)).lifecycleStudy;
  const peers = seq => study.rows.find(row=>row.seq===seq).peers;
  assert.deepEqual(peers(9),[{task:'t1',round:1,seq:10}]);
  assert.deepEqual(peers(10),[{task:'t1',round:1,seq:9}]);
  assert.deepEqual(peers(12),[]);
});


test('a blind set hides the future and links overlapping conversations transitively without leaking group membership', t => {
  const base = fixture(t).read();
  function make(identity,group,tasks) {
    return {...base,identity,group,after:tasks.map(task=>({task,type:'handback',text:'future'})),before:[],
      flags:{redispatch:true},suggestion:prior,expected:'test-label'};
  }
  const episodes = [make('b','group1',['t1']),make('a','group2',['t1','t2']),
    make('c','group3',['t2']),make('d','group3',[]),make('e','group4',[])];
  const {inputs,index} = blindBatch(episodes);
  assert.deepEqual(blindBatch([...episodes].reverse()),{inputs,index});
  assert.deepEqual(inputs.map(v=>v.id),['a','b','c','d','e']);
  assert.equal(new Set(index.slice(0,4).map(v=>v.group)).size,1);
  assert.notEqual(index[4].group,index[3].group);
  assert.doesNotMatch(JSON.stringify(inputs),/future|handback|flags|redispatch|test-label|suggestion|group[1-4]|"seq"/);
  assert.throws(()=>blindBatch([base,base]),/duplicate_input/);
  assert.throws(()=>blindBatch([{...base,before:[{at:at+1}]}]),/invalid_cutoff/);
});

test('a live review keeps its cutoff during repeat and blind preparation while the instance moves on',async t => {
  const {agent,read,db} = fixture(t);
  let now = at+600000;
  t.mock.method(Date,'now',()=>now);
  const args = ['--data-dir',agent.dataDir,'--ep',ep,'--seq','9'];
  const observed = [];
  const opts = {log:()=>{},infer:async (_prompt,payload)=>{
    if (payload.claim) return {raw:{verdict:'supported',evidence:payload.claim.evidence,reason:'already routed'},tokens:1};
    if (!payload.actionsForM) return {raw:prior,tokens:1};
    observed.push(payload.observedSeconds);
    return {raw:reviewFor(read(at+600000)),tokens:3};
  }};
  const baseline = await runStudy([...args,'--run'],opts);
  assert.equal(baseline.analyzed,1);
  assert.equal(baseline.challenged,1);
  now += 600000;
  db.exec("UPDATE connector_events SET received_at_ms="+(now-500)+" WHERE seq=13");
  const trial = await runStudy([...args,'--repeat','--run'],opts);
  assert.equal(trial.analyzed,1);
  assert.deepEqual(observed,[600,600],'a new follow-up cannot change evidence for the earlier replicate');
  const output = join(agent.dataDir,'local-batch');
  assert.equal((await runStudy([...args,'--prepare',output],opts)).prepared,1);
  assert.equal(observed.length,2);
  const data = await qualityReader()(agent,30);
  assert.equal(data.lifecycleStudy.rows[0].episode.until,at+600000);
  assert.ok(!JSON.stringify(data.lifecycleStudy.rows[0]).includes('excluded_late'));
  assert.ok(data.lifecycleStudy.rows[0].repeat.same);
});

test('failed model calls do not write findings or log prompts, response text or credentials',async t => {
  const {archive,dir} = fixture(t);
  const args = ['--archive',archive,'--ep',ep,'--seq','9','--run'];
  const logs = [];
  const summary = await runStudy(args,{log:line=>logs.push(line),infer:async()=>{
    throw new Error('do-not-log');
  }});
  assert.equal(summary.failed,1);
  assert.equal(summary.analyzed,0);
  assert.doesNotMatch(logs.join(' '),/Alice|do-not-log|raw-prompt|allblocks/);
  assert.throws(()=>readdirSync(dir),{code:'ENOENT'});
});


test('manual analysis input accepts message numbers once and rejects out-of-range selections', () => {
  assert.deepEqual(parseSequences(' #9，12，9  13、14 '),[9,12,13,14]);
  const seqs = Array.from({length:300},(_,i)=>i+1);
  assert.deepEqual(parseSequences(seqs.join(',')),seqs);
  for (const invalid of ['','0','-2','1.5','1e4','two','9007199254740999']) {
    assert.equal(parseSequences(invalid),null);
  }
});

async function analysisFixture(t,options = {}) {
  const f = fixture(t);
  const config = join(f.archive,'agents.json');
  writeFileSync(config,JSON.stringify({version:1,defaultInstance:'demo',env:{},agents:[{
    id:'demo',displayName:'Local',channel:'lark',profile:'demo',port:1,model:'mock',
    dataDir:f.agent.dataDir,workspace:join(f.archive,'work'),ovConfig:join(f.archive,'ov.json'),
  }]}));
  const server = await createConsoleServer({
    port:0,apiKey:null,host:'127.0.0.1',readOnly:true,env:{HOME:f.archive,OV_SUPERAGENT_CONFIG:config},
    archiveWindow:{start:1,end:cutoff,analysisDir:f.dir},
    qualityAnalysis:{fetchImpl:async () => { throw new Error('unexpected_inference'); }},...options,
  });
  t.after(() => server.close());
  const origin = new URL(server.url).origin;
  const client = createConsoleClient({baseUrl:origin,fetch:(url,init) =>
    fetch(url,{...init,headers:{...init.headers,origin}})}).instance('demo');
  const api = client.analysis;
  const preview = (seqs,options = {}) => api.preview({days:30,ep,mode:'manual',seqs,limit:seqs.length,...options});
  const start = (plan,options = {}) => api.start({seqs:plan.rows.map(r=>r.seq),previewId:plan.id,confirm:true,key:'test-key',...options});
  async function done(until = job => !['running','stopping'].includes(job?.state)) {
    for (let i=0; i<250; i++) {
      const {job} = await api.status();
      if (until(job)) return job;
      await delay(20);
    }
    assert.fail('analysis did not advance');
  }
  return {...f,origin,client,api,preview,start,done};
}

const receives = (payload) => {
  if (!payload.actionsForM) return {...prior,related:[]};
  if (payload.claim) return {verdict:'supported',reason:'confirmed',evidence:payload.claim.evidence};
  if (payload.actionsForM.some(e=>e.type==='handback')) return reviewFor({after:payload.actionsForM});
  return {checks:(payload.assignments ?? []).map(id=>({id,fit:'unknown',note:'unknown'})),
    verdict:'insufficient',issue:'none',reason:'limited',evidence:['M'],followup:[]};
};
function answer(payload,result = receives(payload)) {
  return Response.json({status:'completed',usage:{total_tokens:41},
    output:[{type:'message',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
}

function answerWithTrace(payload) {
  if (payload.requests) {
    const request = payload.requests.find(r => r.actions.some(e=>e.type==='send'));
    const action = request.actions.find(e=>e.type==='send');
    return answer(payload,{kind:'correction',verdict:'risk',issue:'reply',request:request.id,
      evidence:[action.id],reason:'The first answer skipped a constraint.'});
  }
  if (!payload.actionsForM) return answer(payload);
  return answer(payload,{checks:payload.assignments.map(id=>({id,fit:'fit',note:'OK'})),
    verdict:'clear',issue:'none',reason:'The constraint was addressed this time.',
    evidence:[payload.actionsForM.find(e=>e.type==='send').id],followup:[]});
}

test('older task columns do not erase messages and a missing tenant or thread never widens the search',async t=>{
  const {db,agent,read,dir} = fixture(t);
  db.exec('ALTER TABLE task_inputs DROP COLUMN handed_back_at_ms; ALTER TABLE decisions DROP COLUMN covered_by');
  assert.equal(read().after.some(e=>e.type==='handback'),false);
  assert.ok(read().after.some(e=>e.type==='create'));
  db.exec('ALTER TABLE task_inputs DROP COLUMN round; ALTER TABLE connector_events DROP COLUMN thread_id');
  assert.equal(read(),null);
  const data = await qualityReader({start:1,end:cutoff,analysisDir:dir})(agent,30);
  assert.equal(data.handback,false);
  assert.equal(data.reports,false);
  assert.equal(data.messages,15);
  assert.ok(data.rows.find(r=>r.seq===9).flags.multi);
});

test('feedback has a strict time cutoff and evidence must belong to one prior request',t=>{
  const {db,agent} = fixture(t);
  const packet = () => withDatabase(agent,r=>feedbackPacket(r,buildEpisode(r,9,cutoff)));
  db.exec("UPDATE connector_events SET content='你是听不懂吗？' WHERE seq=9");
  const p = packet();
  assert.deepEqual(p.links,{R1:1,R2:6});
  assert.deepEqual(p.input.requests.map(r=>r.relation),['parent','recent']);
  const body = JSON.stringify(p.input);
  assert.match(body,/earlier reply/);
  assert.doesNotMatch(body,/excluded_|Alice|chat-A|message-9|t5|handback|finished|secret-draft|private_memory|follow-up|raw-prompt|flags|verdict/);
  assert.ok(p.input.requests.flatMap(r=>r.actions).every(e=>e.seconds<0));
  const good = {kind:'complaint',verdict:'risk',issue:'reply',request:'R2',evidence:['A1'],reason:'Incorrect reply'};
  assert.deepEqual(checkFeedback(good,p),good);
  for (const patch of [{evidence:[]},{evidence:['M']},{request:'R1'},{request:'R3'},
    {issue:'memory'},{issue:'routing'},{kind:'bogus'},{verdict:'unrelated',issue:'none'}]) {
    assert.throws(()=>checkFeedback({...good,...patch},p),/invalid_assessment/);
  }
  const noLink = {kind:'other',verdict:'unrelated',issue:'none',request:null,evidence:[],reason:'Quoted example'};
  assert.deepEqual(checkFeedback(noLink,p),noLink);
  db.exec("UPDATE outbox SET payload_json='{}' WHERE id=1");
  assert.equal(packet().fingerprint,p.fingerprint);
  db.exec("UPDATE connector_events SET parent_id='message-3' WHERE seq=9");
  assert.deepEqual(packet().links,{R1:6});
});

test('only the explicit root or quoted reply can extend feedback context, without interactive card data',t=>{
  const {db,agent} = fixture(t);
  const packet = () => withDatabase(agent,r=>feedbackPacket(r,buildEpisode(r,9,cutoff)));
  db.exec(`
    ALTER TABLE connector_events ADD COLUMN thread_root_id;
    ALTER TABLE outbox ADD COLUMN remote_message_id;
    UPDATE connector_events SET thread_id=NULL,scope_key='timeline',sender_id='other' WHERE seq IN (1,2);
    UPDATE connector_events SET parent_id='card-response',thread_root_id='message-1' WHERE seq=9;
    UPDATE outbox SET remote_message_id='card-response' WHERE id=4;
  `);
  db.prepare('UPDATE outbox SET payload_json=? WHERE id=4').run(JSON.stringify({
    message_id:'message-6',content:{type:'card',card:{body:{elements:[
      {tag:'markdown',content:'No extra arguments for Alice. https://private.example/path'},
      {tag:'button',content:'never read',value:{key:'hidden credential'}},
    ]}}},
  }));
  const p = packet();
  assert.deepEqual(p.links,{R1:1,R2:6});
  assert.deepEqual(p.input.requests.map(r=>[r.sameUser,r.relation]),[[false,'root'],[true,'quoted']]);
  assert.equal(p.input.requests[1].actions[0].quoted,true);
  const body = JSON.stringify(p.input);
  assert.match(body,/No extra arguments/);
  assert.doesNotMatch(body,/excluded_|Alice|private.example|never read|hidden credential|message-6|card-response/);
  db.exec("UPDATE connector_events SET tenant_key='tenant-B' WHERE seq=1; UPDATE outbox SET chat_id='wrong' WHERE id=4");
  const other = packet();
  assert.deepEqual(other.links,{R1:6});
  assert.deepEqual(other.input.requests[0].actions,[]);
});

test('a dry preview has no launch token or preset model, and only an explicit EP can run',async t=>{
  const {api,preview,start,archive,dir} = await analysisFixture(t);
  const local = await preview([9],{ep:undefined});
  assert.equal(local.rows.length,1);
  assert.equal(local.id,null);
  assert.equal(local.ep,undefined);
  assert.equal(local.expiresAt,null);
  await assert.rejects(start(local),{code:'invalid_analysis'});
  await assert.rejects(preview([9],{ep:undefined,repeat:true}),{code:'invalid_configuration'});
  for (const bad of ['','ep-','ep--abc','ep-a/b','ep-a\n','ep-疑似','ep-'+'a'.repeat(94),
    'ark-dummy','sk-dummy','../path','doubao-model','https://example.org/responses',null,123]) {
    assert.throws(()=>studyId(bad),/invalid_configuration/);
    assert.throws(()=>arkJudge({ep:bad,key:'test-key'}),/invalid_configuration/);
    await assert.rejects(preview([9],{ep:bad}),{code:'invalid_configuration'});
  }
  const args = ['--archive',archive,'--seq','9'];
  const opts = {log:()=>{},infer:()=>assert.fail('must never infer')};
  assert.equal((await runStudy(args,opts)).selected,1);
  await assert.rejects(runStudy([...args,'--run'],opts),/invalid_configuration/);
  await assert.rejects(runStudy([...args,'--model','a-model','--run'],opts),{code:'ERR_PARSE_ARGS_UNKNOWN_OPTION'});
  await assert.rejects(runStudy([...args,'--ep','a-model','--run'],opts),/invalid_configuration/);
  assert.throws(()=>readdirSync(dir),{code:'ENOENT'});
  assert.deepEqual(await api.status(),{job:null});
});

test('a refused Worker setting reaches the original round and episode without leaking its value',async t=>{
  const {db,client,preview} = await analysisFixture(t);
  db.exec(`
    ALTER TABLE task_rounds ADD COLUMN opened_at_ms;
    ALTER TABLE task_rounds ADD COLUMN ended_at_ms;
    UPDATE task_rounds SET opened_at_ms=${at},ended_at_ms=${at+5000};
    CREATE TABLE tasks(id,round,status,asked_refused);
    INSERT INTO activities VALUES
      (2000,'task.asked_refused',NULL,NULL,${at+1500},'{"task":"t1","round":1,"what":"effort","value":"private-effort"}','private-error'),
      (2001,'task.asked_refused',NULL,NULL,${at+1600},'{"task":"t1","round":2,"what":"model"}',NULL);
  `);
  const data = await client.quality(30);
  assert.equal(data.counts.settingRefused,1);
  assert.ok(!data.unavailable.includes('settingRefused'));
  assert.deepEqual(data.rows.find(row=>row.seq===9).flags.settingRefused,{task:'t1',round:1,what:'effort',id:2000});
  const packet = JSON.stringify(await preview([9]));
  assert.match(packet,/settingRefused/);
  assert.doesNotMatch(packet,/private-effort|private-error/);
});

test('the same range selects inputs for a scan, preview and run while allowing later evidence',async t=>{
  const {origin,client,preview,start,done} = await analysisFixture(t,{qualityAnalysis:{
    fetchImpl:async(_,init)=>answer(JSON.parse(JSON.parse(init.body).input[1].content)),
  }});
  const range = {start:at,end:at+1};
  assert.equal((await client.quality(range)).messages,1);
  for (const q of ['start=0','end=2','start=0&start=1&end=2','start=1&end=1','start=&end=2',
    'days=','days=07','start=1e3&end=2000','from=2026-12-11&to=2026-12-11',
    'start=2&end=1','days=1&start=1&end=2','days=7&days=1','start=0&end=9007199254740992']) {
    assert.equal((await fetch(origin+'/api/instances/demo/quality?'+q)).status,400,q);
  }
  await assert.rejects(preview([9],range),{code:'invalid_analysis'});
  await assert.rejects(preview([9],{days:undefined,start:at}),{code:'invalid_analysis'});
  const plan = await preview([8,9,10],{days:undefined,...range});
  assert.deepEqual(plan.rows.map(r=>r.seq),[9]);
  assert.equal(plan.skipped.missing,2);
  await start(plan);
  const job = await done();
  assert.equal(job.state,'done');
  assert.deepEqual([job.start,job.end,job.days],[at,at+1,undefined]);
  const {lifecycleStudy:study} = await client.quality(range,plan.study);
  assert.equal(study.stale,0);
  const overview=await client.quality(range,plan.study,'overview');
  const rules=await client.quality(range,undefined,'rules');
  assert.equal(rules.lifecycleStudy,null);
  assert.deepEqual(rules.studies,[]);
  assert.deepEqual(rules.rows,overview.rows);
  assert.deepEqual(screeningCounts(overview.lifecycleStudy.rows),screeningCounts(study.rows));
  assert.equal(overview.lifecycleStudy.rows[0].episode,undefined);
  assert.equal(overview.lifecycleStudy.rows[0].text,undefined);
  assert.equal(overview.lifecycleStudy.rows[0].prior,undefined);
  assert.equal(overview.lifecycleStudy.rows[0].review.reason,undefined);
  assert.ok((await client.quality(range,plan.study)).lifecycleStudy.rows[0].episode);
  await assert.rejects(client.quality(range,plan.study,'other'),e=>e.code==='invalid_query');
  assert.deepEqual(study.rows.map(r=>r.seq),[9]);
  assert.ok(study.rows[0].episode.after.some(e=>e.type === 'handback' && e.at > range.end));
  assert.equal((await client.quality({start:at+1,end:cutoff})).lifecycleStudy.rows.length,0);
});

test('both earlier-reply counts follow the actual selection and privacy rules without creating a preview',async t=>{
  const {api,db,dir} = await analysisFixture(t);
  db.exec(`
    UPDATE connector_events SET content='你是听不懂吗？' WHERE seq=9;
    UPDATE connector_events SET sender_type='bot' WHERE seq=11;
    UPDATE connector_events SET chat_type='other' WHERE seq=12;
    UPDATE connector_events SET scope_key=NULL WHERE seq=13;
  `);
  const manual = {days:30,mode:'manual',seqs:[11,9,10,12,13,14,15,999]};
  const counts = await api.counts(manual);
  assert.deepEqual(counts,{
    auto:{total:1,checked:0,pending:1},all:{total:2,checked:0,pending:2},
  });
  assert.equal((await api.counts({...manual,includePrivate:true})).all.total,3);
  // A bot message needs the current-turn assessment and takes the first slot,
  // but never gets an earlier-reply check, even in all-human mode.
  const filtered = {...manual,mode:'filtered',limit:1};
  const limited = await api.counts(filtered);
  assert.deepEqual(limited,{auto:{...counts.auto,pending:0},all:{...counts.all,pending:0}});
  const dates = {start:at,end:at+1,mode:'latest'};
  assert.equal((await api.counts(dates)).all.total,1);
  for (const scope of [manual,filtered,dates,{days:30,mode:'sample',limit:4}]) {
    const summary = await api.counts(scope);
    for (const trace of ['auto','all']) {
      const plan = await api.preview({...scope,trace});
      assert.equal(summary[trace].pending,plan.rows.filter(r=>r.feedback).length);
    }
  }
  for (const bad of [{trace:'all'},{repeat:true,ep},{key:'test-key'},{limit:0},{seqs:[9,9]}]) {
    await assert.rejects(api.counts({...manual,...bad}),{code:'invalid_analysis'});
  }
  assert.deepEqual(await api.status(),{job:null});
  assert.throws(()=>readdirSync(dir),{code:'ENOENT'});
});

test('only Ark receives the selected EP and one-use key, including feedback outside the rule list',async t=>{
  const requests = [];
  const {preview,start,done,client} = await analysisFixture(t,{qualityAnalysis:{
    endpoint:'https://example.org/responses',key:'ignored',defaults:{model:'ignored'},
    fetchImpl:async(url,init)=>{
      const body = JSON.parse(init.body);
      requests.push({url,auth:init.headers.Authorization,body});
      return answerWithTrace(JSON.parse(body.input[1].content));
    },
  }});
  assert.equal((await preview([9])).rows[0].feedback,undefined);
  const plan = await preview([9],{trace:'all'});
  assert.ok(plan.rows[0].feedback);
  await assert.rejects(start(plan,{key:undefined}),{code:'analysis_key_required'});
  await assert.rejects(start(plan,{key:'invalid key'}),{code:'analysis_key_required'});
  assert.equal(requests.length,0);
  await start(plan);
  assert.equal((await done()).state,'done');
  assert.equal(requests.length,3);
  for (const {url,auth,body} of requests) {
    assert.equal(url,arkEndpoint);
    assert.equal(auth,'Bearer test-key');
    assert.equal(body.model,ep);
    assert.deepEqual(body.thinking,{type:'disabled'});
    assert.equal(body.tools,undefined);
    assert.equal(body.store,false);
    assert.doesNotMatch(JSON.stringify(body),/test-key|private\.example|Alice|raw-prompt|secret-draft/);
  }
  const results = await client.quality(30,plan.study);
  assert.equal(results.lifecycleStudy.rows[0].feedback.verdict,'risk');
  assert.equal(results.lifecycleStudy.model,ep);
  const scope = {days:30,mode:'filtered',seqs:[9,10],limit:1};
  assert.deepEqual((await client.analysis.counts({...scope,ep})).all,{total:2,checked:1,pending:1});
  for (const other of [undefined,'ep-unused']) {
    assert.deepEqual((await client.analysis.counts({...scope,ep:other})).all,{total:2,checked:0,pending:1});
  }
  assert.equal(requests.length,3);
});

test('a clear current response can have a risky prior reply, without reassessing it or rewriting the replay input',async t=>{
  const calls = [];
  const {db,dir,client,preview,start,done} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (_,init)=>{
    const payload = JSON.parse(JSON.parse(init.body).input[1].content);
    calls.push(payload);
    return answerWithTrace(payload);
  }}});
  db.exec("UPDATE connector_events SET content='你是听不懂吗？' WHERE seq=9");
  const first = await preview([9],{trace:'off'});
  assert.equal(first.rows[0].feedback,undefined);
  await start(first);
  const baseline = await done();
  assert.equal(baseline.state,'done');
  assert.equal(baseline.calls,2);
  const replay = readdirSync(dir).find(f=>f.endsWith('.jsonl'));
  const original = readFileSync(join(dir,replay),'utf8');
  const current = (await client.quality(30)).lifecycleStudy.rows[0];
  assert.equal(current.review.verdict,'clear');
  assert.ok(traceMatch(current,'pending'));
  assert.deepEqual(current.context.links,{R1:1,R2:6});
  const scope = {days:30,ep,mode:'manual',seqs:[9]};
  assert.deepEqual((await client.analysis.counts(scope)).auto,{total:1,checked:0,pending:1});
  const plan = await preview([9],{mode:'filtered'});
  assert.ok(plan.rows[0].traceOnly);
  assert.equal(plan.rows[0].input,undefined);
  assert.deepEqual(estimateCalls(plan.rows),{min:1,max:1,retried:2});
  await start(plan);
  const job = await done();
  assert.equal(job.state,'done');
  assert.equal(job.traced,1);
  assert.equal(calls.length,3);
  assert.deepEqual(calls[2],plan.rows[0].feedback);
  const updated = (await client.quality(30)).lifecycleStudy.rows[0];
  assert.equal(updated.analyzedAt,current.analyzedAt);
  assert.equal(updated.feedbackAt,job.batchAt);
  assert.deepEqual(updated.review,current.review);
  assert.equal(updated.feedback.verdict,'risk');
  assert.ok(traceMatch(updated,'prior') && traceMatch(updated,'correction'));
  assert.equal(updated.context.links[updated.feedback.request],6);
  assert.deepEqual((await preview([9])).known,[9]);
  assert.deepEqual((await client.analysis.counts(scope)).auto,{total:1,checked:1,pending:0});
  assert.deepEqual(readdirSync(dir).filter(f=>f.endsWith('.jsonl')),[replay]);
  assert.equal(readFileSync(join(dir,replay),'utf8'),original);
  assert.doesNotMatch(original,/earlier risk|correction|request(s)?"\s*:|finished|feedbackAt/);
});

test('failed tracing retains the first assessment and a retry only sends the missing backward slice',async t=>{
  let fail = true;
  const {db,client,preview,start,done} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (_,init)=>{
    const payload = JSON.parse(JSON.parse(init.body).input[1].content);
    if (fail && payload.requests) return answer(payload,{kind:'complaint',evidence:['invented']});
    return answerWithTrace(payload);
  }}});
  db.exec("UPDATE connector_events SET content='你是听不懂吗？' WHERE seq=9");
  const plan = await preview([9]);
  assert.deepEqual(estimateCalls(plan.rows),{min:3,max:4,retried:8});
  await start(plan);
  const partial = await done();
  assert.equal(partial.state,'partial');
  assert.deepEqual(partial.failed,[{seq:9,reason:'invalid_assessment',observed:true}]);
  assert.deepEqual(partial.saved,[9]);
  fail = false;
  const retry = await preview([9]);
  assert.ok(retry.rows[0].traceOnly);
  await start(retry);
  assert.equal((await done()).calls,1);
  const data = (await client.quality(30)).lifecycleStudy;
  assert.equal(data.rows[0].feedback.verdict,'risk');
  const repeated = await preview([9],{repeat:true,trace:'all'});
  assert.equal(repeated.rows[0].feedback,undefined);
  await start(repeated);
  assert.equal((await done()).calls,2);
  assert.deepEqual((await client.quality(30)).lifecycleStudy.rows[0].feedback,data.rows[0].feedback);
});

test('only verified EP filenames are loaded and exported, without touching unrelated files',async t=>{
  const called = [];
  const {client,preview,start,done,file,dir,archive} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (_,init)=>{
    const body = JSON.parse(init.body);
    called.push(body.model);
    return answer(JSON.parse(body.input[1].content));
  }}});
  const plan = await preview([9],{trace:'off'});
  await start(plan);
  assert.equal((await done()).state,'done');
  const historical = join(dir,'lifecycle.json');
  const contents = JSON.stringify({...JSON.parse(readFileSync(file)),model:'historical-name'});
  writeFileSync(historical,contents);
  const view = await client.quality(30);
  assert.equal(view.study,plan.study);
  assert.deepEqual(view.studies,[{id:plan.study,model:ep}]);
  assert.equal(view.lifecycleStudy.model,ep);
  called.length = 0;
  const local = await preview([9],{ep:undefined});
  assert.deepEqual(local.known,[]);
  assert.equal(local.id,null);
  const output = join(archive,'blind-legacy');
  await assert.rejects(runStudy(['--archive',archive,'--prepare',output],{log:()=>{}}),/invalid_configuration/);
  assert.deepEqual(called,[]);
  const next = await preview([9],{ep:'ep-new',trace:'off'});
  assert.equal(next.rows.length,1);
  await start(next);
  assert.equal((await done()).state,'done');
  assert.deepEqual(new Set(called),new Set(['ep-new']));
  assert.equal((await client.quality(30,next.study)).lifecycleStudy.model,'ep-new');
  assert.equal(readFileSync(historical,'utf8'),contents);
});

test('preview pins the EP, separates studies, and never persists a key',async t=>{
  const calls = [];
  const {api,dir,client,preview,start,done,file} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (url,init)=>{
    const body = JSON.parse(init.body);
    calls.push({url,key:init.headers.Authorization,model:body.model,redirect:init.redirect,store:body.store});
    return answer(JSON.parse(body.input[1].content));
  }}});
  const defaults = await api.status();
  assert.equal(defaults.defaults,undefined);
  assert.doesNotMatch(JSON.stringify(defaults),/server-dummy/);
  for (const config of [null,{endpoint:'https://test.example/responses'},{key:'secret'},
    {model:'../bad'},{model:'sk-secret'},{concurrency:0},{timeoutSeconds:181},{concurrency:1.5}]) {
    await assert.rejects(preview([9],{settings:config}),{code:'invalid_analysis'});
  }
  await assert.rejects(preview([9],{trace:'wrong'}),{code:'invalid_analysis'});
  const base = await preview([9]);
  assert.equal(base.study,studyId(ep));
  await start(base);
  assert.equal((await done()).state,'done');
  const before = readFileSync(file,'utf8');
  const other = 'ep-second';
  const next = await preview([9],{ep:other,trace:'off'});
  assert.equal(next.rows.length,1);
  assert.equal(next.ep,other);
  assert.equal(next.study,studyId(other));
  await assert.rejects(start(next,{ep:other}),{code:'invalid_analysis'});
  await start(next,{key:'one-use-key'});
  const job = await done();
  assert.equal(job.state,'done');
  assert.equal(job.model,other);
  assert.equal(job.study,next.study);
  assert.equal(calls[0].key,'Bearer test-key');
  assert.equal(calls.at(-1).key,'Bearer one-use-key');
  assert.ok(calls.every(c=>c.redirect==='error' && c.store===false && c.url===arkEndpoint));
  assert.equal(calls.at(-1).model,other);
  assert.equal(readFileSync(file,'utf8'),before);
  assert.equal((await client.quality(30,base.study)).lifecycleStudy.model,ep);
  const saved = await client.quality(30,next.study);
  assert.deepEqual(new Set(saved.studies.map(s=>s.model)),new Set([ep,other]));
  assert.equal(saved.lifecycleStudy.model,other);
  assert.equal(saved.lifecycleStudy.rows.length,1);
  assert.deepEqual((await preview([9],{ep:other})).known,[9]);
  assert.ok(readdirSync(dir).some(n=>n.startsWith(next.study+'-inputs-')));
  assert.doesNotMatch(JSON.stringify([job,next,saved,...readdirSync(dir).map(f=>readFileSync(join(dir,f),'utf8'))]),/test-key|one-use-key/);
});

test('archive only admits explicit local JSON analysis actions and leaves runtime operations disabled',async t => {
  const {origin,api,preview,dir} = await analysisFixture(t);
  const path = origin+'/api/instances/demo/quality/analysis';
  function post(url,headers = {}) {
    return fetch(url,{method:'POST',body:'{}',headers:{origin,'content-type':'application/json',...headers}});
  }
  assert.equal((await fetch(path+'/preview')).status,405);
  assert.equal((await fetch(path+'/counts')).status,405);
  assert.equal((await post(path+'/counts',{forwarded:'for=test'})).status,403);
  assert.equal((await post(path+'/counts',{origin:'https://example.com'})).status,403);
  assert.equal((await post(path)).status,405);
  assert.equal((await post(path+'/preview?key=x')).status,400);
  assert.equal((await post(path+'/start',{'content-type':'text/plain'})).status,415);
  assert.equal((await fetch(path+'/cleanup')).status,405);
  assert.equal((await post(path+'/cleanup',{forwarded:'for=test'})).status,403);
  assert.equal((await post(path+'/cleanup',{origin:'https://example.com'})).status,403);
  assert.equal((await post(path+'/preview',{'x-forwarded-for':'127.0.0.1'})).status,403);
  assert.equal((await post(path+'/preview',{forwarded:'for=test'})).status,403);
  assert.equal((await post(path+'/preview',{origin:'https://example.com'})).status,403);
  assert.equal((await fetch(path+'/start',{method:'POST'})).status,403);
  assert.equal((await post(origin+'/api/instances/demo/restart')).status,405);
  assert.equal((await post(origin+'/api/sources')).status,405);
  assert.equal((await post(origin+'/api/setup/sessions')).status,405);
  assert.equal(createConsoleClient({source:'devbox'}).instance('demo').analysis,null);
  for (const input of [{path:'/tmp'},{prompt:'raw'},{model:'other'},{key:'x'},{days:2},{limit:2},
    {limit:0},{mode:'sample'},{mode:'latest'},{includePrivate:'true'},{seqs:[-4]},{seqs:[9,9]}]) {
    await assert.rejects(preview([9],input),{code:'invalid_analysis'});
  }
  assert.deepEqual(await api.status(),{job:null});
  assert.throws(()=>readdirSync(dir),{code:'ENOENT'});
});

test('local preview selects the real evidence, spends nothing, skips private data and pins a one-use selection',async t => {
  const calls = [];
  const {agent,dir,file,api,preview,start,done,client} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (url,init) => {
    const payload = JSON.parse(JSON.parse(init.body).input[1].content);
    calls.push({url,key:init.headers.Authorization,payload});
    return answer(payload);
  }}});
  const before = statSync(join(agent.dataDir,'superagent.sqlite3')).mtimeMs;
  const p = await preview([9,10,14,15,9000]);
  assert.deepEqual(p.rows.map(v=>v.seq),[9,10]);
  assert.deepEqual(p.skipped,{private:1,sensitive:1,missing:1});
  assert.doesNotMatch(JSON.stringify(p),/private text|do-not-log|Alice|chat-A|message-9|secret-draft|private.example/);
  assert.equal((await preview([14],{includePrivate:true})).rows[0].input.chat,'private');
  assert.equal((await preview([9],{days:1})).skipped.missing,1);
  assert.equal(calls.length,0);
  assert.throws(()=>readdirSync(dir),{code:'ENOENT'});
  await assert.rejects(start(p,{key:undefined}),{code:'analysis_key_required'});
  await assert.rejects(start(p,{key:'dummy',seqs:[14]}),{code:'invalid_analysis'});
  await assert.rejects(start(p,{key:'dummy',confirm:false}),{code:'invalid_analysis'});
  const launched = await start(p,{key:'single-use',seqs:[9]});
  assert.doesNotMatch(JSON.stringify(launched),/single-use/);
  const job = await done();
  assert.equal(job.state,'done');
  assert.equal(job.calls,3);
  assert.equal(job.tokens,123);
  assert.deepEqual(job.completed,[9]);
  assert.equal(calls.length,3);
  assert.equal(calls[0].payload.actionsForM,undefined);
  assert.deepEqual(calls[0].payload.message,p.rows[0].input.message);
  assert.deepEqual(calls[1].payload.actionsForM,p.rows[0].input.actionsForM);
  assert.deepEqual(calls[2].payload.extra,p.rows[0].input.extra);
  assert.ok(calls.every(c=>c.url==='https://ark.cn-beijing.volces.com/api/v3/responses' && c.key==='Bearer single-use'));
  assert.doesNotMatch(JSON.stringify(calls.map(c=>c.payload)),/redispatch|cohort|flags|tenant-A|chat-A|event-9|message-9/);
  assert.doesNotMatch(JSON.stringify(await api.status()),/single-use/);
  assert.equal(statSync(join(agent.dataDir,'superagent.sqlite3')).mtimeMs,before);
  for (const entry of readdirSync(dir)) assert.doesNotMatch(readFileSync(join(dir,entry),'utf8'),/single-use/);
  const study = (await client.quality(30)).lifecycleStudy;
  assert.equal(study.rows.length,1);
  assert.equal(study.rows[0].analyzedAt,job.batchAt);
  assert.equal(JSON.parse(readFileSync(file)).rows.length,1);
  await assert.rejects(start(p,{key:'single-use'}),{code:'preview_expired'});
  const cached = await preview([9]);
  assert.deepEqual(cached.known,[9]);
  assert.equal(cached.rows.length,0);
  const sample = await api.preview({days:30,ep,mode:'sample',limit:4});
  assert.equal(sample.rows.length,4);
  assert.ok(sample.rows.every(r=>![9,14,15].includes(r.seq)));
  const latest = await api.preview({days:30,ep,mode:'latest',limit:2});
  assert.deepEqual(latest.rows.map(r=>r.seq),[13,12]);
  assert.equal(calls.length,3);
});

test('analysis appends to a study and preserves prior repeats and the original observations',async t => {
  const {client,preview,start,done,db,file} = await analysisFixture(t,{qualityAnalysis:{
    fetchImpl:async (_,init) => answer(JSON.parse(JSON.parse(init.body).input[1].content)),
  }});
  const run = async (seq,repeat=false) => {
    const plan = await preview([seq],{repeat});
    await start(plan);
    const job = await done();
    assert.equal(job.state,'done');
    return job.batchAt;
  };
  const first = await run(9);
  const original = readFileSync(file,'utf8');
  const repeatAt = await run(9,true);
  assert.equal(readFileSync(file,'utf8'),original);
  const second = await run(10);
  const another = await run(10,true);
  const data = (await client.quality(30)).lifecycleStudy;
  assert.deepEqual(data.rows.map(r=>[r.seq,r.analyzedAt,r.repeatedAt,r.repeat.same]),
    [[9,first,repeatAt,true],[10,second,another,true]]);
  const filtered = await preview([9,10,12,13],{mode:'filtered',limit:1});
  assert.deepEqual(filtered.known,[9,10]);
  assert.equal(filtered.remaining,1);
  assert.deepEqual(filtered.rows.map(r=>r.seq),[12]);
  writeFileSync(file,readFileSync(file,'utf8')+'\n');
  await assert.rejects(start(filtered),{code:'study_changed'});
  db.exec("UPDATE connector_events SET content='different' WHERE seq=9");
  assert.equal((await preview([9],{repeat:true})).skipped.unverified,1);
});

test('stopping a batch preserves finished samples, reports no false failures and never submits the rest',async t => {
  let started = 0;
  const {api,preview,start,done,client} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (_,init)=>{
    const payload = JSON.parse(JSON.parse(init.body).input[1].content);
    if (payload.message.text.includes('allblocks')) return answer(payload);
    started++;
    return new Promise((resolve,reject) => init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}));
  }}});
  const p = await preview([9,10,11,12,13]);
  const {job} = await start(p);
  await done(s=>s.completed.length===1);
  await assert.rejects(start(p),{code:'analysis_busy'});
  await assert.rejects(api.cleanup({study:'all'}),{code:'analysis_busy'});
  await assert.rejects(api.cancel('other'),{code:'analysis_not_found'});
  await api.cancel(job.id);
  const result = await done();
  assert.deepEqual(result.completed,[9]);
  assert.equal(result.failed.length,0);
  assert.equal(result.state,'stopped');
  assert.equal(started,3);
  assert.deepEqual((await client.quality(30)).lifecycleStudy.rows.map(r=>r.seq),[9]);
});

test('a failed model request exposes a safe reason, retains successful results and allows a fresh retry',async t => {
  let fail = true;
  const {preview,start,done,api} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (_,init)=>{
    const payload = JSON.parse(JSON.parse(init.body).input[1].content);
    if (fail && payload.message.text==='follow-up') return new Response('never-log-this',{status:401});
    return answer(payload);
  }}});
  await start(await preview([9,10]));
  const first = await done();
  assert.equal(first.state,'partial');
  assert.deepEqual(first.failed,[{seq:10,reason:'http_401'}]);
  assert.deepEqual(first.completed,[9]);
  assert.doesNotMatch(JSON.stringify(await api.status()),/never-log-this/);
  fail = false;
  const again = await preview([9,10]);
  assert.deepEqual(again.known,[9]);
  await start(again);
  assert.equal((await done()).state,'done');
});

test('a trace-only supplement beyond 200 results preserves the original judgement',async t=>{
  const {db,client,preview,start,done} = await analysisFixture(t,{qualityAnalysis:{fetchImpl:async (_,init)=>{
    const payload = JSON.parse(JSON.parse(init.body).input[1].content);
    return payload.requests ? answerWithTrace(payload) : answer(payload);
  }}});
  db.exec("UPDATE connector_events SET content='你是听不懂吗？' WHERE seq=9");
  await start(await preview([9,10],{trace:'off'}));
  const initial = await done();
  const add = db.prepare("INSERT INTO connector_events VALUES (?,'message.created',?,'lark','group','user',?,?,?,9,'ok','[]','text','tenant',?,?,'scope',NULL,'conv')");
  const seqs = Array.from({length:203},(_,i)=>200+i);
  for (const seq of seqs) add.run(seq,'e'+seq,'th'+seq,at+90000+seq,'chat','user','m'+seq);
  await start(await preview([9,...seqs]));
  const next = await done();
  assert.equal(next.traced,1);
  const {rows} = (await client.quality(30)).lifecycleStudy;
  assert.equal(rows.length,205);
  const row = rows.find(r=>r.seq===9);
  assert.equal(row.analyzedAt,initial.batchAt);
  assert.equal(row.feedbackAt,next.batchAt);
  assert.equal(row.feedback.verdict,'risk');
});

test('unbounded analysis, explicit selections and repeat comparisons survive large result files',async t => {
  const {db,file,dir,client,api,preview,start,done,archive} = await analysisFixture(t,{qualityAnalysis:{
    fetchImpl:async (_,init) => answer(JSON.parse(JSON.parse(init.body).input[1].content)),
  }});
  await start(await preview([9,10]));
  const {batchAt} = await done();
  await start(await preview([9],{repeat:true}));
  await done();
  // Independent threads leave the initial frozen evidence unchanged.
  const add = db.prepare("INSERT INTO connector_events VALUES (?,'message.created',?,'lark','group','user',?,?,?,9,'ok','[]','text','tenant',?,?,'scope',NULL,'conv')");
  const seqs = Array.from({length:302},(_,i)=>100+i);
  for (const seq of seqs) add.run(seq,'e'+seq,'th'+seq,at+90000+seq,'chat','user','m'+seq);
  const all = await api.preview({days:30,ep,mode:'latest'});
  assert.ok(all.rows.length>302);
  assert.deepEqual(all.known.sort((a,b)=>a-b),[9,10]);
  const large = await api.preview({days:30,mode:'filtered',seqs:[9,...Array.from({length:11000},(_,i)=>900000+i)]});
  assert.equal(large.rows.length,1);
  assert.equal(large.skipped.missing,11000);
  const args = ['--archive',archive];
  const logs = [];
  const dry = await runStudy(args,{log:line=>logs.push(JSON.parse(line))});
  assert.equal(logs[0].days,7);
  assert.equal(dry.selected,317);
  assert.equal((await runStudy([...args,'--seq',seqs.join(','),'--limit','302'],{log:()=>{}})).selected,302);
  const full = await preview(seqs);
  assert.equal(full.rows.length,302);
  await start(full);
  const complete = await done();
  assert.equal(complete.state,'done');
  assert.equal(complete.saved.length,seqs.length);
  assert.equal(new Set(complete.saved).size,seqs.length);
  assert.equal(JSON.parse(readFileSync(file)).rows.length,304);
  assert.ok(!readdirSync(dir).some(name=>name.includes('-history-')));
  writeFileSync(file,' '.repeat(2*1024*1024)+readFileSync(file,'utf8'));
  const current = (await client.quality(30)).lifecycleStudy;
  assert.equal(current.rows.length,304);
  assert.equal(new Set(current.rows.slice(2).map(row=>row.analyzedAt)).size,2);
  assert.equal((await api.preview({days:7,ep,mode:'latest'})).known.length,304);
  await runStudy([...args,'--ep',ep],{log:line=>logs.push(JSON.parse(line))});
  assert.equal(logs.at(-1).known,304);
  const first = current.rows.find(row=>row.seq===9);
  assert.equal(first.analyzedAt,batchAt);
  assert.equal(first.repeat.same,true);
  const next = await preview([9,10,12]);
  assert.deepEqual(next.rows.map(r=>r.seq),[12]);
  assert.deepEqual(next.known,[9,10]);
  assert.equal((await preview(seqs,{repeat:true})).rows.length,302);
});

test('cleanup requires an unchanged preview, deletes only the selected EP and invalidates pending starts',async t=>{
  const {agent,dir,file,client,api,preview,start,done} = await analysisFixture(t,{qualityAnalysis:{
    fetchImpl:async (_,init) => answer(JSON.parse(JSON.parse(init.body).input[1].content)),
  }});
  const before = await client.quality(30);
  const db = join(agent.dataDir,'superagent.sqlite3');
  const modified = statSync(db).mtimeMs;
  const study = studyId(ep);
  const first = await preview([9,10]);
  await start(first);
  await done();
  await start(await preview([9],{repeat:true}));
  await done();
  await start(await preview([10],{ep:'ep-second'}));
  await done();
  const pending = await preview([12]);
  const keep = ['lifecycle.json','readme.md',study+'-inputs-extra.jsonl','fake-ep-a-lifecycle.json',study+'-custom.json'];
  for (const name of keep) writeFileSync(join(dir,name),'untouched');
  if (process.platform !== 'win32') {
    keep.push(study+'-inputs-32.jsonl');
    symlinkSync(join(dir,'readme.md'),join(dir,keep.at(-1)));
  }
  writeFileSync(join(dir,study+'-history-123.json'),'{}');
  const inventory = await api.cleanup({study});
  assert.equal(inventory.results,2);
  assert.equal(inventory.files,5);
  assert.equal(inventory.models,1);
  assert.ok(inventory.bytes>0);
  assert.ok(!JSON.stringify(inventory).includes(dir));
  for (const input of [{},{study:'*'},{study:'../outside'},{study,confirm:true},{study,path:db},
    {study,confirm:false,version:inventory.version},{study,version:inventory.version}]) {
    await assert.rejects(api.cleanup(input),{code:'invalid_analysis'});
  }
  await assert.rejects(api.cleanup({study:'all',confirm:true,version:inventory.version}),{code:'study_changed'});
  writeFileSync(file,readFileSync(file,'utf8')+'\n');
  await assert.rejects(api.cleanup({study,confirm:true,version:inventory.version}),{code:'study_changed'});
  assert.equal((await client.quality(30,study)).lifecycleStudy.rows.length,2);
  const version = (await api.cleanup({study})).version;
  assert.deepEqual(await api.cleanup({study,version,confirm:true}),{deleted:5});
  await assert.rejects(start(pending),{code:'preview_expired'});
  assert.equal((await client.quality(30,study)).lifecycleStudy,null);
  assert.equal((await client.quality(30)).lifecycleStudy.model,'ep-second');
  assert.equal((await api.status()).job.model,'ep-second');
  // Re-analyze the removed EP and verify that clearing all files spans both.
  const another = await preview([9]);
  assert.equal(another.known.length,0);
  await start(another);
  await done();
  const all = await api.cleanup({study:'all'});
  assert.equal(all.results,2);
  assert.equal(all.models,2);
  assert.equal(all.files,4);
  assert.deepEqual(await api.cleanup({study:'all',version:all.version,confirm:true}),{deleted:4});
  assert.deepEqual((await api.status()),{job:null});
  assert.deepEqual(readdirSync(dir).sort(),keep.sort());
  for (const name of keep) assert.equal(readFileSync(join(dir,name),'utf8'),'untouched');
  const after = await client.quality(30);
  assert.equal(after.lifecycleStudy,null);
  assert.deepEqual(after.studies,[]);
  assert.deepEqual(before.rows,after.rows);
  assert.equal(statSync(db).mtimeMs,modified);
});
