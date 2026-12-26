// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { getRuntimeDefinition, modelIdProblem, modelIdSymbols, RUNTIME_IDS, staticModelRuntime } from './runtime-catalog.mjs';

// The entry of a runtime's model list that `name` names: its id, in any
// case, or for a provider/model id (Pi) the model part when only one
// provider lists it.
export function listedModel(list, name) {
  const wanted = String(name ?? '').toLowerCase();
  if (!wanted) return null;
  const exact = list.find((entry) => String(entry.id).toLowerCase() === wanted);
  if (exact) return exact;
  const tails = list.filter((entry) => String(entry.id).includes('/') && String(entry.id).split('/').slice(1).join('/').toLowerCase() === wanted);
  return tails.length === 1 ? tails[0] : null;
}

// A model id goes to a worker's CLI as an argument (task_create): never one
// that reads as an option, and no longer than the tool's schema allows.
const WORKER_MODEL = /^[A-Za-z0-9].{0,99}$/;

// Why `runtime` cannot take `model` for a task's worker, or null, with what
// the router does instead: the id rule /model applies to that runtime, then
// the runtime catalogue. A runtime with a fixed catalogue takes its listed
// models only; the others take any id, except a name the catalogue lists for
// another runtime. That one is never a reason to pass a runtime the person
// did not name.
export function workerModelProblem(model, runtime) {
  if (!WORKER_MODEL.test(model) || modelIdProblem(model, runtime)) {
    return `model must be a model id (letters, digits and ${modelIdSymbols(runtime).join('')}, starting with a letter or digit, at most 100 characters). Pass a model ${runtime} takes, or omit model for the workers' own`;
  }
  const definition = getRuntimeDefinition(runtime);
  const owner = staticModelRuntime(model);
  if (owner === runtime) return null;
  const names = definition?.models ?? [];
  if (definition?.capabilities.modelCatalog === 'static') return `${runtime} runs only ${names.join(', ')}; got "${model}". Pass one of those, or omit model for the workers' own`;
  if (owner) {
    return `"${model}" is a ${owner} model, and this task's worker runs on ${runtime}${names.length ? `, which names ${names.join(', ')} or takes a full model id` : ''}. Do not pass runtime ${owner} for it unless the person named that runtime: ask them whether to run it on ${owner}, or create the task without model and tell them ${runtime} does not run "${model}"`;
  }
  return null;
}

const workerDefinitions = RUNTIME_IDS.map(getRuntimeDefinition).filter((def) => def.capabilities.worker);
const FIELDS = ['id', 'description', 'runtime', 'model', 'effort', 'instructions', 'instructionsFile', 'skills', 'enabled'];
export const profileRevision = (profiles) => createHash('sha256').update(JSON.stringify(profiles)).digest('hex');

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const singleLine = (value, max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const localPath = (value) => singleLine(value, 1024) && (value.startsWith('~/') || path.isAbsolute(value) || path.posix.isAbsolute(value));

// Shared by the manifest and standalone daemon. Never take a path, role or
// model from the router when it selects a profile.
export function validateWorkerProfiles(profiles = [], label = 'workerProfiles') {
  if (!Array.isArray(profiles) || profiles.length > 16) throw new Error(`${label} must be an array of at most 16 profiles`);
  const ids = new Set();
  for (const [i, profile] of profiles.entries()) {
    const at = `${label}[${i}]`;
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) throw new Error(`${at} must be an object`);
    for (const field of Object.keys(profile)) {
      if (!FIELDS.includes(field)) throw new Error(`${at} has unknown field ${field}`);
    }
    const { id, description, runtime, model, effort, instructions, instructionsFile, skills = [] } = profile;
    if (typeof id !== 'string' || !NAME.test(id) || ids.has(id)) throw new Error(`${at}.id is invalid or repeated`);
    ids.add(id);
    if (!singleLine(description, 240)) throw new Error(`${at}.description must be one line of up to 240 characters`);
    if (profile.enabled !== undefined && typeof profile.enabled !== 'boolean') throw new Error(at + '.enabled must be boolean');
    const inherited = runtime === 'inherit';
    const def = typeof runtime === 'string' && getRuntimeDefinition(runtime);
    if (!inherited && (!def?.capabilities?.worker || def.id !== runtime)) throw new Error(`${at}.runtime must name a worker runtime`);
    const candidates = inherited ? workerDefinitions : [def];
    if (model !== undefined && (typeof model !== 'string' || candidates.every((item) => workerModelProblem(model, item.id)))) {
      throw new Error(`${at}.model is invalid for ${runtime}`);
    }
    if (effort !== undefined && !candidates.some((item) => item.efforts.includes(effort))) throw new Error(`${at}.effort is invalid for ${runtime}`);
    if (instructions !== undefined && (typeof instructions !== 'string' || !instructions.trim() || instructions.includes('\0') || instructions.length > 4096)) {
      throw new Error(`${at}.instructions must be nonempty text up to 4096 characters`);
    }
    if (instructionsFile !== undefined && (!localPath(instructionsFile) || instructions !== undefined)) {
      throw new Error(`${at}.instructionsFile needs an absolute path or ~/ path and cannot be combined with instructions`);
    }
    if (!Array.isArray(skills) || skills.length > 12 || new Set(skills).size !== skills.length
      || skills.some((s) => typeof s !== 'string' || !(NAME.test(s) || (localPath(s) && path.basename(s) === 'SKILL.md')))) {
      throw new Error(`${at}.skills must list up to 12 distinct skill names or SKILL.md paths`);
    }
  }
  // Passed to the instance as one environment variable.
  if (Buffer.byteLength(JSON.stringify(profiles)) > 32768) throw new Error(`${label} exceeds 32 KiB`);
  return profiles;
}

