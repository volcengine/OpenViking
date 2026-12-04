#!/usr/bin/env node
// Integration suite for agent runtimes: a real Core, a real harness CLI with a
// real model, driven through the probe Connector. See README.md.
//
//   node tests/integration/run.mjs --runtime <id> [--model <m>] [--effort <e>]
//        [--other <id>[:<model>]|none] [--layer runtime|rules|all | --core | --case <id,...>] [--list]
//        [--report <file.json>] [--keep] [--superagent <checkout>] [--no-image-input]
//        [--baseline <report.json>] [--pass-env <NAME,...>]
//
// Two layers (CASES.md section 1). The runtime layer, the default, is what a
// runtime is accepted on: VERDICT ACCEPTED (every core case passed), REJECTED
// (a core case failed) or INCOMPLETE (a core case blocked, skipped or not
// run). The rules layer holds the product's delivery and decision rules, run
// on one reference runtime: RULES HELD (every case passed), BROKEN (one
// failed) or INCOMPLETE.
//
// Exit code: 0 ACCEPTED and HELD, as far as judged; 1 REJECTED, BROKEN or a
// regression against --baseline; 2 usage; 3 INCOMPLETE or the runtime is
// unavailable.

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Blocked, createBench, TimedOut } from './support/bench.mjs';
import { superagentDir } from './support/instance.mjs';

// The product needs Node >= 22.19 (package.json engines). An older Node fails
// on its syntax or on node:sqlite, which reads like a broken product.
const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 19)) {
  process.stderr.write(`Node >= 22.19 is required, this is ${process.version}\n`);
  process.exit(2);
}

const here = path.dirname(fileURLToPath(import.meta.url));
const FLAGS = ['runtime', 'model', 'effort', 'case', 'report', 'other', 'superagent', 'baseline', 'pass-env', 'layer'];
const LAYERS = ['runtime', 'rules', 'all'];
// A case without `layer` is a runtime case.
const layerOf = (item) => item.layer ?? 'runtime';

// CASES.md section 4. The main instance (scheduler legacy) runs first; the
// cases that need another scheduler come last, so each such Core boots once.
// F5b is last on the main instance: a changed soul starts a new session at the
// next restart or harness start, which F2 and F9b would take for a lost one.
const ORDER = [
  'A1', 'G4', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9', 'B1', 'B2', 'B3', 'B5', 'C1', 'C2', 'D1', 'D2', 'D3',
  'E1', 'E2', 'E3', 'E4', 'E5', 'G1', 'G2', 'G3', 'H1', 'H2', 'F1', 'F4', 'F6', 'F6b', 'F7', 'F5', 'F2', 'F3', 'F9', 'F9b', 'F8', 'F5b',
  'B4', 'E6', 'I1',
];
// F8 switches to a second Core-tool runtime: any the catalog declares, its CLI
// taken to be named after it. Without --other the first one on PATH is taken,
// these first and in this order, then the rest in the catalog's order; claude
// comes last because it bills a subscription. A built-in runtime (durable) has
// no CLI on PATH and needs a model route of its own, so it is never picked.
const SWITCH_PREFERENCE = ['pi', 'codex', 'traex', 'opencode', 'agy', 'dsh'];
const SWITCH_LAST = ['claude'];
// --no-image-input: the host states that the configured model reads no pictures (A4 is then blocked).
// --core: only the core cases, the ones the verdict depends on (a full run costs the harness account far more quota).
// --trace: each Core writes every runtime protocol frame to <instance>/logs/runtime-trace.ndjson (implies --keep).
const SWITCHES = ['list', 'keep', 'no-image-input', 'core', 'trace'];

