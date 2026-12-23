// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, unlink, writeFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redactPasswordsAndApiKeys } from '../../../daemon/src/logger.mjs';
import { validEp, validKey } from '../../console/quality-ark.js';
import { readRange } from '../../console/quality-range.js';
import { digest } from './history-text.mjs';
import { arkJudge } from './history-ark.mjs';
import { qualityWindow, qualityWorker } from './quality.mjs';
import { historyVersion, compatibleHistory, studyHistory, historyEstimate, historyFormat, historyTemperature } from './history-model.mjs';
import { localTimeline } from './history-timeline.mjs';

export const historyRoute = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/quality\/analysis\/history$/;

const reject=(code='invalid_analysis',status=400)=>{throw Object.assign(new Error(code),{code,status});};
const token=id=>typeof id==='string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);
const positive=n=>Number.isSafeInteger(n) && n>0;
const busy=job=>job && ['running','stopping'].includes(job.state);
const life=10*60_000;

// Task reports are stored outside the instance or read-only archive.
function results(dir,scope) {
  const folder=path.join(dir,scope);
  const file=id=>path.join(folder,id+'.json');
  async function exists() {
    const stat=await lstat(folder).catch(err=>{if (err.code!=='ENOENT') throw err;});
    if (stat && !stat.isDirectory()) reject('history_storage',409);
    return !!stat;
  }
  async function load(id) {
    if (!token(id) || !await exists()) reject('analysis_not_found',404);
    const stat=await lstat(file(id)).catch(()=>null);
    if (!stat?.isFile()) reject('analysis_not_found',404);
    let saved;
    try {
      // Older reports can contain unmasked excerpts. Leave the file untouched.
      saved=JSON.parse(await readFile(file(id),'utf8'),(_,value)=>
        typeof value==='string' ? redactPasswordsAndApiKeys(value) : value);
    } catch { reject('invalid_study',409); }
    if (saved?.id!==id || saved.scope!==scope || !validEp(saved.model) || !positive(saved.createdAt) ||
        !Array.isArray(saved.seqs) || !saved.seqs.length || !saved.seqs.every(positive) ||
        !Array.isArray(saved.anchors) || !saved.anchors.every(positive) || saved.anchors.length!==saved.seqs.length ||
        !Array.isArray(saved.unrelated) || !Array.isArray(saved.goals) ||
        !saved.goals.every(g=>typeof g?.name==='string' && g.assessment?.status &&
          [g.rows,g.main,g.checks,g.gaps,g.steps].every(Array.isArray))) reject('invalid_study',409);
    return saved;
  }
  return {
    load,
    async list(start,end) {
      if (!await exists()) return [];
      // A follow-up can be weeks after the seed. Only user messages in
      // the goal qualify, never neighbouring chat or downstream activity.
      const inWindow=at=>at>=start && at<end;
      function hasMessage(goal) {
        const main=new Set(goal.main);
        return goal.rows.some(row=>row?.type==='message' && !row.background && main.has(row.seq) && inWindow(row.at));
      }
      const items=[];
      for (const name of await readdir(folder)) {
        if (!name.endsWith('.json') || !token(name.slice(0,-5))) continue;
        const item=await load(name.slice(0,-5)).catch(()=>null);
        if (!item || !(item.anchors.some(inWindow) || item.goals.some(hasMessage))) continue;
        const {id,createdAt,seqs,model,goals,version}=item;
        items.push({id,createdAt,seqs,model,current:compatibleHistory(version),
          goals:goals.map(g=>({name:g.name,status:g.assessment.status,main:g.main,
            issue:g.assessment.first?.text ?? g.checks.find(c=>c.verdict==='risk')?.reason}))});
      }
      return items.sort((a,b)=>b.createdAt-a.createdAt);
    },
    async save(item) {
      if (!await exists()) await mkdir(folder,{recursive:true,mode:0o700});
      if (!await exists()) reject('history_storage',409);
      const temp=file(item.id)+'.tmp';
      try {
        await writeFile(temp,JSON.stringify({...item,scope}),{mode:0o600,flag:'wx'});
        await rename(temp,file(item.id));
      } finally { await rm(temp,{force:true}); }
    },
    async remove(id) {
      await load(id);
      await unlink(file(id));
    },
  };
}

