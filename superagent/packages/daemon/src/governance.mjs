// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runtimeCatalog } from './judge-runtimes.mjs';
import { readReplySoul, syncReplySoul, withoutReplySection, replyLanguage } from './soul-replies.mjs';
import { replaceFile, serializeFileEdit } from './file-replace.mjs';
import { JudgeSettings } from './judge-settings.mjs';
import { InstanceLock } from './lock.mjs';
import { parseUniqueJson } from './unique-json.mjs';
import { updateListenFileAsync } from './listen-config.mjs';
import { updateManifest, validateManifest } from './deployment-manifest.mjs';
import { DEFAULT_PROMPT_DIR, LEGACY_OV_SOUL_URI, OV_SOUL_URI, isLocalSoul, loadSoul, readOpenVikingSoul } from './conversation-policy.mjs';

const levels = { mention_only: 'mention', silent_observer: 'smart', proactive: 'all' };
const json = value => JSON.stringify(value, null, 2) + '\n';
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (code = 'invalid_governance') => { throw new Error(code); };
const valid = test => { if (!test) fail(); };
const inRange = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const line = (value, length) => typeof value === 'string' && value.trim() && value.length <= length && !/[\0\r\n]/.test(value);
const list = (value, length) => Array.isArray(value) && value.every(item => line(item, length));
const bytes = text => Buffer.byteLength(text, 'utf8');
const textLimit = 48 * 1024;
const stat = file => {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return '';
  valid(st.isFile() && st.size <= 256 * 1024);
  return [st.ino, st.size, st.mtimeMs, st.ctimeMs].join('/');
};
function read(file, fallback) {
  if (!stat(file)) {
    if (fallback === undefined) fail();
    return fallback;
  }
  return fs.readFileSync(file, 'utf8');
}
// Form documents contain persona text only. Reopen arbitrary Markdown in
// source mode unless the form can reproduce it without losing any bytes.
export function formSoul(v) {
  return ['# ' + v.displayName, '', '## 角色定位', v.role.trim(), '', '## 表达风格', v.styleTags.join(' / '),
    '', '## 常驻行为约束 (Standing Rules)', ...v.standingRules.map(rule => '- ' + rule), '',
  ].join('\n');
}

function personaFields(displayName, soulMarkdown) {
  const raw = { displayName, soulMarkdown, role: '', standingRules: [], styleTags: [], mode: 'markdown' };
  const { replyPolicy, replyPreferences } = readReplySoul(soulMarkdown);
  if (replyPolicy.mode === 'custom') return raw;
  if (replyPolicy.mode === 'managed') {
    const plain = withoutReplySection(soulMarkdown);
    if (syncReplySoul(plain, replyPreferences, undefined, replyLanguage(soulMarkdown)) !== soulMarkdown) return raw;
    return { ...personaFields(displayName, plain), soulMarkdown };
  }
  const parts = soulMarkdown.split('\n\n## 表达风格\n');
  const prefix = '# ' + displayName + '\n\n## 角色定位\n';
  if (parts.length !== 2 || !parts[0].startsWith(prefix)) return raw;
  const [style, rules] = parts[1].split('\n\n## 常驻行为约束 (Standing Rules)\n');
  if (rules === undefined) return raw;
  const form = { ...raw, mode: 'form', role: parts[0].slice(prefix.length),
    styleTags: style ? style.split(' / ') : [],
    standingRules: rules.trimEnd() ? rules.trimEnd().split('\n').map(line => line.slice(2)) : [] };
  return formSoul(form) === soulMarkdown ? form : raw;
}

function checkPersona(v) {
  valid(line(v.displayName, 40) && v.displayName === v.displayName.trim() && ['form', 'markdown'].includes(v.mode));
  if (v.mode === 'form') valid(typeof v.role === 'string' && v.role.trim() && v.role.length <= 8192
    && list(v.styleTags, 128) && list(v.standingRules, 4096));
  const text = v.mode === 'form' ? formSoul(v) : v.soulMarkdown;
  valid(typeof text === 'string' && text.trim() && !text.includes('\0') && bytes(text) <= textLimit);
  return text;
}

function checkBehavior(v) {
  valid(typeof v?.hideIntermediateToolNoise === 'boolean');
}

// The daemon owns one active router settings snapshot. ListenFile independently
// retains the last valid listening policy, including per-chat overrides.
function settings(raw) {
  const value = parseUniqueJson(raw ?? '{}');
  valid(value && typeof value === 'object' && !Array.isArray(value));
  if (value.behavior !== undefined) checkBehavior(value.behavior);
  if (value.routerToolLimit !== undefined) valid(inRange(value.routerToolLimit, 1, 20));
  return value;
}