function usage(problem) {
  process.stderr.write(`${problem}\nusage: node tests/integration/run.mjs --runtime <id> [--model <m>] [--effort <e>] [--other <id>[:<model>]|none] [--layer runtime|rules|all | --core | --case <id,...>] [--list] [--report <file.json>] [--keep] [--trace] [--superagent <checkout>] [--no-image-input] [--baseline <report.json>] [--pass-env <NAME,...>]\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index].replace(/^--/, '');
    if (argv[index].startsWith('--') && SWITCHES.includes(name)) args[name] = true;
    else if (argv[index].startsWith('--') && FLAGS.includes(name) && argv[index + 1] !== undefined) args[name] = argv[index += 1];
    else usage(`unknown or incomplete argument: ${argv[index]}`);
  }
  return args;
}

async function loadCases() {
  const cases = [];
  for (const file of fs.readdirSync(path.join(here, 'cases')).filter((name) => name.endsWith('.mjs')).sort()) {
    cases.push(...(await import(pathToFileURL(path.join(here, 'cases', file)).href)).default);
  }
  const ids = cases.map((item) => item.id);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice) throw new Error(`case id ${twice} is defined twice`);
  return cases;
}

// CASES.md and cases/ must say the same thing: every case of the section 5
// matrix exists with exactly that row's rules, every section 3 rule is proven
// by exactly one case, no case is outside the catalog, and the run order
// names every case. With --case, only the selected cases must exist.
function catalogProblems(cases, selected = null) {
  const text = fs.readFileSync(path.join(here, 'CASES.md'), 'utf8');
  const section = (number) => text.split(/^## /m).find((part) => part.startsWith(`${number}.`)) ?? '';
  const quoted = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
  const rules = section(3).split('\n').filter((line) => line.startsWith('| `')).map((line) => quoted(line.split('|')[1])[0]);
  const matrix = new Map();
  const problems = [];
  for (const line of section(5).split('\n')) {
    const [, ids = '', proves = ''] = line.split('|').map((cell) => cell.trim());
    if (!/^[A-Z]\d/.test(ids)) continue;
    const [caseIds, ruleGroups] = [ids.split('/').map((id) => id.trim()), proves.split('/').map(quoted)];
    if (caseIds.length !== ruleGroups.length) problems.push(`matrix row "${ids}" names ${caseIds.length} cases and ${ruleGroups.length} rule groups`);
    caseIds.forEach((id, index) => matrix.set(id, ruleGroups[index] ?? []));
  }
  // Core cases and rules cases: "(core)" or "(rules)" in the case's first cell of the section 4 tables.
  const marked = (mark) => new Set(section(4).split('\n').map((line) => line.split('|')[1]?.trim() ?? '')
    .filter((cell) => /^[A-Z]\d/.test(cell) && cell.includes(`(${mark})`)).map((cell) => cell.split(' ')[0]));
  const [core, rulesLayer] = [marked('core'), marked('rules')];
  const proven = [...matrix.values()].flat();
  for (const rule of rules) {
    const times = proven.filter((item) => item === rule).length;
    if (times !== 1) problems.push(`rule ${rule} is proven by ${times} cases in the matrix`);
  }
  for (const rule of new Set(proven)) if (!rules.includes(rule)) problems.push(`matrix rule ${rule} is not in section 3`);
  for (const id of matrix.keys()) if (!ORDER.includes(id)) problems.push(`case ${id} is not in the run order`);
  for (const id of ORDER) if (!matrix.has(id)) problems.push(`run order names ${id}, which is not in the matrix`);
  const checked = selected ? cases.filter((item) => selected.includes(item.id)) : cases;
  for (const item of checked) {
    if (!matrix.has(item.id)) problems.push(`case ${item.id} is not in the catalog`);
    else if (JSON.stringify(item.rules ?? []) !== JSON.stringify(matrix.get(item.id))) {
      problems.push(`case ${item.id} proves [${(item.rules ?? []).join(', ')}], the matrix says [${matrix.get(item.id).join(', ')}]`);
    }
    if (Boolean(item.core) !== core.has(item.id)) problems.push(`case ${item.id} is ${item.core ? '' : 'not '}core in cases/, ${core.has(item.id) ? '' : 'not '}in CASES.md`);
    if (!['runtime', 'rules'].includes(layerOf(item))) problems.push(`case ${item.id} has the unknown layer ${item.layer}`);
    if ((layerOf(item) === 'rules') !== rulesLayer.has(item.id)) problems.push(`case ${item.id} is ${layerOf(item) === 'rules' ? '' : 'not '}a rules case in cases/, ${rulesLayer.has(item.id) ? '' : 'not '}in CASES.md`);
    if (item.core && layerOf(item) !== 'runtime') problems.push(`case ${item.id} is core outside the runtime layer`);
  }
  if (!selected) for (const id of matrix.keys()) if (!cases.some((item) => item.id === id)) problems.push(`case ${id} has no implementation in cases/`);
  return problems;
}

function failOnCatalog(problems) {
  if (!problems.length) return;
  process.stderr.write(`CASES.md and cases/ diverge:\n${problems.map((line) => `  - ${line}`).join('\n')}\n`);
  process.exit(2);
}

const onPath = (bin) => (process.env.PATH ?? '').split(path.delimiter).some((dir) => fs.existsSync(path.join(dir, bin)));

// The runtime F8 switches to: --other <id>[:<model>], --other none, or the first startable one.
function switchCandidates() {
  const rank = (id) => (SWITCH_LAST.includes(id) ? Infinity : SWITCH_PREFERENCE.indexOf(id) + 1 || SWITCH_PREFERENCE.length + 1);
  return RUNTIME_IDS.filter((id) => getRuntimeDefinition(id)?.capabilities.agentTools === 'core')
    .map((id, index) => ({ id, index }))
    .sort((a, b) => (rank(a.id) === rank(b.id) ? a.index - b.index : rank(a.id) < rank(b.id) ? -1 : 1))
    .map(({ id }) => id);
}

function switchTarget(runtimeId, effort, wanted) {
  if (wanted === 'none') return null;
  const [id, ...model] = wanted ? wanted.split(':') : [switchCandidates().find((other) => other !== runtimeId && onPath(other))];
  if (!id) return null;
  const definition = getRuntimeDefinition(id);
  if (!definition || definition.id === runtimeId || definition.capabilities.agentTools !== 'core') usage(`--other needs a Core-tool runtime other than ${runtimeId}: ${wanted}`);
  return {
    id: definition.id, model: model.join(':'), effort: definition.efforts.includes(effort) ? effort : '',
    effortControl: definition.capabilities.effortControl,
  };
}

const withTimeout = (promise, ms, what) => {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new TimedOut(`${what} exceeded its ${ms} ms limit`)), ms); }),
  ]).finally(() => clearTimeout(timer));
};

