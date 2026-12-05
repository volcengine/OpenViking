#!/usr/bin/env node
// Integration suite for agent runtimes: a real Core, a real harness CLI with a
// real model, driven through the probe Connector. See README.md.
//
//   node tests/integration/run.mjs --runtime <id> [--model <m>] [--effort <e>]
//        [--other <id>[:<model>]|none] [--layer runtime|rules|all | --core | --case <id,...>] [--list]
//        [--report <file.json>] [--keep] [--superagent <checkout>] [--no-image-input]
//        [--baseline <report.json>] [--pass-env <NAME,...>]
//
// Two sets of cases. cases/ is the runtime suite, the default: what a runtime
// is accepted on (CASES.md). VERDICT ACCEPTED (every core case passed),
// REJECTED (a core case failed) or INCOMPLETE (a core case blocked, skipped or
// not run). rules/cases/ is the rules suite (rules/CASES.md): the product's
// delivery and decision rules, which do not vary with the runtime and are run
// on one reference runtime when the policy or the main process's rules change:
// RULES HELD (every case passed), BROKEN (one failed) or INCOMPLETE.
//
// A case id says what the case is. Runtime: a scenario letter (M messages and
// the tool channel, L input during a live turn, U unattended operation and
// isolation, T telemetry, S session and settings, W workers), a number, and a
// trailing C on a core case: M1C, S6C, T2. Rules: P and a number. Cases run in
// that order.
//
// Exit code: 0 ACCEPTED and HELD, as far as judged; 1 REJECTED, BROKEN or a
// regression against --baseline; 2 usage; 3 INCOMPLETE or the runtime is
// unavailable.

import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Blocked, BLOCKED_BY, createBench, TimedOut } from './support/bench.mjs';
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
// Where each suite's cases and catalogue are.
const SUITES = { runtime: { dir: 'cases', catalog: 'CASES.md' }, rules: { dir: path.join('rules', 'cases'), catalog: path.join('rules', 'CASES.md') } };
// The runtime suite's scenarios, in run order. S comes last on the shared
// instance (its cases restart, kill and switch), and within it S12: a changed
// soul starts a new session at the next restart or harness start, which S7C
// and S10C would take for a lost one. F runs after it because its case needs
// an instance of its own, as do U4C, W1 and the last three rules cases: each
// such Core boots once, in this order.
const SCENARIOS = ['M', 'L', 'U', 'O', 'T', 'S', 'F', 'W'];
const ID = { runtime: new RegExp(`^[${SCENARIOS.join('')}]\\d+C?$`), rules: /^P\d+$/ };
const layerOf = (item) => item.layer;
const isCore = (item) => item.layer === 'runtime' && item.id.endsWith('C');
const position = (item) => [item.layer === 'rules' ? 1 : 0, SCENARIOS.indexOf(item.id[0]), Number(item.id.match(/\d+/)[0])];
const inOrder = (a, b) => position(a).map((value, index) => value - position(b)[index]).find((diff) => diff !== 0) ?? 0;
// S11C switches to a second Core-tool runtime: any the catalog declares, its CLI
// taken to be named after it. Without --other the first one on PATH is taken,
// these first and in this order, then the rest in the catalog's order; claude
// comes last because it bills a subscription.
const SWITCH_PREFERENCE = ['pi', 'codex', 'traex', 'opencode', 'agy', 'dsh'];
const SWITCH_LAST = ['claude'];
// --no-image-input: the host states that the configured model reads no pictures (M3 is then blocked).
// --core: only the core cases, the ones the verdict depends on (a full run costs the harness account far more quota).
// --trace: each Core writes every runtime protocol frame to <instance>/logs/runtime-trace.ndjson (implies --keep).
const SWITCHES = ['list', 'selftest', 'keep', 'no-image-input', 'core', 'trace'];