function validate(body) {
  const schema={
    list:['days','start','end'],prepare:['seqs','days','start','end','wide'],open:['id'],remove:['id','confirm'],
    inspect:['id','seq'],start:['id','ep','key','confirm'],
    resume:['id'],cancel:['id'],status:[],
  };
  if (!body || typeof body!=='object' || typeof body.action!=='string' || !Object.hasOwn(schema,body.action) ||
      Object.keys(body).some(k=>k!=='action' && !schema[body.action].includes(k))) reject();
  const {action,seqs}=body;
  if (['list','prepare'].includes(action) && !readRange(body)) reject();
  if (schema[action].includes('id') && !token(body.id)) reject();
  if (action==='prepare') {
    if (!Array.isArray(seqs) || seqs.length!==1 || !positive(seqs[0])) reject();
    // Already-open tabs send wide:false and check that it is echoed before
    // starting a study. Never forward this retired option to the reader.
    if (Object.hasOwn(body,'wide') && body.wide!==false) reject();
  }
  if (action==='inspect' && !positive(body.seq)) reject();
  if (schema[action].includes('confirm') && body.confirm!==true) reject();
  if (action==='start') {
    if (!validEp(body.ep)) reject('invalid_configuration');
    if (!validKey(body.key)) reject('analysis_key_required');
  }
}

function previewInfo(plan,estimate) {
  const {seqs,start,end,total,skipped,groups,messages,initial,earlierAt}=plan;
  return {seqs,start,end,estimate,total,skipped,groups,messages,initial:initial.length,earlierAt};
}