async function writeLocal(file, before, text, verify, finish) {
  const lock = new InstanceLock(file + '.lock', { retryMs: 0 });
  lock.acquire();
  const temp = file + '.' + randomUUID() + '.tmp';
  const options = { codes: ['EPERM', 'EACCES', 'EBUSY'], delays: [5, 10, 20, 40] };
  try {
    const replace = async (from, to, check) => {
      fs.writeFileSync(temp, to, { flag: 'wx', mode: 0o600 });
      check?.();
      if (read(file, null) !== from || read(temp, null) !== to) fail('router_settings_changed');
      await replaceFile(temp, file, { ...options, verify: check });
    };
    verify();
    if (read(file, null) !== before) fail('router_settings_changed');
    if (text !== before) await replace(before, text, verify);
    try {
      await finish?.();
    } catch (error) {
      if (text !== before && read(file, null) === text) {
        if (before === null) fs.unlinkSync(file);
        else await replace(text, before);
      }
      throw error;
    }
  } finally {
    try { fs.rmSync(temp, { force: true }); } finally { lock.release(); }
  }
}

export class Governance {
  constructor(daemon) {
    this.host = daemon;
    this.config = daemon.config;
    this.file = path.join(this.config.dataDir, 'router-settings.json');
    this.configuredUri = this.config.soulUri;
    this.judge = Boolean(this.config.listenJudge);
    if (this.config.manifestPath) {
      try { this.judgeSettings = new JudgeSettings(daemon); }
      catch { daemon.logger.warn('judge_settings_unavailable', {}); }
    }
    this.sourceGeneration = 0;
    this.previewGeneration = 0;
    this.raw = read(this.file, null);
    this.settings = settings(this.raw);
  }

  get uri() { return this.config.soulUri || OV_SOUL_URI; }

  // loadSoul records the resolved address in the runtime. Only an implicit
  // fallback should keep checking the default before the historical address.
  lookupUri(config) {
    const uri = config.soulUri || OV_SOUL_URI;
    return uri === LEGACY_OV_SOUL_URI && (this.configuredUri || OV_SOUL_URI) === OV_SOUL_URI ? OV_SOUL_URI : uri;
  }

  start() {
    const { behavior, routerToolLimit } = this.settings;
    this.config.groupPreferences = behavior && { hideIntermediateToolNoise: behavior.hideIntermediateToolNoise };
    const budget = this.host.actions?.routerToolBudget;
    if (budget && routerToolLimit !== undefined) budget.limit = routerToolLimit;
  }

  live(persona) {
    return (!this.preview || this.preview.uri === this.uri) && this.config.agentName === persona.displayName
      && (this.config.soulText ?? '') === persona.soulMarkdown;
  }

  // Both explicit transitions and idle reloads read the configured source.
  // A preview can be used for display, never to populate the runtime.
  async load(config, client = this.host.actions?.ovClient, options = {}) {
    const generation = this.sourceGeneration;
    const loaded = await loadSoul(config, client, { ...options, uri: this.lookupUri(config) });
    if (generation === this.sourceGeneration) {
      if (this.savedName) config.agentName = this.savedName;
      if (loaded && !this.pending) this.preview = null;
    }
    return loaded;
  }

  requestReload(persona, uri) {
    this.preview = { uri, text: persona.soulMarkdown };
    this.savedName = persona.displayName;
    this.reloadError = null;
    const pending = Promise.resolve().then(() => this.host.reloadSoulWhenIdle()).catch(() => {}).finally(() => {
      if (this.pending !== pending) return;
      this.pending = null;
      if (this.live(persona)) {
        this.preview = null;
        if (this.host.harness?.listen) this.host.harness.listen.agentName = this.config.agentName;
      } else {
        this.reloadError = digest([persona.displayName, persona.soulMarkdown]);
        this.host.logger.warn('governance_reload_failed', {});
      }
    });
    this.pending = pending;
  }