function usage(problem) {
  process.stderr.write(`${problem}\nusage: node tests/integration/run.mjs --runtime <id> [--model <m>] [--effort <e>] [--other <id>[:<model>]|none] [--layer runtime|rules|all | --core | --case <id,...>] [--list] [--selftest] [--report <file.json>] [--keep] [--trace] [--superagent <checkout>] [--no-image-input] [--baseline <report.json>] [--pass-env <NAME,...>]\n`);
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

// Every case of both suites, each with the layer its folder gives it.
async function loadCases() {
  const cases = [];
  for (const [layer, { dir }] of Object.entries(SUITES)) {
    for (const file of fs.readdirSync(path.join(here, dir)).filter((name) => name.endsWith('.mjs')).sort()) {
      for (const item of (await import(pathToFileURL(path.join(here, dir, file)).href)).default) {
        if (!ID[layer].test(item.id)) throw new Error(`case id ${item.id} in ${path.join(dir, file)} is not a ${layer} id`);
        cases.push({ ...item, layer });
      }
    }
  }
  const ids = cases.map((item) => item.id);
  const twice = ids.find((id, index) => ids.indexOf(id) !== index);
  if (twice) throw new Error(`case id ${twice} is defined twice`);
  return cases.sort(inOrder);
}

// A suite's catalogue and its cases must say the same thing: every case of
// the section 5 matrix exists with exactly that row's rules, every section 3
// rule is proven by exactly one case, and no case is outside the catalogue.
// With --case, only the selected cases must exist.
function catalogProblems(cases, selected = null) {
  const problems = [];
  for (const [layer, { catalog }] of Object.entries(SUITES)) {
    const text = fs.readFileSync(path.join(here, catalog), 'utf8');
    const section = (number) => text.split(/^## /m).find((part) => part.startsWith(`${number}.`)) ?? '';
    const quoted = (cell) => [...cell.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    const rules = section(3).split('\n').filter((line) => line.startsWith('| `')).map((line) => quoted(line.split('|')[1])[0]);
    const matrix = new Map();
    for (const line of section(5).split('\n')) {
      const [, id = '', proves = ''] = line.split('|').map((cell) => cell.trim());
      if (ID[layer].test(id)) matrix.set(id, quoted(proves));
    }
    const proven = [...matrix.values()].flat();
    for (const rule of rules) {
      const times = proven.filter((item) => item === rule).length;
      if (times !== 1) problems.push(`${catalog}: rule ${rule} is proven by ${times} cases in the matrix`);
    }
    for (const rule of new Set(proven)) if (!rules.includes(rule)) problems.push(`${catalog}: matrix rule ${rule} is not in section 3`);
    const mine = cases.filter((item) => item.layer === layer);
    for (const item of selected ? mine.filter((item) => selected.includes(item.id)) : mine) {
      if (!matrix.has(item.id)) problems.push(`case ${item.id} is not in ${catalog}`);
      else if (JSON.stringify(item.rules ?? []) !== JSON.stringify(matrix.get(item.id))) {
        problems.push(`case ${item.id} proves [${(item.rules ?? []).join(', ')}], ${catalog} says [${matrix.get(item.id).join(', ')}]`);
      }
    }
    if (!selected) for (const id of matrix.keys()) if (!mine.some((item) => item.id === id)) problems.push(`${catalog}: case ${id} has no implementation`);
    // The runtime catalogue names the core cases in a sentence (section 1,
    // "Core cases."), count in words included: it has to name exactly the
    // cases whose id ends in C.
    if (layer === 'runtime' && !selected) {
      const sentence = section(1).split('\n').find((line) => line.startsWith('**Core cases.**')) ?? '';
      const [, word = '', list = ''] = sentence.match(/ (\w+) are: ([^.]+)\./) ?? [];
      const named = list.match(/\b[A-Z]\d+C\b/g) ?? [];
      const core = mine.filter(isCore).map((item) => item.id);
      if (JSON.stringify([...named].sort()) !== JSON.stringify([...core].sort())) {
        problems.push(`${catalog}: the core cases named in section 1 are [${named.join(', ')}], the cases say [${core.join(', ')}]`);
      }
      if (NUMBER_WORDS.indexOf(word.toLowerCase()) !== core.length) {
        problems.push(`${catalog}: section 1 counts "${word}" core cases, there are ${core.length}`);
      }
    }
  }
  return problems;
}
const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];

function failOnCatalog(problems) {
  if (!problems.length) return;
  process.stderr.write(`the catalogues and the cases diverge:\n${problems.map((line) => `  - ${line}`).join('\n')}\n`);
  process.exit(2);
}

const onPath = (bin) => (process.env.PATH ?? '').split(path.delimiter).some((dir) => fs.existsSync(path.join(dir, bin)));

// The runtime S11C switches to: --other <id>[:<model>], --other none, or the first startable one.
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
const cases = await loadCases();
// Everything the suite can check about itself without a CLI, a model or a
// Core: the stand-in, the servers U4C plants, the outage F1C and P18 inject, and the
// shape of every case (support/selftest.mjs).
if (args.selftest) {
  const { selfTest } = await import('./support/selftest.mjs');
  const failed = await selfTest({ productDir, cases });
  failOnCatalog(catalogProblems(cases));
  console.log(failed.length ? `\n${failed.length} self-test(s) failed:\n${failed.map((line) => `  - ${line}`).join('\n')}`
    : '\nThe suite\'s own machinery holds, and the catalogues and the cases agree.');
  process.exit(failed.length ? 2 : 0);
}
if (args.list) {
  console.log(table([['CASE', 'LAYER', 'CORE', 'INSTANCE', 'TITLE', 'RULES'], ...cases.map((item) => [item.id, layerOf(item), isCore(item) ? 'core' : '', `${item.scheduler ?? 'legacy'}${item.instance ? ', its own' : ''}`, item.title, (item.rules ?? []).join(', ')])]));
  failOnCatalog(catalogProblems(cases));
  const core = cases.filter(isCore).map((item) => item.id);
  const count = (layer) => cases.filter((item) => layerOf(item) === layer).length;
  console.log(`\nruntime: ${count('runtime')} cases, ${core.length} core (${core.join(', ')}); rules: ${count('rules')} cases`);
  console.log('The catalogues and the cases agree.');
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
if (args.core && (args.layer ?? 'runtime') !== 'runtime') usage('--core runs the core cases, which are all runtime cases');
// Without --case: the runtime suite, unless --layer names the rules suite or both.
const layer = args.case ? 'cases' : args.layer ?? 'runtime';
const wanted = args.case ? args.case.split(',')
  : cases.filter((item) => (layer === 'all' || layerOf(item) === layer) && (!args.core || isCore(item))).map((item) => item.id);
const missing = wanted.filter((id) => !cases.some((item) => item.id === id));
if (missing.length) usage(`unknown case: ${missing.join(', ')}`);
failOnCatalog(catalogProblems(cases, args.case ? wanted : null));
const selected = cases.filter((item) => wanted.includes(item.id));

const startedAt = new Date();
const results = [];
// A blocked case also carries why it was not exercised (support/bench.mjs
// BLOCKED_BY): a missing host precondition, a model that did not take the
// step, or a capability the runtime does not have. The three are told apart
// everywhere a result is shown.
const outcome = (item) => (item.result === 'blocked' ? `blocked:${item.blockedBy ?? 'model'}` : item.result);
const record = (item, result, reason = '', durationMs = 0, evidence = undefined, notes = undefined, blockedBy = undefined) => {
  const row = { id: item.id, title: item.title, rules: item.rules ?? [], layer: layerOf(item), core: isCore(item), result, ...(result === 'blocked' ? { blockedBy: blockedBy ?? 'model' } : {}), reason, durationMs, ...(notes && Object.keys(notes).length ? { notes } : {}), ...(evidence ? { evidence } : {}) };
  results.push(row);
  console.log(`${outcome(row).toUpperCase().padEnd(16)} ${item.id}  ${item.title}${reason ? `  (${reason.split('\n')[0]})` : ''}${notes && Object.keys(notes).length ? `  ${JSON.stringify(notes)}` : ''}`);
};

const runnable = [];
for (const item of selected) {
  if (item.requires && !item.requires(runtime)) record(item, 'skip', 'the runtime does not declare the capability this case needs');
  else runnable.push(item);
}

// One Core per group, in run order: the shared one (legacy) first, then
// another scheduler's, then every case that asked for an instance of its own
// (`own`: a Core built differently, such as one whose model route is broken
// or whose harness reads a planted config home). Such a case gets a group to
// itself, and whatever it set up is taken down with that Core.
const groups = [];
for (const item of runnable.filter((item) => !item.instance)) {
  const scheduler = item.scheduler ?? 'legacy';
  if (groups.at(-1)?.scheduler === scheduler) groups.at(-1).cases.push(item);
  else groups.push({ scheduler, own: null, cases: [item] });
}
// They come last, whatever their id: the cases that share an instance are
// then taken by one Core each, as before.
for (const item of runnable.filter((item) => item.instance)) {
  groups.push({ scheduler: item.scheduler ?? 'legacy', own: item, cases: [item] });
}

let unavailable = null;   // the shared instance's reason, or the first instance's
let deadAfter = null;     // the runtime stopped answering mid-run: every case left is blocked with this reason
for (const group of groups) {
  if (deadAfter) {
    for (const item of group.cases) record(item, 'blocked', deadAfter, 0, undefined, undefined, 'host');
    continue;
  }
  // What the case needs in place before its Core starts: instance overrides,
  // and a reason when the host cannot offer them for this runtime.
  let setup = null;
  if (group.own) {
    setup = await group.own.instance(runtime).catch((error) => ({ blocked: `the instance ${group.own.id} needs could not be prepared: ${error.message}`, blockedBy: 'host' }));
    if (setup?.blocked) {
      for (const item of group.cases) record(item, 'blocked', setup.blocked, 0, undefined, undefined, setup.blockedBy ?? 'host');
      await setup.dispose?.().catch(() => {});
      continue;
    }
  }
  const bench = await createBench({ runtime, keep: Boolean(args.keep), scheduler: group.scheduler, overrides: setup?.overrides });
  console.log(`# ${runtime.id}${runtime.model ? ` ${runtime.model}` : ''}${runtime.effort ? ` (${runtime.effort})` : ''}, scheduler ${group.scheduler}${group.own ? `, instance of ${group.own.id}` : ''}${runtime.other ? `, switch target ${runtime.other.id}` : ''}${productDir === superagentDir ? '' : `, product ${productDir}`}, instance ${bench.instance.root}${args.trace ? `, trace ${bench.instance.files.trace}` : ''}`);
  let down = null;
  try {
    await bench.start();
    // A case whose own instance has no working model route (F1C, P18) says so:
    // asking it for one word would call every one of its cases unavailable.
    if (group.own?.preflight !== false) down = await preflight(bench);
  } catch (error) {
    down = error.message;
  }
  // Only a shared instance says whether the runtime itself is available: a
  // Core built for one case that will not answer blocks that case alone.
  if (down && !group.own && (group.scheduler === 'legacy' || unavailable === null)) unavailable = down;
  let timeouts = 0;   // cases in a row that ended on a timeout
  for (const item of group.cases) {
    if (deadAfter) { record(item, 'blocked', deadAfter, 0, undefined, undefined, 'host'); continue; }
    if (down) { record(item, 'blocked', `runtime unavailable (scheduler ${group.scheduler}): ${down}`, 0, undefined, undefined, 'host'); continue; }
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
      if (error instanceof Blocked) record(item, 'blocked', reason, Date.now() - began, undefined, t.notes, error.blockedBy);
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
  await setup?.dispose?.().catch(() => {});
}

const count = (result) => results.filter((item) => item.result === result).length;
const blockedBy = Object.fromEntries(BLOCKED_BY.map((cause) => [cause, results.filter((item) => item.result === 'blocked' && item.blockedBy === cause).length]).filter(([, value]) => value));
const summary = { pass: count('pass'), fail: count('fail'), skip: count('skip'), blocked: count('blocked'), ...(Object.keys(blockedBy).length ? { blockedBy } : {}) };
console.log(`\n${table([['CASE', 'LAYER', 'CORE', 'RESULT', 'SECONDS', 'TITLE'], ...results.map((item) => [item.id, item.layer, item.core ? 'core' : '', outcome(item), (item.durationMs / 1000).toFixed(1), item.title])])}`);
console.log(`\n${runtime.id}: ${unavailable ? `UNAVAILABLE (${unavailable.split('\n')[0]})` : 'available'}; ${Object.entries(summary).filter(([key]) => key !== 'blockedBy').map(([key, value]) => `${value} ${key}${key === 'blocked' && value ? ` (${Object.entries(blockedBy).map(([cause, times]) => `${times} ${cause}`).join(', ')})` : ''}`).join(', ')}; ${args.case ? 'selected cases' : args.core ? 'core-only run' : `layer ${layer}`}`);

// Runtime cases the model answered in a turn's text, calling no delivery tool (CASES.md section 2, Answer).
const textAnswers = results.filter((item) => item.notes?.['answered in text']).map((item) => item.id);
if (textAnswers.length) console.log(`answered in the turn's text, no delivery tool called: ${textAnswers.join(', ')}`);

const line = (item) => `${item.id} ${outcome(item)}: ${item.reason.split('\n')[0].slice(0, 200)}`;
const ran = (name) => results.filter((item) => item.layer === name);
const notJudged = (items, all) => [...items.filter((item) => ['blocked', 'skip'].includes(item.result)).map(line),
  ...all.filter((item) => !results.some((done) => done.id === item.id)).map((item) => `${item.id} not run`)];
// The runtime verdict: a runtime that fails a core case cannot be offered to
// users at all; its other cases that did not pass are its known gaps.
const coreFailed = results.filter((item) => item.core && item.result === 'fail');
const coreOpen = notJudged(results.filter((item) => item.core), cases.filter(isCore));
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
