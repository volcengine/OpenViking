// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runtimeCatalog } from './judge-runtimes.mjs';
import { sameGroup } from './governance-policy.mjs';
import { knownGroupExternal } from './runtime-input.mjs';
import { JudgeSettings } from './judge-settings.mjs';
import { InstanceLock } from './lock.mjs';
import { parseUniqueJson } from './unique-json.mjs';
import { parseListenConfig } from './listen-config.mjs';
import { updateManifest, validateManifest } from './deployment-manifest.mjs';
import { DEFAULT_PROMPT_DIR, OV_SOUL_URI, isLocalSoul, readOpenVikingSoul } from './conversation-policy.mjs';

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
function paths(config) {
  const dir = config.dataDir;
  const id = config.instanceId;
  valid(typeof dir === 'string' && path.isAbsolute(dir) && /^[a-z][a-z0-9-]{0,31}$/.test(id));
  const home = config.manifestPath ? path.dirname(config.manifestPath) : path.dirname(path.dirname(dir));
  const standard = path.resolve(dir) === path.resolve(home, 'data', id);
  const soul = path.join(dir, 'SOUL.md');
  return {
    soul, mirror: standard ? path.join(home, 'souls', id + '.md') : soul,
    policy: path.join(dir, 'governance.json'), listen: path.join(dir, 'listen.json'),
    // The desktop rewrites only known keys. Membership must survive that rewrite.
    groups: path.join(dir, 'governance-groups.json'),
  };
}

function legacySoul(v) {
  const participation = {
    mention_only: '仅在被明确 @ 或私聊时响应，其余群消息只读归档。',
    silent_observer: '默认静默旁听群聊，只在明确需要协助、被提及或能提供高价值信息时介入。',
    proactive: '在核心议题出现阻塞、遗漏或明确待办时主动提供简洁建议。',
  };
  return [
    '# ' + v.displayName, '', '## 角色定位', v.role.trim(), '', '## 表达风格', v.styleTags.join(' / '),
    '', '## 群聊与降噪策略', '- 群聊介入策略：' + participation[v.proactivity],
    '- 轻量确认方式：' + (v.preferReactionAck ? '优先使用表情 Reaction 确认，减少刷屏回复。' : '使用简短文本确认。'),
    '- 中间过程展示：' + (v.hideIntermediateToolNoise ? '在飞书/IM 群中隐藏中间 Thinking 与工具调用噪音，仅输出最终结果。' : '保留关键执行过程摘要。'),
    '', '## 常驻行为约束 (Standing Rules)', ...v.standingRules.map(rule => '- ' + rule), '',
  ].join('\n');
}

// Form documents contain persona text only. Reopen arbitrary Markdown in
// source mode unless the form can reproduce it without losing any bytes.
export function formSoul(v) {
  return ['# ' + v.displayName, '', '## 角色定位', v.role.trim(), '', '## 表达风格', v.styleTags.join(' / '),
    '', '## 常驻行为约束 (Standing Rules)', ...v.standingRules.map(rule => '- ' + rule), '',
  ].join('\n');
}

