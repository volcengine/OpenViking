// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// An instance's isolated DSH home starts empty, and an empty one can only fall
// back on a built-in route that has no key. The first time DSH runs there, take
// the model setup the owner already has in `~/.dsh`: routes, default model and
// the keys those routes name. It is a one-time copy; the two homes stay
// independent afterwards, and an instance with any setup of its own is left
// alone.

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isMap, isSeq, parseDocument, stringify, visit } from 'yaml';
import { DSH_HOME_SHARED, dshHomePath, dshHostHome } from './dsh-config.mjs';
import { dshProfilePatchPath, prepareDshEnvironment } from './dsh-runtime.mjs';

const ROUTES = 'llm-pi-ai';
const DEFAULT_MODEL = 'agent-default-model';
const OFFICIAL_PROVIDER = 'deepseek-official';
const OFFICIAL_KEY = 'DEEPSEEK_API_KEY';
// DSH applies the home patch over the profile's, so it is read first.
const HOST_DOCUMENTS = Object.freeze([
  ['cordis.patch.yml'],
  ...['default', 'web', 'desktop', 'sdk'].map(profile => ['profiles', profile, 'cordis.patch.yml']),
]);

const text = value => (typeof value === 'string' ? value.trim() : '');
const record = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

// Null when the file is absent. A file that exists but cannot be read or parsed
// throws: "cannot tell" must never be taken for "empty".
function readYaml(file) {
  let contents;
  try { contents = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const document = parseDocument(contents, { logLevel: 'silent' });
  // The parser quotes the offending line, which may hold a key.
  if (document.errors.length) throw new Error(`invalid YAML in ${file}`);
  return document;
}

// `!!js` rows are DSH expressions; copied as data they would mean something else.
function hasExpression(node) {
  let found = false;
  visit(node, { Scalar(_, scalar) { if (/js/.test(scalar.tag ?? '')) { found = true; return visit.BREAK; } } });
  return found;
}

function hostRow(home, id) {
  for (const segments of HOST_DOCUMENTS) {
    const document = readYaml(path.join(home, ...segments));
    if (!isSeq(document?.contents)) continue;
    const node = document.contents.items.find(item => isMap(item) && item.get('id') === id);
    if (!node || hasExpression(node)) continue;
    const row = node.toJS(document);
    if (row.disabled !== true && row.config) return { id, name: row.name, config: row.config };
  }
  return null;
}

const refsOf = document => record(record(document?.toJS()).refs);

function writePrivate(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, stringify(value), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

/**
 * Copy the host's DSH model setup into an instance home that has none.
 * @param {object} options
 * @param {string} options.dataDir - the instance data directory.
 * @returns {{model: string, effort: string, providers: string[]}|null} what was
 *   copied (`model` is '' when the host names no usable default), or null when
 *   nothing was.
 */
export function adoptHostDshConfig({ dataDir, dshHomeMode = 'isolated', env = process.env, homeDir = dshHostHome(env) }) {
  if (!dataDir || dshHomeMode === DSH_HOME_SHARED) return null;
  // A key in the environment already serves the built-in route.
  if (text(env[OFFICIAL_KEY])) return null;
  const host = path.join(homeDir, '.dsh');
  if (!fs.existsSync(host)) return null;

  const home = dshHomePath({ dataDir });
  const settingsFile = dshProfilePatchPath({ dataDir });
  const credentialsFile = path.join(home, '.credentials.yaml');
  // DSH itself writes `[]` here on its first start, so that counts as empty.
  for (const file of [settingsFile, path.join(home, 'cordis.patch.yml')]) {
    const contents = readYaml(file)?.contents;
    if (contents && !(isSeq(contents) && contents.items.length === 0)) return null;
  }
  const credentials = readYaml(credentialsFile);
  if (Object.keys(refsOf(credentials)).length) return null;

  const routes = hostRow(host, ROUTES);
  const providers = record(routes?.config.providers);
  const hostRefs = refsOf(readYaml(path.join(host, '.credentials.yaml')));
  // Only the keys these routes name. The host file also holds login grants and
  // keys for other tools, which this instance has no use for.
  const names = new Set([OFFICIAL_KEY, ...Object.values(providers).map(profile => text(profile?.apiKeyEnv))]);
  const refs = Object.fromEntries(Object.entries(hostRefs).filter(([name]) => names.has(name)));
  if (!Object.keys(providers).length && !Object.keys(refs).length) return null;

  const selected = hostRow(host, DEFAULT_MODEL);
  const { provider, model, reasoningEffort } = record(selected?.config);
  const usable = Boolean(text(provider) && text(model))
    && (Object.hasOwn(providers, provider) || (provider === OFFICIAL_PROVIDER && Object.hasOwn(refs, OFFICIAL_KEY)));

  prepareDshEnvironment(dataDir);
  // Keys first: a route must never land before the key it names.
  if (Object.keys(refs).length) writePrivate(credentialsFile, { version: 1, ...record(credentials?.toJS()), refs });
  const rows = [usable && selected, Object.keys(providers).length && routes].filter(Boolean);
  if (rows.length) writePrivate(settingsFile, rows);
  return {
    model: usable ? `${provider}/${model}` : '',
    effort: usable ? text(reasoningEffort) : '',
    providers: Object.keys(providers),
  };
}
