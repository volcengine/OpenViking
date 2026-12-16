// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Explicit command-line entry point. The local Console and CLI share the
// same evidence builder, checks, inference limits and sidecar format.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { withDatabase } from './instance.mjs';
import { qualityReader } from './quality.mjs';
import { writeBlindBatch } from './quality-blind.mjs';
import { arkJudge, protocol } from './quality-judge.mjs';
import { studyId } from './quality-config.mjs';
import { dateOptions } from '../../console/quality-range.js';
import { loadStudy, resultFile, studyVersion } from './quality-study.mjs';
import { collectEpisodes, executeBatch, messagesInRange, selectCases } from './quality-batch.mjs';
export { evaluationSeed, selectCases } from './quality-batch.mjs';

const help = 'node src/console/quality-run.mjs (--archive DIR | --data-dir DIR) [--days 1|7|30 | --from YYYY-MM-DD --to YYYY-MM-DD] [--seq 42,73] [--private] [--ep EP_ID] [--trace auto|off|all] ([--limit N] [--repeat] [--run] | --prepare NEW_DIR)\nThe default range is the last 7 days. Custom dates include both local calendar days. Without --limit, use all eligible messages or the exact --seq list. --run requires an explicit Ark --ep and ARK_API_KEY. --prepare requires --ep.';

export async function runStudy(args, {infer,log=console.log} = {}) {
  const {values:v} = parseArgs({args,options:{
    archive:{type:'string'},'data-dir':{type:'string'},ep:{type:'string'},trace:{type:'string',default:'auto'},
    days:{type:'string'},from:{type:'string'},to:{type:'string'},limit:{type:'string'},seq:{type:'string'},
    private:{type:'boolean'},repeat:{type:'boolean'},run:{type:'boolean'},prepare:{type:'string'},help:{type:'boolean'},
  }});
  if (v.help) { log(help); return; }
  const pinned = v.seq?.split(',').map(Number) ?? [];
  const limit = v.limit === undefined ? undefined : Number(v.limit);
  const range = dateOptions(v);
  if (Boolean(v.archive) === Boolean(v['data-dir']) || !range
    || (v.prepare !== undefined && (!v.prepare || v.limit !== undefined || v.repeat || v.run))
    || (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || pinned.length > limit))
    || pinned.some(s => !Number.isSafeInteger(s) || s < 1) || !['auto','off','all'].includes(v.trace)) throw new Error(help);
  const study = v.ep !== undefined || v.run || v.repeat || v.prepare ? studyId(v.ep) : '';
  const judge = v.run ? infer ?? arkJudge({key:process.env.ARK_API_KEY,ep:v.ep}) : null;
  const dataDir = v.archive ? path.resolve(v.archive,'index') : path.resolve(v['data-dir']);
  let archive;
  if (v.archive) {
    const manifest = JSON.parse(await readFile(path.resolve(v.archive,'raw','manifest.json'),'utf8'));
    archive = {start:manifest.window_start_ms,end:manifest.cutoff_ms,analysisDir:path.resolve(v.archive,'analysis','lifecycle')};
    if (![archive.start,archive.end].every(Number.isSafeInteger) || archive.start < 0 || archive.start >= archive.end) throw new Error('invalid_window');
  }
  const file = resultFile(dataDir,archive,study);
  const version = studyVersion(file);
  const existing = study ? loadStudy(file) : null;
  if (study && existing && existing.model !== v.ep) throw new Error('invalid_study');
  if ((v.repeat || v.prepare) && !existing) throw new Error('missing_baseline');
  const rows = new Map(existing?.rows.map(row => [row.seq,row]));
  const data = await qualityReader(archive)({dataDir},range,study);
  const baseline = existing ? data.lifecycleStudy : null;
  const verified = new Set((baseline?.rows ?? []).filter(row =>
    row.review.verdict !== 'risk' || row.counter).map(row => row.seq));
  const {episodes,counts,known} = withDatabase({dataDir}, reader => {
    let targets;
    if (v.prepare || v.repeat) {
      targets = [...new Set(pinned.length ? pinned : verified)].map(seq=>({seq}));
    } else if (limit !== undefined) {
      targets = selectCases(data,limit,pinned);
    } else {
      targets = pinned.length ? [...new Set(pinned)].map(seq=>({seq,cohort:'manual'}))
        : messagesInRange(reader,data.start,data.end);
    }
    return collectEpisodes(reader,{
      targets,rows,verified,limit,start:data.start,end:data.end,availableEnd:data.availableEnd,includePrivate:v.private,
      trace:v.trace,feedbackSeqs:new Set(data.feedbackSeqs),traced:new Set(baseline?.rows.filter(r=>r.feedback).map(r=>r.seq)),
      frozen:v.repeat || !!v.prepare,extra:v.run,skipAnalyzed:!v.repeat && !v.prepare && !pinned.length,
    });
  });
  if (v.prepare) {
    const batch = await writeBlindBatch(path.resolve(v.prepare),episodes.map(item=>item.episode));
    log(JSON.stringify({...batch,excluded:counts.excluded,stale:data.lifecycleStudy?.stale ?? 0,requests:0}));
    return {...counts,...batch};
  }
  const feedback = episodes.filter(e=>e.feedback).length;
  log(JSON.stringify({protocol,ep:v.ep,...(v.from ? {from:v.from,to:v.to} : {days:range}),
    selected:counts.selected,excluded:counts.excluded,known:known.length,feedback,
    eligible:episodes.length,run:Boolean(v.run),repeat:Boolean(v.repeat),
    maxRequests:6*episodes.filter(e=>!e.traceOnly).length+2*feedback}));
  if (!v.run || !episodes.length) return counts;
  return executeBatch({file,version,existing,episodes,counts,judge,log,model:v.ep,repeat:v.repeat});
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runStudy(process.argv.slice(2)).then(counts => {
    if (counts?.failed) process.exitCode = 1;
  }).catch(error => {
    console.error(error.message === help || error.message === 'invalid_configuration' ? help : 'Quality analysis failed: '+(
      /^(?:invalid_window|invalid_study|invalid_configuration|missing_baseline|database_missing|database_unreadable|no_valid_inputs|batch_already_exists|duplicate_input|invalid_cutoff)$/.test(error.message)
        ? error.message : 'check the archive, model configuration and arguments'));
    process.exitCode = 1;
  });
}
