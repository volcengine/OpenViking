// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import { historyService } from './history-service.mjs';
import { qualityWorker } from './quality.mjs';
import { executeBatch, selectCases } from './quality-batch.mjs';
import { arkJudge } from './quality-judge.mjs';
import { studyId, studyModel } from './quality-config.mjs';
import { validEp, validKey } from '../../console/quality-ark.js';
import { readRange, rangeFields } from '../../console/quality-range.js';
import { counterPacket } from './quality-counter.mjs';
import { listStudies, loadStudy, resultFile, studyCleanup, studyVersion } from './quality-study.mjs';

export const analysisRoute = /^\/api\/instances\/([a-z][a-z0-9-]{0,31})\/quality\/analysis(?:\/(counts|preview|start|cancel|cleanup|history))?$/;
const lifetime = 10 * 60_000;
const active = job => ['running','stopping'].includes(job?.state);
function reject(status,code) {
  throw Object.assign(new Error(code),{status,code});
}
function checkBody(body,allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !allowed.includes(key))) reject(400,'invalid_analysis');
}
function checkIds(seqs) {
  if (!Array.isArray(seqs) || !seqs.length ||
      !seqs.every(seq => Number.isSafeInteger(seq) && seq > 0) ||
      new Set(seqs).size !== seqs.length) reject(400,'invalid_analysis');
}

function validate(body) {
  checkBody(body,['days','start','end','mode','limit','includePrivate','seqs','repeat','trace','ep']);
  if ((body.ep !== undefined || body.repeat === true) && !validEp(body.ep)) reject(400,'invalid_configuration');
  if (!readRange(body) ||
      (body.limit !== undefined && (!Number.isSafeInteger(body.limit) || body.limit < 1)) ||
      !['sample','latest','filtered','manual'].includes(body.mode) ||
      (body.includePrivate !== undefined && typeof body.includePrivate !== 'boolean') ||
      (body.repeat !== undefined && typeof body.repeat !== 'boolean') ||
      (body.trace !== undefined && !['auto','off','all'].includes(body.trace))) reject(400,'invalid_analysis');
  if (body.mode === 'filtered' || body.mode === 'manual') {
    checkIds(body.seqs);
    if (body.mode === 'manual' && body.limit !== undefined && body.seqs.length !== body.limit) reject(400,'invalid_analysis');
  } else if (body.seqs !== undefined || body.repeat) reject(400,'invalid_analysis');
}

function targetsFor(data,{mode,seqs}) {
  if (mode === 'latest') return null;
  if (mode === 'sample') return selectCases(data,data.rows.length+data.audit.length);
  return seqs.map(seq => ({seq,cohort:mode}));
}

async function selection(agent,quality,options,study) {
  const {includePrivate,limit} = options;
  const data = await quality(agent,readRange(options),study);
  const {start,end,availableEnd} = data;
  const baseline = study ? data.lifecycleStudy : null;
  if (baseline && baseline.model !== options.ep) reject(409,'invalid_study');
  const traced = new Set(baseline?.rows.filter(row=>row.feedback).map(row=>row.seq));
  const verified = new Set((baseline?.rows ?? []).filter(row =>
    row.review.verdict !== 'risk' || row.counter).map(row => row.seq));
  return {dataDir:agent.dataDir,start,end,availableEnd,plan:{
    targets:targetsFor(data,options),verified,includePrivate,limit,feedbackSeqs:new Set(data.feedbackSeqs),traced,
  }};
}

// One preview is a short-lived, single-use snapshot of the exact permitted
// inputs. No browser-supplied prompts, database paths, model URLs or results.
async function planBatch(agent,file,quality,options,study) {
  const version = studyVersion(file);
  const {ep,days,mode,repeat = false} = options;
  let existing;
  // A preview without an EP is local only. Do not deduplicate against the
  // model being viewed or issue a token that could launch a billable run.
  try { if (ep) existing = loadStudy(file); } catch { reject(409,'invalid_study'); }
  if (existing && existing.model !== ep) reject(409,'invalid_study');
  const range = readRange(options);
  const inputs = await selection(agent,quality,options,study);
  const {start,end} = inputs;
  const rows = new Map(existing?.rows.map(row => [row.seq,row]));
  const trace = repeat ? 'off' : options.trace ?? 'auto';
  const batch = await qualityWorker({...inputs,plan:{...inputs.plan,rows,frozen:repeat,skipAnalyzed:!repeat,trace}});
  if (version !== studyVersion(file)) reject(409,'study_changed');
  const id = ep ? randomUUID() : null;
  const {counts,episodes,skipped,known} = batch;
  const preview = {id,days,mode,ep,study,repeat,start,end,expiresAt:id ? Date.now()+lifetime : null,
    candidates:counts.selected,skipped,known,
    remaining:counts.selected-counts.excluded-known.length-episodes.length,
    rows:episodes.map(({seq,cohort,episode,extra,feedback,traceOnly}) => ({
      seq,cohort,at:episode.at,until:episode.until,traceOnly,feedback:feedback?.input,
      // Local preview of the masked data. The actual calls split this into
      // blind input, observations and conditional counterevidence.
      input:traceOnly ? undefined : counterPacket(extra,episode,undefined).input,
    }))};
  return {file,id,model:ep,study,trace,repeat,range,mode,version,existing,episodes,counts,preview};
}