  view() {
    const { behavior, routerToolLimit } = this.settings;
    const listen = this.host.listenFile;
    const level = listen?.defaultLevel() ?? 'all';
    const limit = this.host.actions?.routerToolBudget?.limit ?? 6;
    const text = this.preview?.text ?? this.config.soulText ?? '';
    const name = this.savedName ?? this.config.agentName;
    const persona = personaFields(name, text);
    const { replyPreferences, replyPolicy } = readReplySoul(text);
    if (this.sourceError) {
      replyPolicy.mode = 'conflict';
      replyPolicy.writable = false;
    }
    const judgeSettings = this.judgeSettings?.view();
    const sections = {
      persona: this.sourceError ? 'unavailable' : this.live(persona) ? 'applied'
        : this.pending ? 'pending' : this.reloadError === digest([name, text]) ? 'error' : 'external',
      behavior: listen?.current().error ? 'error' : behavior ? 'applied' : 'unchanged',
      limits: routerToolLimit === undefined || limit === routerToolLimit ? 'applied' : 'error',
      judge: !this.judge ? 'unconfigured' : this.host.harness?.listen?.judge ? 'applied' : 'error',
    };
    sections.replyPreferences = this.sourceError || sections.persona === 'error' ? 'error'
      : sections.persona === 'external' ? 'external'
      : replyPolicy.mode === 'custom' ? 'custom' : sections.persona;
    const status = Object.values(sections).some(s => ['error', 'external', 'unavailable'].includes(s)) ? 'error'
      : sections.persona === 'pending' ? 'pending' : 'applied';
    // A revision identifies the document being edited. The running Router
    // catching up to that document is not a second edit.
    const revision = digest([this.raw, listen?.stamp, name, this.preview?.uri ?? this.uri, text, limit]);
    return { ...persona, revision, sections, status, applied: status === 'applied',
      source: isLocalSoul(this.uri) ? 'file' : 'openviking',
      proactivity: Object.keys(levels).find(k => levels[k] === level),
      replyPolicy, replyPreferences,
      hideIntermediateToolNoise: behavior?.hideIntermediateToolNoise ?? false,
      routerToolLimit: limit, judgeConfigured: this.judge, judgeSettings,
      effective: { soulMatches: this.live(persona), routerToolLimit: limit, listen: level } };
  }

  assertFresh(expected) {
    if (read(this.file, null) !== this.raw || this.view().revision !== expected) fail('router_settings_changed');
  }

  async save(body) {
    this.assertFresh(body.expected);
    const saved = { ...this.settings };
    let finish;
    if (body.action === 'behavior') {
      checkBehavior(body);
      valid(Object.hasOwn(levels, body.proactivity));
      if (body.proactivity === 'silent_observer' && !this.judge) fail('listen_judge_required');
      const listen = this.host.listenFile;
      valid(listen && !listen.current().error);
      const stamp = listen.stamp;
      saved.behavior = { hideIntermediateToolNoise: body.hideIntermediateToolNoise };
      finish = () => updateListenFileAsync(listen.path, value => {
        if (listen.current().error || stamp !== listen.stamp) fail('router_settings_changed');
        value['*'] = levels[body.proactivity];
      }, { judge: this.judge });
    } else if (body.action === 'limits') {
      valid(inRange(body.routerToolLimit, 1, 20));
      saved.routerToolLimit = body.routerToolLimit;
    } else fail();
    const next = json(saved);
    await writeLocal(this.file, this.raw, next, () => this.assertFresh(body.expected), finish);
    this.raw = next;
    this.settings = saved;
    this.start();
    return this.view();
  }

  async readSource({ verifyFallback = false } = {}) {
    const uri = this.lookupUri(this.config);
    if (isLocalSoul(uri)) return { uri, text: read(uri, '') };
    const client = this.host.actions?.ovClient;
    if (!client?.read) fail('soul_unavailable');
    const fetch = candidate => client.read(candidate, 0, -1);
    const result = await readOpenVikingSoul(uri, fetch);
    if (result.unavailable) fail('soul_unavailable');
    if (verifyFallback && uri === OV_SOUL_URI && (result.missing || result.uri === LEGACY_OV_SOUL_URI)) {
      // The default may have appeared while reading even an empty fallback.
      let primary;
      try { primary = await fetch(uri); }
      catch (error) { if (error?.httpStatus !== 404) fail('soul_unavailable'); }
      if (String(primary ?? '').trim()) fail('router_settings_changed');
    }
    // An empty historical file never becomes the destination for a new Soul.
    return { uri: result.missing ? uri : result.uri, text: result.text };
  }

  async readView() {
    if (!this.writing) {
      const version = ++this.previewGeneration;
      const active = this.uri;
      try {
        const source = await this.readSource();
        if (version === this.previewGeneration && !this.writing && active === this.uri) {
          this.preview = source.uri === active && source.text === this.config.soulText ? null : source;
          this.sourceError = false;
        }
      } catch {
        if (version === this.previewGeneration) this.sourceError = true;
      }
    }
    return { status: 200, body: this.view() };
  }