function expand(file) {
  return file.startsWith('~/') ? path.join(os.homedir(), file.slice(2)) : file;
}

// The list OV_SUPERAGENT_WORKER_PROFILES_JSON holds, in the shape
// validateWorkerProfiles checks.
function parseWorkerProfiles(raw) {
  if (!raw) return [];
  let profiles;
  try { profiles = JSON.parse(raw); } catch { throw new Error('OV_SUPERAGENT_WORKER_PROFILES_JSON must be a JSON array'); }
  return validateWorkerProfiles(profiles);
}

// A profile with its files read on this host: the text of its instructions
// file, and each skill as the SKILL.md the worker reads (a name is looked up
// under ~/.agents/skills, then ~/.codex/skills). Throws, saying which file,
// when one cannot be read.
function readProfileFiles(profile) {
  let { instructions = '', instructionsFile } = profile;
  if (instructionsFile) {
    const file = expand(instructionsFile);
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) throw new Error(`missing instructions file ${instructionsFile}`);
    if (!stat.isFile() || stat.size > 16384) throw new Error(`instructions file ${instructionsFile} must be a file up to 16 KiB`);
    instructions = fs.readFileSync(file, 'utf8').trim();
    if (!instructions || instructions.includes('\0') || instructions.length > 4096) {
      throw new Error(`instructions file ${instructionsFile} needs 1–4096 text characters`);
    }
  }
  const skills = (profile.skills ?? []).map((s) => {
    const files = NAME.test(s) ? ['.agents', '.codex'].map((root) => path.join(os.homedir(), root, 'skills', s, 'SKILL.md')) : [expand(s)];
    const file = files.find((candidate) => fs.statSync(candidate, { throwIfNoEntry: false })?.isFile());
    if (!file) throw new Error(`missing skill ${s}`);
    return file;
  });
  return { ...profile, instructions, skills };
}

// Load role text at startup. Give the selected CLI only its own skill paths
// so it can read the instructions and resolve sibling resources on demand.
// A file that cannot be read refuses the whole list: the console checks a
// list so before it saves it.
export function loadWorkerProfiles(raw) {
  return parseWorkerProfiles(raw).map((profile) => {
    try {
      return readProfileFiles(profile);
    } catch (error) {
      throw new Error(`${profile.id}: ${error.message}`);
    }
  });
}

// The daemon's load at startup: a profile whose file cannot be read here (a
// skill or instructions file removed after the profile was saved) is left
// out, with why, rather than keeping the instance from starting; the others
// load as loadWorkerProfiles loads them. A malformed list still fails.
export function loadUsableWorkerProfiles(raw) {
  const profiles = [];
  const unavailable = [];
  for (const profile of parseWorkerProfiles(raw)) {
    try {
      profiles.push(readProfileFiles(profile));
    } catch (error) {
      const entry = { id: profile.id, reason: error.message };
      if (profile.enabled === false) entry.enabled = false;
      unavailable.push(entry);
    }
  }
  return { profiles, unavailable };
}

// Match readProfileFiles' search order. Return only front matter summaries,
// never the body or an arbitrary path supplied by a browser.
export function installedWorkerSkills(home = os.homedir()) {
  const entries = new Map();
  for (const source of ['.agents', '.codex']) {
    const root = path.join(home, source, 'skills');
    let names;
    try { names = fs.readdirSync(root); } catch { continue; }
    for (const name of names) {
      if (!NAME.test(name) || entries.has(name)) continue;
      const file = path.join(root, name, 'SKILL.md');
      let fd;
      try {
        if (!fs.statSync(file).isFile()) continue;
        fd = fs.openSync(file, 'r');
        const buffer = Buffer.alloc(8192);
        const text = buffer.toString('utf8', 0, fs.readSync(fd, buffer));
        const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1] ?? '';
        const match = /^description:[ \t]*(.*)((?:\r?\n[ \t]+[^\r\n]*)*)/m.exec(header);
        const first = match?.[1].trim() ?? '';
        const description = /^[|>][-+]?$/.test(first)
          ? match[2].trim().replace(/\s+/g, ' ') : first.replace(/^['"]|['"]$/g, '');
        entries.set(name, { name, source, description: description.slice(0, 320) });
      } catch { /* Missing or unreadable. */ } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}