export function createQualityJobs({archive,quality,fetchImpl,historyDir}) {
  const history = historyService({archive,fetchImpl,historyDir});
  const previews = new Map(), jobs = new Map(), pending = new Set();
  function forget(id) {
    clearTimeout(previews.get(id)?.timer);
    previews.delete(id);
  }
  async function preview(agent,file,body) {
    validate(body);
    if (pending.has(file) || pending.size >= 2 || active(jobs.get(file)?.job)) reject(409,'analysis_busy');
    pending.add(file);
    try {
      const study = body.ep ? studyId(body.ep) : '';
      const {preview,...plan} = await planBatch(agent,resultFile(agent.dataDir,archive,study),quality,body,study);
      plan.source = file;
      plan.expiresAt = preview.expiresAt;
      if (plan.id && plan.episodes.length) {
        if (previews.size >= 4) forget(previews.keys().next().value);
        plan.timer = setTimeout(() => forget(plan.id),lifetime).unref();
        previews.set(plan.id,plan);
      }
      return preview;
    } finally {
      pending.delete(file);
    }
  }

  function forgetSource(file) {
    for (const [id,item] of previews) if (item.source === file) forget(id);
  }

  function cleanup(file,body) {
    checkBody(body,['study','version','confirm']);
    const {study,version,confirm} = body;
    if (study !== 'all' && !studyModel(study)) reject(400,'invalid_analysis');
    const preview = confirm === undefined && version === undefined;
    if (!preview && (confirm !== true || typeof version !== 'string')) reject(400,'invalid_analysis');
    const job = jobs.get(file)?.job;
    if (pending.has(file) || active(job)) reject(409,'analysis_busy');
    let plan;
    try { plan = studyCleanup(file,study); } catch { reject(409,'cleanup_failed'); }
    if (preview) return plan.summary;
    if (!plan.summary.files || plan.summary.version !== version) reject(409,'study_changed');
    forgetSource(file);
    if (study === 'all' || job?.study === study) jobs.delete(file);
    quality.clear();
    try { plan.remove(); } catch { reject(409,'cleanup_failed'); }
    return {deleted:plan.summary.files};
  }

  function start(file,body) {
    checkBody(body,['previewId','seqs','key','confirm']);
    checkIds(body.seqs);
    if (body.confirm !== true || typeof body.previewId !== 'string') reject(400,'invalid_analysis');
    if (active(jobs.get(file)?.job) || pending.has(file)) reject(409,'analysis_busy');
    const plan = previews.get(body.previewId);
    if (!plan || plan.source !== file || plan.expiresAt <= Date.now()) reject(409,'preview_expired');
    if (studyVersion(plan.file) !== plan.version) reject(409,'study_changed');
    const selected = new Set(body.seqs);
    const episodes = plan.episodes.filter(e => selected.has(e.seq));
    if (episodes.length !== selected.size) reject(400,'invalid_analysis');
    if (!validKey(body.key)) reject(400,'analysis_key_required');

    const {range,mode,repeat,model,study,trace} = plan;
    const controller = new AbortController();
    const {signal} = controller;
    const infer = arkJudge({key:body.key,ep:model,fetchImpl,signal});
    // Starting a run invalidates other tabs' old previews for this source.
    forgetSource(file);
    const job = {id:randomUUID(),startedAt:Date.now(),state:'running',...rangeFields(range),mode,repeat,model,study,trace,
      total:episodes.length,completed:[],failed:[],calls:0,tokens:0,seqs:body.seqs};
    const handle = {job,controller};
    jobs.set(file,handle);
    const judge = async (prompt,payload) => {
      signal.throwIfAborted();
      job.calls++;
      const result = await infer(prompt,payload);
      job.tokens += result.tokens;
      return result;
    };
    const progress = ({seq,reason,observed}) => reason ? job.failed.push({seq,reason,...(observed ? {observed:true}:{})}) : job.completed.push(seq);
    handle.done = executeBatch({...plan,episodes,progress,judge,signal}).then(({batchAt,saved,traced}) => {
      job.batchAt = batchAt;
      job.saved = saved ?? [];
      job.traced = traced;
      job.state = signal.aborted ? 'stopped' : job.failed.length ?
        (job.saved.length ? 'partial' : 'failed') : 'done';
    }).catch(error => {
      job.error = error.message === 'study_changed' ? 'study_changed' : 'analysis_save_failed';
      job.batchAt = plan.counts.batchAt;
      job.saved = plan.counts.saved ?? [];
      job.state = job.saved.length ? 'partial' : 'failed';
    }).finally(() => {
      job.finishedAt = Date.now();
      delete handle.controller;
      delete handle.done;
    });
    return {job};
  }

  return {
    async handle(agent,action,body) {
      if (action === 'history') return history.handle(agent,body);
      const file = resultFile(agent.dataDir,archive);
      const current = jobs.get(file);
      if (!action) return {job:current?.job ?? null};
      if (action === 'counts') {
        validate(body);
        if (body.trace !== undefined || body.repeat !== undefined) reject(400,'invalid_analysis');
        // Reuse the current scan for a new EP. Counts never create a runnable
        // preview, read a credential or send any message text to the browser.
        const study = listStudies(file).find(item=>item.model === body.ep)?.id ?? '';
        const inputs = await selection(agent,quality,body,study);
        return qualityWorker({...inputs,countsOnly:true});
      }
      if (action === 'preview') return preview(agent,file,body);
      if (action === 'start') return start(file,body);
      if (action === 'cleanup') return cleanup(file,body);
      checkBody(body,['jobId']);
      if (!current || current.job.id !== body.jobId) reject(404,'analysis_not_found');
      if (active(current.job)) {
        current.job.state = 'stopping';
        current.controller.abort();
      }
      return {job:current.job};
    },
    async close() {
      for (const id of previews.keys()) forget(id);
      for (const {controller} of jobs.values()) controller?.abort();
      await Promise.all([history.close(),...[...jobs.values()].map(item => item.done)]);
    },
  };
}