  async savePersona(body) {
    let text = checkPersona(body);
    this.sourceGeneration++;
    this.previewGeneration++;
    const { displayName, expected } = body;
    this.assertFresh(expected);
    const current = this.view();
    if (this.sourceError) fail('soul_unavailable');
    if (body.mode === 'form' && current.replyPolicy.mode !== 'missing') {
      if (current.mode !== 'form' || current.replyPolicy.mode !== 'managed') fail('reply_policy_custom');
      text = syncReplySoul(text, current.replyPreferences, undefined, replyLanguage(current.soulMarkdown));
      valid(bytes(text) <= textLimit);
    }
    const active = this.uri;
    const source = this.preview?.uri ?? active;
    const { uri, text: prior } = await this.readSource({ verifyFallback: true });
    if (prior !== current.soulMarkdown || source !== uri) fail('router_settings_changed');
    this.assertFresh(expected);
    const manifest = this.config.manifestPath;
    const verify = value => {
      const agent = value.agents.find(item => item.id === this.config.instanceId);
      if (!agent || (agent.displayName && agent.displayName !== current.displayName)
          || (agent.soulUri || OV_SOUL_URI) !== (this.configuredUri || OV_SOUL_URI)) fail('router_settings_changed');
      return agent;
    };
    if (manifest) {
      const value = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      const agent = verify(value);
      if (displayName !== current.displayName) {
        agent.displayName = displayName;
        validateManifest(manifest, value);
      }
    }
    const finish = async () => {
      const stored = await this.readSource({ verifyFallback: true });
      if (stored.uri !== source || this.uri !== active) fail('router_settings_changed');
      if (stored.text !== text) fail('soul_unavailable');
      if (manifest && displayName !== current.displayName) {
        await serializeFileEdit(manifest, () => updateManifest(manifest, value => {
          verify(value).displayName = displayName;
        }));
      }
    };
    if (isLocalSoul(source)) {
      const relative = path.relative(DEFAULT_PROMPT_DIR, source);
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) fail('soul_unavailable');
      const before = read(source, null);
      if ((before ?? '') !== prior) fail('router_settings_changed');
      await writeLocal(source, before, text, () => {
        this.assertFresh(expected);
        if (manifest) verify(JSON.parse(fs.readFileSync(manifest, 'utf8')));
      }, finish);
    } else {
      if (text !== prior) await this.host.actions.ovToolClient().write({ uri: source, content: text, mode: 'replace' });
      await finish();
    }
    this.sourceError = false;
    this.requestReload({ displayName, soulMarkdown: text }, source);
    return this.view();
  }

  async handle(body) {
    if (body?.action === 'judge_catalog') return runtimeCatalog(this.host, body.runtime);
    if (body === undefined) return this.readView();
    if (this.writing) return { status: 409, body: { error: 'busy' } };
    this.writing = true;
    try {
      if (body?.action === 'listen_judge') {
        if (!this.judgeSettings) return { status: 400, body: { error: 'judge_unavailable' } };
        await this.judgeSettings.save(body, this);
        return { status: 200, body: this.view() };
      }
      if (body?.action === 'replyPreferences') {
        this.assertFresh(body.expected);
        const current = this.view();
        if (this.sourceError) fail('router_settings_changed');
        const soulMarkdown = syncReplySoul(current.soulMarkdown, body.replyPreferences, current.replyPreferences, body.language);
        const persona = { mode: 'markdown', displayName: current.displayName, expected: body.expected, soulMarkdown };
        return { status: 200, body: await this.savePersona(persona) };
      }
      if (body?.action === 'persona') return { status: 200, body: await this.savePersona(body) };
      return { status: 200, body: await this.save(body) };
    } catch (error) {
      const code = error.message;
      if (body?.action === 'listen_judge') {
        const conflict = ['judge_changed', 'judge_in_use', 'judge_busy', 'judge_shared_key'].includes(code);
        const known = ['judge_unavailable', 'judge_key', 'judge_url', 'judge_secret', 'invalid_judge', 'judge_router_unavailable', 'judge_model_unavailable'].includes(code);
        return { status: conflict ? 409 : 400, body: { error: conflict || known ? code : 'judge_unavailable' } };
      }
      if (code === 'router_settings_changed' || code === 'reply_policy_custom') return { status: 409, body: { error: code } };
      if (['persona', 'replyPreferences'].includes(body?.action) && code !== 'invalid_governance') return { status: 400, body: { error: 'soul_unavailable' } };
      if (error.code) return { status: 503, body: { error: 'governance_unavailable' } };
      return { status: 400, body: { error: code === 'listen_judge_required' ? code : 'invalid_governance' } };
    } finally { this.writing = false; }
  }
}