function personaFields(displayName, soulMarkdown, legacy) {
  const raw = { displayName, soulMarkdown, role: '', standingRules: [], styleTags: [], mode: 'markdown' };
  if (legacy && legacySoul(legacy).trimEnd() === soulMarkdown.trimEnd()) {
    return { ...raw, role: legacy.role, styleTags: legacy.styleTags, standingRules: legacy.standingRules, mode: 'form' };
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

const groupId = id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]{3,125}$/.test(id);
const validScope = g => typeof g?.connectorInstance === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(g.connectorInstance)
  && line(g.tenantKey, 1024) && g.tenantKey === g.tenantKey.trim() && g.tenantKey !== '-'
  && !/[\x00-\x1f\x7f]/.test(g.tenantKey) && groupId(g.chatId);

function checkAccess(access, whitelist) {
  valid(['delegate', 'observe_only'].includes(access) && Array.isArray(whitelist));
  const seen = new Set();
  for (const g of whitelist) {
    valid(groupId(g) || (validScope(g) && Object.keys(g).length === 3));
    const key = typeof g === 'string' ? g : JSON.stringify([g.connectorInstance, g.tenantKey, g.chatId]);
    valid(!seen.has(key));
    seen.add(key);
  }
}

// The directory supplies names and IDs, never the authority for a tenant.
// Only connector events provide the instance and tenant of each joined group.
function groupScopes(db, chatId) {
  if (!db) return [];
  return db.prepare(`SELECT DISTINCT connector_instance, tenant_key FROM connector_events
    WHERE chat_id = ? AND source = 'lark' AND chat_type = 'group' AND kind = 'message.created'`)
    .all(chatId).map(row => ({ connectorInstance: row.connector_instance, tenantKey: row.tenant_key, chatId }));
}

// Resolve old IDs once per instance, before taking traffic. Remember unresolved
// IDs too, so neither a later event nor pruning can silently change the grant.
// The next explicit permissions save writes the resolved triples to the file.
function bindLegacy(store, state) {
  const ids = state.whitelist.filter(groupId);
  if (!store?.db) return;
  const key = 'governance_legacy_groups';
  const prior = store.getSetting(key);
  if (!ids.length) {
    if (prior && prior !== '[]') store.setSetting(key, '[]');
    return;
  }
  const saved = parseUniqueJson(prior ?? '[]');
  checkAccess(state.internalAccess, saved);
  const byId = new Map(saved.map(g => [g.chatId ?? g, g]));
  valid(byId.size === saved.length);
  const bindings = ids.map(id => {
    if (byId.has(id)) return byId.get(id);
    const scopes = groupScopes(store.db, id);
    const [group] = scopes;
    return scopes.length === 1 && validScope(group)
      && knownGroupExternal(store.db, group.connectorInstance, group.tenantKey, id) === false ? group : id;
  });
  let i = 0;
  state.whitelist = state.whitelist.map(g => groupId(g) ? bindings[i++] : g);
  checkAccess(state.internalAccess, state.whitelist);
  const value = JSON.stringify(bindings);
  if (value !== prior) store.setSetting(key, value);
}

function checkLimits(v) {
  valid(inRange(v.workerSlots, 1, 12) && inRange(v.reservedSlots, 0, 4) && inRange(v.routerToolLimit, 1, 20));
}

function checkBehavior(v) {
  valid(typeof v.hideIntermediateToolNoise === 'boolean' && typeof v.preferReactionAck === 'boolean');
}

// A missing file is an unconfigured instance. Corrupt files, missing
// companions and unrecognized formats must never mean "permissions off".
function capture(files, judge) {
  const raw = read(files.policy, null);
  const groups = read(files.groups, null);
  const listen = read(files.listen, '{}');
  const parsed = parseListenConfig(listen, { judge });
  const state = { raw, listen, level: parsed.default ?? 'all', permissionsEnabled: false,
    whitelist: [], internalAccess: 'observe_only', settings: {} };
  if (raw === null) {
    valid(groups === null);
    return state;
  }
  const saved = parseUniqueJson(raw);
  valid(saved && typeof saved === 'object' && !Array.isArray(saved));
  state.settings = saved;
  if (saved.version === 2) {
    valid(typeof saved.permissionsEnabled === 'boolean' && ['delegate', 'observe_only'].includes(saved.internalAccess));
    if (Object.hasOwn(saved, 'behavior')) checkBehavior(saved.behavior);
    if (Object.hasOwn(saved, 'limits')) checkLimits(saved.limits);
    valid(!saved.permissionsEnabled || groups !== null);
    state.internalAccess = saved.internalAccess;
    state.permissionsEnabled = saved.permissionsEnabled;
  } else {
    // Existing desktop policies are explicit. Keep their original file layout.
    valid(saved.version === undefined && Array.isArray(saved.chatPolicies) && saved.chatPolicies.length === 3);
    const access = saved.chatPolicies.find(p => p.id === 'internal-whitelist')?.access;
    for (const rule of chatPolicies(access)) {
      const p = saved.chatPolicies.find(p => p.id === rule.id);
      valid(p && p.access === rule.access && p.source === rule.source && p.chatType === rule.chatType
        && (p.external ?? false) === (rule.external ?? false));
    }
    checkBehavior(saved);
    checkLimits(saved);
    valid(Object.hasOwn(levels, saved.proactivity) && typeof saved.role === 'string' && list(saved.styleTags, 128)
      && list(saved.standingRules, 4096) && line(saved.displayName, 128));
    const text = read(files.soul);
    valid(text.trim() && text === read(files.mirror, text) && bytes(text) <= textLimit);
    valid(!Object.hasOwn(saved, 'permissionsEnabled') || typeof saved.permissionsEnabled === 'boolean');
    state.legacyText = text;
    state.internalAccess = access;
    state.permissionsEnabled = saved.permissionsEnabled ?? true;
    if (!parsed.default) state.level = levels[saved.proactivity];
  }
  state.whitelist = parseUniqueJson(groups ?? '[]');
  checkAccess(state.internalAccess, state.whitelist);
  return state;
}

function chatPolicies(access) {
  return [
    { id: 'owner-dm', name: 'Owner 私聊', source: 'lark', chatType: 'p2p', access: 'owner_full' },
    { id: 'internal-whitelist', name: '内部白名单群', source: 'lark', chatType: 'group', access },
    { id: 'external-groups', name: '含外部成员群 (external=true)', source: 'lark', chatType: 'external_group',
      external: true, access: 'external_redacted' },
  ];
}

// Stage all files before replacing any. The desktop writes governance.json last.
// Hold the native listen lock, compare revisions again, and restore prior files
// on errors without replacing a competing desktop save.
function commit(entries, assertFresh) {
  const staged = [];
  const changed = [];
  try {
    for (const [file, content] of new Map(entries)) {
      const old = read(file, null);
      if (old === content) continue;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temp = file + '.' + randomUUID() + '.tmp';
      const item = { file, temp, old, content };
      staged.push(item);
      fs.writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
    }
    assertFresh();
    for (const item of staged) {
      if (read(item.file, null) !== item.old) fail('router_settings_changed');
      fs.renameSync(item.temp, item.file);
      changed.push(item);
    }
  } catch (error) {
    for (const item of changed.reverse()) {
      if (read(item.file, null) !== item.content) continue;
      if (item.old === null) fs.unlinkSync(item.file);
      else {
        fs.writeFileSync(item.temp, item.old, { flag: 'wx', mode: 0o600 });
        fs.renameSync(item.temp, item.file);
      }
    }
    throw error;
  } finally {
    for (const item of staged) fs.rmSync(item.temp, { force: true });
  }
}

// The selected SOUL remains authoritative. Configuration requests never
// supply a path, a tenant or a replacement URI.
export class Governance {
  constructor(daemon) {
    this.host = daemon;
    this.config = daemon.config;
    this.files = paths(this.config);
    this.configuredUri = this.config.soulUri;
    this.judge = Boolean(this.config.listenJudge);
    if (this.config.manifestPath) {
      try { this.judgeSettings = new JudgeSettings(daemon); }
      catch { daemon.logger.warn('judge_settings_unavailable', {}); }
    }
    this.problem = null;
    this.state = null;
    this.target = null;
    this.sourceGeneration = 0;
    this.stopped = false;
  }

  snapshot() {
    return capture(this.files, this.judge);
  }

  stampNow() {
    const { policy, groups, listen, soul, mirror } = this.files;
    const files = [policy, groups, listen];
    if (this.state?.legacyText) files.push(soul, mirror);
    return files.map(stat).join('|');
  }

  limits() {
    const base = { slots: this.config.workerSlots ?? 3, reservedSlots: this.config.workerReservedSlots ?? 1 };
    return this.host.workerSettings?.limits(base) ?? base;
  }

  get uri() { return this.config.soulUri || OV_SOUL_URI; }

  get localPair() { return [this.files.soul, this.files.mirror].includes(this.uri); }

  // Startup has no previously validated policy to retain. Abort before
  // accepting events if an existing policy cannot be trusted.
  prime() {
    try {
      this.apply(this.snapshot(), true);
    } catch {
      this.invalidate();
      throw new Error('Invalid SuperAgent group configuration. Repair the instance settings before starting.');
    }
  }

  invalidate() {
    if (this.problem !== 'invalid') this.host.logger.warn('governance_snapshot_rejected', {});
    this.problem = 'invalid';
    this.config.governance = { invalid: true, whitelist: [], internalAccess: 'observe_only', hideIntermediateToolNoise: true };
    this.observed = null;
  }

  apply(state, startup = false) {
    const { actions, harness, tasks, workerSettings } = this.host;
    bindLegacy(this.host.store, state);
    const settings = state.settings;
    const legacy = state.legacyText ? settings : null;
    const limits = legacy ? { workerSlots: legacy.workerSlots, reservedSlots: legacy.reservedSlots,
      routerToolLimit: legacy.routerToolLimit } : settings.limits;
    const behavior = legacy ?? settings.behavior;
    if (limits && !startup && (!this.started || JSON.stringify(limits) !== this.appliedLimits)) {
      const actual = this.limits();
      if (workerSettings && (actual.slots !== limits.workerSlots || actual.reservedSlots !== limits.reservedSlots)) {
        valid(workerSettings.setSlots(limits.workerSlots, limits.reservedSlots).ok);
        tasks?.pump();
      }
      if (actions?.routerToolBudget) actions.routerToolBudget.limit = limits.routerToolLimit;
      this.appliedLimits = JSON.stringify(limits);
    }
    this.state = state;
    this.problem = null;
    this.config.groupPreferences = behavior && { preferReactionAck: behavior.preferReactionAck,
      hideIntermediateToolNoise: behavior.hideIntermediateToolNoise };
    this.config.governance = state.permissionsEnabled ? { whitelist: state.whitelist, internalAccess: state.internalAccess,
      hideIntermediateToolNoise: behavior?.hideIntermediateToolNoise ?? false } : null;
    if (legacy && this.localPair) {
      const target = { displayName: legacy.displayName, soulMarkdown: state.legacyText };
      if (startup) {
        this.config.agentName = target.displayName;
        this.config.soulText = target.soulMarkdown;
      } else if (!this.live(target)) this.requestReload(target);
    }
    if (harness?.listen) harness.listen.agentName = this.config.agentName;
    this.acceptedPolicy = stat(this.files.policy);
    this.observed = this.stampNow();
  }

  live(v) {
    return (this.config.soulText ?? '') === v.soulMarkdown && this.config.agentName === v.displayName;
  }

  // Only use the pending value for the idle transition. Normal /new and
  // runtime changes still read the configured source through loadSoul.
  load(config) {
    if (!this.target || this.problem === 'invalid') return false;
    config.soulText = this.target.soulMarkdown;
    config.agentName = this.target.displayName;
    config.soulMissing = false;
    return true;
  }

  requestReload(target) {
    this.target = target;
    this.reloadError = false;
    if (this.pending || this.stopped) return;
    this.pending = Promise.resolve().then(() => this.host.reloadSoulWhenIdle()).catch(() => {}).finally(() => {
      this.pending = null;
      if (this.stopped || !this.target) return;
      if (this.live(this.target)) {
        this.target = null;
        if (this.host.harness?.listen) this.host.harness.listen.agentName = this.config.agentName;
      } else if (target !== this.target) this.requestReload(this.target);
      else {
        this.reloadError = true;
        this.host.logger.warn('governance_reload_failed', {});
      }
    });
  }

  observe(force = false) {
    try {
      const stamp = this.stampNow();
      if (!force && this.observed === stamp && this.problem !== 'invalid') return;
      const state = this.snapshot();
      if (this.stampNow() !== stamp) return;
      if (this.state?.raw && !state.raw) fail();
      // A desktop save writes the source pair before publishing the policy.
      if (this.state?.legacyText && state.legacyText !== this.state.legacyText
          && this.acceptedPolicy === stat(this.files.policy)) fail();
      // Debounce valid desktop writes only. A broken policy must restrict
      // access from the first failed observation, even in a busy instance.
      if (!force && this.unstable !== stamp) { this.unstable = stamp; return; }
      this.apply(state);
      this.unstable = null;
    } catch {
      this.invalidate();
    }
  }

  start() {
    this.observe(true);
    if (this.problem === 'invalid') throw new Error('Invalid SuperAgent group configuration');
    this.started = true;
    this.timer = setInterval(() => this.observe(), 350);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  view() {
    if (!this.state && !this.problem) this.observe(true);
    const state = this.state;
    if (!state) fail();
    const settings = state.settings;
    const legacy = state.legacyText ? settings : null;
    const actual = this.limits();
    const behavior = legacy ?? settings.behavior;
    const limits = legacy ?? settings.limits;
    const active = this.config.governance;
    const listen = this.host.listenFile;
    const level = listen?.defaultLevel() ?? state.level;
    const limit = this.host.actions?.routerToolBudget?.limit ?? 6;
    const text = this.target?.soulMarkdown ?? this.externalText ?? this.config.soulText ?? '';
    const name = this.target?.displayName ?? this.config.agentName;
    const persona = personaFields(name, text, legacy);
    const judgeSettings = this.judgeSettings?.view();
    const sections = {
      persona: this.sourceError ? 'unavailable' : this.live(persona) ? 'applied'
        : this.reloadError ? 'error' : this.target ? 'pending' : 'external',
      behavior: listen?.current().error || state.level !== level ? 'error' : behavior ? 'applied' : 'unchanged',
      permissions: !state.permissionsEnabled ? 'disabled'
        : active?.whitelist === state.whitelist && active?.internalAccess === state.internalAccess ? 'applied' : 'error',
      limits: !limits || (actual.slots === limits.workerSlots && actual.reservedSlots === limits.reservedSlots
        && limit === limits.routerToolLimit) ? 'applied' : 'error',
      judge: !this.judge ? 'unconfigured' : this.host.harness?.listen?.judge ? 'applied' : 'error',
    };
    if (this.problem === 'invalid') sections.permissions = 'invalid';
    const status = this.problem ?? (Object.values(sections).some(s => ['error', 'external', 'unavailable'].includes(s)) ? 'error'
      : sections.persona === 'pending' ? 'pending' : 'applied');
    const revision = digest([state.raw, state.whitelist, state.listen, name, this.uri, text, actual, limit]);
    return { ...persona, revision, sections, status, applied: status === 'applied',
      source: isLocalSoul(this.uri) ? 'file' : 'openviking',
      proactivity: Object.keys(levels).find(k => levels[k] === state.level),
      preferReactionAck: behavior?.preferReactionAck ?? false, hideIntermediateToolNoise: behavior?.hideIntermediateToolNoise ?? false,
      workerSlots: actual.slots, reservedSlots: actual.reservedSlots, routerToolLimit: limit,
      permissionsEnabled: state.permissionsEnabled, internalAccess: state.internalAccess, whitelist: state.whitelist,
      whitelistCount: state.whitelist.length, judgeConfigured: this.judge, judgeSettings,
      effective: { soulMatches: this.live(persona), slots: actual.slots, reservedSlots: actual.reservedSlots,
        routerToolLimit: limit, listen: level, internalAccess: active?.internalAccess } };
  }

  assertFresh(expected) {
    if (this.problem || this.observed !== this.stampNow() || this.view().revision !== expected) fail('router_settings_changed');
  }

  save(body) {
    valid(body && typeof body.expected === 'string');
    const f = this.files;
    const lock = new InstanceLock(f.listen + '.lock');
    lock.acquire();
    try {
      this.assertFresh(body.expected);
      const state = this.state;
      const saved = state.raw ? { ...state.settings } : { version: 2, permissionsEnabled: false, internalAccess: 'observe_only' };
      const entries = [];
      if (body.action === 'permissions') {
        checkAccess(body.internalAccess, body.whitelist);
        valid(typeof body.permissionsEnabled === 'boolean');
        for (const g of body.whitelist) {
          if (typeof g === 'string') valid(state.whitelist.includes(g));
          else if (!state.whitelist.some(item => sameGroup(item, g))) {
            const db = this.host.store?.db;
            valid(groupScopes(db, g.chatId).some(item => sameGroup(item, g))
              && knownGroupExternal(db, g.connectorInstance, g.tenantKey, g.chatId) === false);
          }
        }
        valid(bytes(json(body.whitelist)) <= 256 * 1024);
        saved.permissionsEnabled = body.permissionsEnabled;
        if (state.legacyText) {
          saved.chatPolicies = chatPolicies(body.internalAccess);
          saved.accessPreset = body.internalAccess === 'delegate' ? 'owner_and_whitelist' : 'owner_only';
        } else saved.internalAccess = body.internalAccess;
        entries.push([f.groups, json(body.whitelist)]);
      } else if (body.action === 'behavior') {
        checkBehavior(body);
        valid(Object.hasOwn(levels, body.proactivity));
        if (body.proactivity === 'silent_observer' && !this.judge) fail('listen_judge_required');
        const behavior = { preferReactionAck: body.preferReactionAck, hideIntermediateToolNoise: body.hideIntermediateToolNoise };
        if (state.legacyText) Object.assign(saved, behavior, { proactivity: body.proactivity });
        else saved.behavior = behavior;
        const next = json({ ...parseUniqueJson(state.listen), '*': levels[body.proactivity] });
        parseListenConfig(next, { judge: this.judge });
        entries.push([f.listen, next]);
      } else if (body.action === 'limits') {
        checkLimits(body);
        const limits = { workerSlots: body.workerSlots, reservedSlots: body.reservedSlots, routerToolLimit: body.routerToolLimit };
        if (state.legacyText) Object.assign(saved, limits);
        else saved.limits = limits;
      } else fail();
      saved.updatedAt = new Date().toISOString();
      entries.push([f.policy, json(saved)]);
      commit(entries, () => this.assertFresh(body.expected));
    } finally { lock.release(); }
    this.observe(true);
    return this.view();
  }

  async readSource() {
    if (isLocalSoul(this.uri)) return read(this.uri, '');
    const client = this.host.actions?.ovClient;
    if (!client?.read) fail('soul_unavailable');
    const result = await readOpenVikingSoul(this.uri, uri => client.read(uri, 0, -1));
    if (result.unavailable) fail('soul_unavailable');
    if (result.text && result.uri !== this.uri) fail('router_settings_changed');
    return result.text;
  }

  // An edit in OpenViking or a local editor can precede /new. Re-reading
  // exposes that document, but a GET never activates it or rewrites a source.
  async readView() {
    if (!this.writing) this.observe();
    if (!this.target && !this.writing && !this.problem) {
      const version = this.sourceGeneration;
      try {
        const text = await this.readSource();
        if (version === this.sourceGeneration && !this.writing && !this.target) {
          this.externalText = text === this.config.soulText ? null : text;
          this.sourceError = false;
        }
      } catch {
        if (version === this.sourceGeneration) this.sourceError = true;
      }
    }
    return { status: 200, body: this.view() };
  }

  async savePersona(body) {
    const text = checkPersona(body);
    this.sourceGeneration++;
    const { displayName, expected } = body;
    this.assertFresh(expected);
    const current = this.view();
    const source = this.uri;
    const prior = await this.readSource();
    if (prior !== current.soulMarkdown || source !== this.uri) fail('router_settings_changed');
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
    const legacy = this.state.legacyText && this.localPair;
    if (isLocalSoul(source)) {
      const relative = path.relative(DEFAULT_PROMPT_DIR, source);
      if (!relative.startsWith('..') && !path.isAbsolute(relative)) fail('soul_unavailable');
      const entries = [[source, text]];
      if (legacy) {
        const saved = { ...this.state.settings, displayName, updatedAt: new Date().toISOString() };
        if (body.mode === 'form') Object.assign(saved, { role: body.role, styleTags: body.styleTags, standingRules: body.standingRules });
        entries.push([this.files.soul, text], [this.files.mirror, text], [this.files.policy, json(saved)]);
      }
      commit(entries, () => {
        this.assertFresh(expected);
        if (read(source, '') !== prior) fail('router_settings_changed');
      });
    } else if (text !== prior) {
      await this.host.actions.ovToolClient().write({ uri: source, content: text, mode: 'replace' });
    }
    if (await this.readSource() !== text || this.uri !== source) fail('soul_unavailable');
    if (manifest && displayName !== current.displayName) {
      updateManifest(manifest, value => { verify(value).displayName = displayName; });
    }
    this.externalText = null;
    this.sourceError = false;
    if (legacy) this.observe(true);
    else this.requestReload({ displayName, soulMarkdown: text });
    return this.view();
  }

  handle(body) {
    if (body?.action === 'group_scopes') {
      const ids = body.chatIds;
      if (!Array.isArray(ids) || ids.length > 300 || !ids.every(groupId)) return { status: 400, body: { error: 'invalid_governance' } };
      const db = this.host.store?.db;
      const groups = [...new Set(ids)].flatMap(id => groupScopes(db, id).filter(validScope).map(g => ({
        ...g, external: knownGroupExternal(db, g.connectorInstance, g.tenantKey, g.chatId) ?? null,
      })));
      return { status: 200, body: { groups } };
    }
    if (body?.action === 'judge_catalog') return runtimeCatalog(this.host, body.runtime);
    if (body === undefined) return this.readView();
    if (this.writing) return { status: 409, body: { error: 'busy' } };
    if (body?.action === 'persona') {
      this.writing = true;
      return this.savePersona(body).then(result => ({ status: 200, body: result }),
        error => error.message === 'router_settings_changed' ? { status: 409, body: { error: error.message } }
          : { status: 400, body: { error: error.message === 'invalid_governance' ? error.message : 'soul_unavailable' } })
        .finally(() => { this.writing = false; });
    }
    try {
      if (body?.action === 'listen_judge') {
        if (!this.judgeSettings) return { status: 400, body: { error: 'judge_unavailable' } };
        this.judgeSettings.save(body, this);
        return { status: 200, body: this.view() };
      }
      return { status: 200, body: this.save(body) };
    } catch (error) {
      const code = error.message;
      if (body?.action === 'listen_judge') {
        const conflict = ['judge_changed', 'judge_in_use', 'judge_busy', 'judge_shared_key'].includes(code);
        const known = ['judge_unavailable', 'judge_key', 'judge_url', 'judge_secret', 'invalid_judge', 'judge_router_unavailable', 'judge_model_unavailable'].includes(code);
        return { status: conflict ? 409 : 400, body: { error: conflict || known ? code : 'judge_unavailable' } };
      }
      if (code === 'router_settings_changed') return { status: 409, body: { error: code } };
      if (error.code) return { status: 503, body: { error: 'governance_unavailable' } };
      return { status: 400, body: { error: code === 'listen_judge_required' ? code : 'invalid_governance' } };
    }
  }
}