export function historyService({archive,fetchImpl,historyDir=path.join(os.homedir(),'.ov-superagent','quality-history')}) {
  const previews=new Map(), jobs=new Map(), pending=new Map();
  function forget(id) {
    clearTimeout(previews.get(id)?.timer);
    previews.delete(id);
  }
  function ticket(scope,metadata) {
    const id=randomUUID(), expiresAt=Date.now()+life;
    if (previews.size>=8) forget(previews.keys().next().value);
    previews.set(id,{...metadata,scope,expiresAt,timer:setTimeout(()=>forget(id),life).unref()});
    return {id,expiresAt};
  }
  function fetchPreview(scope,id) {
    const p=previews.get(id);
    if (!p || p.scope!==scope || p.expiresAt<=Date.now()) reject('preview_expired',409);
    return p;
  }
  // A previous tab's read may still be finishing after navigation. Allow
  // one waiting preview per instance, without running two scans of its DB.
  async function readInOrder(scope,read) {
    const queue=pending.get(scope) ?? {count:0,tail:Promise.resolve()};
    if (queue.count>=2 || (!queue.count && pending.size>=2)) reject('analysis_busy',409);
    pending.set(scope,queue);
    queue.count++;
    queue.tail=queue.tail.then(read,read);
    try { return await queue.tail; }
    finally {
      if (--queue.count===0) pending.delete(scope);
    }
  }

  function startJob(scope,storage,body) {
    if (busy(jobs.get(scope)?.job)) reject('analysis_busy',409);
    const p=fetchPreview(scope,body.id);
    if (p.used) reject('preview_expired',409);
    if (p.resume && p.resume.model!==body.ep) reject('invalid_configuration');
    p.used=true;
    const checkpoint=p.resume?.checkpoint ?? [];
    const job={id:randomUUID(),state:'running',startedAt:Date.now(),model:body.ep,
      seqs:p.plan.seqs,calls:0,tokens:0,limit:p.estimate.limit};
    if (p.resume) job.reused=checkpoint.length;
    const controller=new AbortController();
    const {signal}=controller;
    const ask=arkJudge({ep:body.ep,key:body.key,signal,fetchImpl,
      responseFormat:historyFormat,temperature:historyTemperature});
    const infer=async (prompt,input)=>{
      signal.throwIfAborted();
      if (job.calls>=job.limit) throw new Error('history_budget');
      job.calls++;
      const answer=await ask(prompt,input).catch(err=>{
        // Ark may report usage even when its output cannot be parsed.
        if (err.message==='invalid_assessment') job.tokens+=err.tokens ?? 0;
        throw err;
      });
      job.tokens+=answer.tokens;
      signal.throwIfAborted();
      return answer;
    };
    function progress(stage,step,total) { Object.assign(job,{stage,step,total}); }
    const handle={job,controller};
    jobs.set(scope,handle);
    const totals=()=>({calls:job.calls+(p.resume?.calls??0),tokens:job.tokens+(p.resume?.tokens??0)});
    async function execute() {
      const result=await studyHistory(p.plan,{infer,progress,checkpoint,remaining:()=>job.limit-job.calls});
      signal.throwIfAborted();
      const {seqs,start,end,groups,earlierAt}=p.plan;
      const item={version:historyVersion,id:job.id,model:job.model,createdAt:Date.now(),...totals(),
        seqs,start,end,groups,earlierAt,anchors:p.plan.messages.filter(m=>m.seed).map(m=>m.at),...result};
      await storage.save(item);
      job.saved=job.id;
      job.goals=result.goals.length;
      job.state='done';
    }
    handle.done=execute().catch(err=>{
      job.state=signal.aborted?'stopped':'failed';
      if (job.state!=='failed') return;
      job.error= /^(http_\d{3}|invalid_assessment|history_budget|history_too_large|study_changed)$/.test(err.message)?
        err.message:err.name==='TimeoutError'?'timeout':'history_failed';
      if (job.error==='invalid_assessment' && ['json','incomplete','text','enum','seeds','action','input','evidence','citations','format'].includes(err.problem)) {
        job.problem=err.problem;
      }
      // Retry is a new single-use preview of the same frozen material. No
      // request body, credential, unvalidated answer or partial file survives.
      if (checkpoint.length && /^(invalid_assessment|timeout|http_429|http_5\d\d)$/.test(job.error)) {
        const resume={model:job.model,checkpoint,...totals()};
        job.retry={...ticket(scope,{plan:p.plan,estimate:p.estimate,resume}),steps:checkpoint.length};
      }
    }).finally(()=>{
      job.finishedAt=Date.now();
      if (p.resume) forget(body.id);
      delete handle.controller;
      delete handle.done;
    });
    return {job};
  }

  return {
    async handle(agent,body) {
      validate(body);
      const scope=digest([agent.dataDir,agent.id,archive?.start,archive?.end]);
      const storage=results(historyDir,scope);
      const {action,id,seq}=body;
      const current=jobs.get(scope);
      const dataDir=agent.dataDir;
      if (action==='status') return {job:current?.job??null};
      if (action==='resume') {
        const p=fetchPreview(scope,id);
        if (p.used || !p.resume) reject('preview_expired',409);
        return {id,expiresAt:p.expiresAt,...previewInfo(p.plan,p.estimate),
          resume:{model:p.resume.model,steps:p.resume.checkpoint.length}};
      }
      if (action==='cancel') {
        if (current?.job.id!==id) reject('analysis_not_found',404);
        if (busy(current.job)) {
          current.job.state='stopping';
          current.controller.abort();
        }
        return {job:current.job};
      }
      if (action==='start') return startJob(scope,storage,body);
      if (action==='remove') {
        if (busy(current?.job)) reject('analysis_busy',409);
        await storage.remove(id);
        if (current?.job.id===id) jobs.delete(scope);
        return {removed:true};
      }
      if (action==='open') {
        const {scope:_,...item}=await storage.load(id);
        return {...item,current:compatibleHistory(item.version)};
      }
      if (action==='inspect') {
        const {plan}=fetchPreview(scope,id);
        const message=plan.messages.find(m=>m.seq===seq);
        if (!message) reject();
        return {events:plan.events.filter(e=>e.seqs.includes(seq) || e.id===message.previous || message.quotes.includes(e.id))};
      }
      const window=qualityWindow(archive,readRange(body));
      const {start,end}=window;
      if (action==='list') return {window,items:await storage.list(start,end),job:current?.job??null};
      if (end<=start) reject('history_scope',400);
      return readInOrder(scope,async ()=>{
        const history={seqs:body.seqs,start,end,availableStart:window.availableStart};
        const plan=await qualityWorker({dataDir,history});
        const estimate=historyEstimate(plan);
        const timeline=localTimeline(plan);
        return {...ticket(scope,{plan,estimate}),...timeline,...previewInfo(plan,estimate),
          ...(body.wide===false ? {wide:false} : {})};
      });
    },
    async close() {
      for (const id of previews.keys()) forget(id);
      for (const h of jobs.values()) h.controller?.abort();
      await Promise.all([...jobs.values()].map(h=>h.done));
    },
  };
}