// One fixed-token turn before any case: a runtime that cannot answer it (CLI
// missing, not logged in, model unknown) is unavailable, not failing.
async function preflight(bench) {
  const t = bench.scope('preflight');
  const token = t.token('READY');
  t.owner.direct(`Reply with exactly ${token} and nothing else.`);
  let reason;
  try {
    await t.waitFor('the answer or the end of the turn', () => t.answered({ contains: token }) ?? t.turns()[0], 120_000);
    await t.idle();
    if (t.answered({ contains: token })) return null;
    reason = `the runtime did not answer a one-word request (turn ${t.turns()[0].outcome})`;
  } catch (error) {
    reason = `the runtime did not answer a one-word request: ${error.message}`;
  }
  // A failed turn's notice, or what the model printed instead, is the why.
  const said = await t.said();
  return said ? `${reason}; ${said}` : reason;
}

// Which product a report judged: the checkout's branch and commit, when it is a git checkout.
function gitHead(dir) {
  const git = (...argv) => { try { return execFileSync('git', ['-C', dir, ...argv], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; } };
  return { branch: git('rev-parse', '--abbrev-ref', 'HEAD'), commit: git('rev-parse', '--short', 'HEAD') };
}

function table(rows) {
  const widths = rows[0].map((_, column) => Math.max(...rows.map((row) => String(row[column]).length)));
  return rows.map((row) => row.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd()).join('\n');
}

const args = parseArgs(process.argv.slice(2));
// Extra variables a harness needs to sign in (support/instance.mjs, passEnv).
if (args['pass-env']) process.env.SA_IT_PASS_ENV = [process.env.SA_IT_PASS_ENV, args['pass-env']].filter(Boolean).join(',');
// A trace is read after the run, so its instance directory stays.
if (args.trace) args.keep = true;
// The product under test: another checkout's Core and its own declarations, so
// a branch is gated by this suite before either is merged.
const productDir = path.resolve(args.superagent ?? superagentDir);
const daemonSrc = (file) => pathToFileURL(path.join(productDir, 'packages', 'daemon', 'src', file)).href;
if (!fs.existsSync(path.join(productDir, 'packages', 'daemon', 'src', 'main.mjs'))) usage(`not a superagent checkout: ${productDir}`);
// The product modules the suite reads: what each runtime declares about itself,
// and (until the catalog declares `worker`) the list of worker runtimes.
const { getRuntimeDefinition, RUNTIME_IDS } = await import(daemonSrc('runtime-catalog.mjs'));
const WORKER_RUNTIMES = await import(daemonSrc('worker-executor.mjs')).then((module) => module.WORKER_RUNTIMES ?? [], () => []);
const cases = (await loadCases()).sort((a, b) => (ORDER.indexOf(a.id) + 1 || Infinity) - (ORDER.indexOf(b.id) + 1 || Infinity));
if (args.list) {
  console.log(table([['CASE', 'LAYER', 'CORE', 'SCHEDULER', 'TITLE', 'RULES'], ...cases.map((item) => [item.id, layerOf(item), item.core ? 'core' : '', item.scheduler ?? 'legacy', item.title, (item.rules ?? []).join(', ')])]));
  failOnCatalog(catalogProblems(cases));
  console.log('\nCASES.md and cases/ agree.');
  process.exit(0);
}
const definition = args.runtime ? getRuntimeDefinition(args.runtime) : null;
if (!definition) usage(args.runtime ? `unknown runtime: ${args.runtime} (the catalog has ${RUNTIME_IDS.join(', ')})` : '--runtime is required');
const runtime = {
  id: definition.id, model: args.model ?? '', effort: args.effort ?? '',
  capabilities: definition.capabilities, efforts: definition.efforts, models: definition.models,
  productDir, imageInput: !args['no-image-input'], trace: Boolean(args.trace),
  // A capability the catalog does not declare yet counts as not declared.
  worker: 'worker' in definition.capabilities ? definition.capabilities.worker === true : WORKER_RUNTIMES.includes(definition.id),
};
runtime.other = switchTarget(runtime.id, runtime.effort, args.other);
if (args.case && (args.core || args.layer)) usage('--case excludes --core and --layer');
if (args.layer && !LAYERS.includes(args.layer)) usage(`--layer is one of ${LAYERS.join(', ')}`);
if (args.core && (args.layer ?? 'runtime') !== 'runtime') usage('--core runs the core cases, which are all in the runtime layer');
// Without --case: the runtime layer, unless --layer names the rules layer or both.
const layer = args.case ? 'cases' : args.layer ?? 'runtime';
const wanted = args.case ? args.case.split(',')
  : cases.filter((item) => (layer === 'all' || layerOf(item) === layer) && (!args.core || item.core)).map((item) => item.id);
const missing = wanted.filter((id) => !cases.some((item) => item.id === id));
if (missing.length) usage(`unknown case: ${missing.join(', ')}`);
failOnCatalog(catalogProblems(cases, args.case ? wanted : null));
const selected = cases.filter((item) => wanted.includes(item.id));

const startedAt = new Date();
const results = [];
const record = (item, result, reason = '', durationMs = 0, evidence = undefined, notes = undefined) => {
  results.push({ id: item.id, title: item.title, rules: item.rules ?? [], layer: layerOf(item), core: Boolean(item.core), result, reason, durationMs, ...(notes && Object.keys(notes).length ? { notes } : {}), ...(evidence ? { evidence } : {}) });
  console.log(`${result.toUpperCase().padEnd(7)} ${item.id}  ${item.title}${reason ? `  (${reason.split('\n')[0]})` : ''}${notes && Object.keys(notes).length ? `  ${JSON.stringify(notes)}` : ''}`);
};

const runnable = [];
for (const item of selected) {
  if (item.requires && !item.requires(runtime)) record(item, 'skip', 'the runtime does not declare the capability this case needs');
  else runnable.push(item);
}

// One Core per scheduler, in run order: the main one (legacy) first.
const groups = [];
for (const item of runnable) {
  const scheduler = item.scheduler ?? 'legacy';
  if (groups.at(-1)?.scheduler === scheduler) groups.at(-1).cases.push(item);
  else groups.push({ scheduler, cases: [item] });
}

let unavailable = null;   // the main instance's reason, or the first instance's
let deadAfter = null;     // the runtime stopped answering mid-run: every case left is blocked with this reason
for (const group of groups) {
  if (deadAfter) {
    for (const item of group.cases) record(item, 'blocked', deadAfter);
    continue;
  }
  const bench = await createBench({ runtime, keep: Boolean(args.keep), scheduler: group.scheduler });
  console.log(`# ${runtime.id}${runtime.model ? ` ${runtime.model}` : ''}${runtime.effort ? ` (${runtime.effort})` : ''}, scheduler ${group.scheduler}${runtime.other ? `, switch target ${runtime.other.id}` : ''}${productDir === superagentDir ? '' : `, product ${productDir}`}, instance ${bench.instance.root}${args.trace ? `, trace ${bench.instance.files.trace}` : ''}`);
  let down = null;
  try {
    await bench.start();
    down = await preflight(bench);
  } catch (error) {
    down = error.message;
  }
  if (down && (group.scheduler === 'legacy' || unavailable === null)) unavailable = down;
  let timeouts = 0;   // cases in a row that ended on a timeout
  for (const item of group.cases) {
    if (deadAfter) { record(item, 'blocked', deadAfter); continue; }
    if (down) { record(item, 'blocked', `runtime unavailable (scheduler ${group.scheduler}): ${down}`); continue; }
    const t = bench.scope(item.id);
    const began = Date.now();
    let timedOut = false;
    try {
      await withTimeout(item.run(t), item.timeoutMs ?? 180_000, `case ${item.id}`);
      record(item, 'pass', '', Date.now() - began, undefined, t.notes);
    } catch (error) {
      timedOut = error instanceof TimedOut;
      // A timeout alone does not say why: add what the runtime said meanwhile (a quota notice, a 429).
      const said = timedOut ? await t.said().catch(() => '') : '';
      const reason = said ? `${error.message}; ${said}` : error.message;
      if (error instanceof Blocked) record(item, 'blocked', reason, Date.now() - began, undefined, t.notes);
      else {
        record(item, 'fail', reason, Date.now() - began, {
          deliveries: t.deliveries().map(({ action, conversation, replyTo, text }) => ({ action, conversation, replyTo, text: text.slice(0, 300) })),
          activities: t.activities().slice(-25).map(({ kind, status, inboundSeq, summary }) => ({ kind, status, inboundSeq, summary: String(summary ?? '').slice(0, 160) })),
        }, t.notes);
      }
    }
    // The next case starts from a quiet Core; one that will not settle is replaced by a restart.
    await bench.idle({ timeoutMs: 60_000 }).catch(async () => {
      await bench.instance.kill();
      await bench.instance.start();
    }).catch((error) => { down = `the Core did not come back after case ${item.id}: ${error.message}`; });
    // Two timeouts in a row look like a runtime that died mid-run: ask the
    // preflight's one word again rather than wait out every case left.
    timeouts = timedOut ? timeouts + 1 : 0;
    if (timeouts === 2 && !down) {
      const reason = await preflight(bench);
      if (reason) {
        deadAfter = `runtime unavailable after ${item.id}: ${reason}`;
        unavailable ??= deadAfter;
      }
      timeouts = 0;
    }
  }
  await bench.dispose();
  if (args.keep) console.log(`# kept ${bench.instance.root}${args.trace ? `, trace ${bench.instance.files.trace}` : ''}`);
}

const count = (result) => results.filter((item) => item.result === result).length;
const summary = { pass: count('pass'), fail: count('fail'), skip: count('skip'), blocked: count('blocked') };
console.log(`\n${table([['CASE', 'LAYER', 'CORE', 'RESULT', 'SECONDS', 'TITLE'], ...results.map((item) => [item.id, item.layer, item.core ? 'core' : '', item.result, (item.durationMs / 1000).toFixed(1), item.title])])}`);
console.log(`\n${runtime.id}: ${unavailable ? `UNAVAILABLE (${unavailable.split('\n')[0]})` : 'available'}; ${Object.entries(summary).map(([key, value]) => `${value} ${key}`).join(', ')}; ${args.case ? 'selected cases' : args.core ? 'core-only run' : `layer ${layer}`}`);

// Runtime cases the model answered in a turn's text, calling no delivery tool (CASES.md section 2, Answer).
const textAnswers = results.filter((item) => item.notes?.['answered in text']).map((item) => item.id);
if (textAnswers.length) console.log(`answered in the turn's text, no delivery tool called: ${textAnswers.join(', ')}`);

const line = (item) => `${item.id} ${item.result}: ${item.reason.split('\n')[0].slice(0, 200)}`;
const ran = (name) => results.filter((item) => item.layer === name);
const notJudged = (items, all) => [...items.filter((item) => ['blocked', 'skip'].includes(item.result)).map(line),
  ...all.filter((item) => !results.some((done) => done.id === item.id)).map((item) => `${item.id} not run`)];
// The runtime verdict: a runtime that fails a core case cannot be offered to
// users at all; its other cases that did not pass are its known gaps.
const coreFailed = results.filter((item) => item.core && item.result === 'fail');
const coreOpen = notJudged(results.filter((item) => item.core), cases.filter((item) => item.core));
const verdict = !ran('runtime').length ? null : unavailable ? 'UNAVAILABLE' : coreFailed.length ? 'REJECTED' : coreOpen.length ? 'INCOMPLETE' : 'ACCEPTED';
const knownGaps = ran('runtime').filter((item) => !item.core && item.result !== 'pass').map(line);
if (verdict) {
  console.log(`\nVERDICT ${verdict}`);
  for (const item of coreFailed) console.log(`  core failed: ${line(item)}`);
  for (const text of coreOpen) console.log(`  core not judged: ${text}`);
  if (knownGaps.length) console.log(`known gaps (non-core):\n${knownGaps.map((text) => `  ${text}`).join('\n')}`);
}
// The rules verdict: each case is a rule the product holds on the reference
// runtime, so every case counts.
const rulesFailed = ran('rules').filter((item) => item.result === 'fail');
const rulesOpen = notJudged(ran('rules'), cases.filter((item) => layerOf(item) === 'rules'));
const rulesVerdict = !ran('rules').length ? null : unavailable ? 'UNAVAILABLE' : rulesFailed.length ? 'BROKEN' : rulesOpen.length ? 'INCOMPLETE' : 'HELD';
if (rulesVerdict) {
  console.log(`\nRULES ${rulesVerdict}`);
  for (const item of rulesFailed) console.log(`  rule failed: ${line(item)}`);
  for (const text of rulesOpen) console.log(`  rule not judged: ${text}`);
}
// --baseline: every case that passed there and does not pass now, core or not.
const regressions = [];
if (args.baseline) {
  const before = JSON.parse(fs.readFileSync(path.resolve(args.baseline), 'utf8'));
  for (const item of results) {
    if (item.result !== 'pass' && before.results.some((old) => old.id === item.id && old.result === 'pass')) regressions.push(line(item));
  }
  console.log(regressions.length ? `REGRESSIONS against ${args.baseline}:\n${regressions.map((text) => `  ${text}`).join('\n')}` : `no regression against ${args.baseline}`);
}

const report = {
  suite: 'superagent-runtime-integration',
  startedAt: startedAt.toISOString(),
  finishedAt: new Date().toISOString(),
  host: { platform: process.platform, arch: process.arch, node: process.version, os: os.release() },
  product: { dir: productDir, ...gitHead(productDir) },
  runtime: { id: runtime.id, model: runtime.model, effort: runtime.effort, capabilities: runtime.capabilities, worker: runtime.worker, imageInput: runtime.imageInput, switchTarget: runtime.other },
  layer,
  coreOnly: Boolean(args.core),
  available: !unavailable,
  unavailableReason: unavailable,
  summary,
  verdict: { verdict, coreFailed: coreFailed.map(line), coreNotJudged: coreOpen, knownGaps, ...(args.baseline ? { baseline: path.resolve(args.baseline), regressions } : {}) },
  rules: { verdict: rulesVerdict, failed: rulesFailed.map(line), notJudged: rulesOpen },
  textAnswers,
  results,
};
const reportFile = path.resolve(args.report ?? path.join(here, 'reports', `${runtime.id}.json`));
fs.mkdirSync(path.dirname(reportFile), { recursive: true });
fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
console.log(`report: ${reportFile}`);
const verdicts = [verdict, rulesVerdict].filter(Boolean);
process.exit(verdicts.some((item) => ['REJECTED', 'BROKEN'].includes(item)) || regressions.length ? 1
  : verdicts.every((item) => ['ACCEPTED', 'HELD'].includes(item)) ? 0 : 3);
