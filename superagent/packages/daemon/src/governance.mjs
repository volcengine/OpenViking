// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runtimeCatalog } from './judge-runtimes.mjs';
import { JudgeSettings } from './judge-settings.mjs';
import { InstanceLock } from './lock.mjs';
import { parseUniqueJson } from './unique-json.mjs';
import { parseListenConfig } from './listen-config.mjs';
import { updateManifest } from './deployment-manifest.mjs';
import { OV_SOUL_URI, LEGACY_OV_SOUL_URI } from './conversation-policy.mjs';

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

export function formSoul(v) {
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

function check(v, judge) {
  valid(line(v.displayName, 128) && typeof v.role === 'string' && v.role.length <= 8192 && !v.role.includes('\0')
    && list(v.styleTags, 128) && list(v.standingRules, 4096)
    && Object.hasOwn(levels, v.proactivity)
    && typeof v.hideIntermediateToolNoise === 'boolean' && typeof v.preferReactionAck === 'boolean'
    && inRange(v.workerSlots, 1, 12) && inRange(v.reservedSlots, 0, 4) && inRange(v.routerToolLimit, 1, 20)
    && ['delegate', 'observe_only'].includes(v.internalAccess)
    && Array.isArray(v.whitelist) && v.whitelist.every(id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]{3,125}$/.test(id))
    && new Set(v.whitelist).size === v.whitelist.length && ['form', 'markdown'].includes(v.mode));
  if (v.proactivity === 'silent_observer' && !judge) fail('listen_judge_required');
  valid(v.mode === 'markdown' || v.role.trim());
  valid(typeof v.soulMarkdown === 'string' && !!v.soulMarkdown.trim() && !v.soulMarkdown.includes('\0')
    && bytes(v.soulMarkdown) <= textLimit);
  return v;
}

function chatPolicies(access) {
  return [
    { id: 'owner-dm', name: 'Owner 私聊', source: 'lark', chatType: 'p2p', access: 'owner_full' },
    { id: 'internal-whitelist', name: '内部白名单群', source: 'lark', chatType: 'group', access },
    { id: 'external-groups', name: '含外部成员群 (external=true)', source: 'lark', chatType: 'external_group',
      external: true, access: 'external_redacted' },
  ];
}

function fields(v) {
  const { displayName, role, standingRules, styleTags, proactivity, preferReactionAck, hideIntermediateToolNoise,
    workerSlots, reservedSlots, routerToolLimit } = v;
  return { displayName, role, standingRules, styleTags, proactivity, preferReactionAck, hideIntermediateToolNoise,
    workerSlots, reservedSlots, routerToolLimit };
}

function capture(files, judge) {
  const raw = read(files.policy, null);
  if (raw === null) return null;
  const saved = parseUniqueJson(raw);
  const soulMarkdown = read(files.soul);
  valid(soulMarkdown === read(files.mirror, soulMarkdown));
  const listen = read(files.listen, '{}');
  const parsed = parseListenConfig(listen, { judge });
  valid(Array.isArray(saved.chatPolicies) && saved.chatPolicies.length === 3);
  const internalAccess = saved.chatPolicies.find(p => p.id === 'internal-whitelist')?.access;
  for (const rule of chatPolicies(internalAccess)) {
    const found = saved.chatPolicies.find(p => p.id === rule.id);
    valid(found && found.access === rule.access && found.source === rule.source && found.chatType === rule.chatType
      && Boolean(found.external) === Boolean(rule.external));
  }
  const whitelist = parseUniqueJson(read(files.groups, '[]'));
  const mode = soulMarkdown.trimEnd() === formSoul(saved).trimEnd() ? 'form' : 'markdown';
  const value = check({ ...fields(saved), internalAccess, whitelist, mode, soulMarkdown, updatedAt: saved.updatedAt }, judge);
  const version = digest([raw, soulMarkdown, whitelist, listen]);
  // listen_set and per-chat overrides remain native settings.
  if (parsed.default) value.proactivity = Object.keys(levels).find(k => levels[k] === parsed.default);
  return { ...value, revision: version };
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

// One controller per local daemon. The loaded text is compared with AgentRuntime
// itself, never with a preview of a file that a writer just replaced.
export class Governance {
  constructor(daemon) {
    this.host = daemon;
    this.config = daemon.config;
    this.files = paths(this.config);
    this.judge = Boolean(this.config.listenJudge);
    if (this.config.manifestPath) {
      try { this.judgeSettings = new JudgeSettings(daemon); }
      catch { daemon.logger.warn('judge_settings_unavailable', {}); }
    }
    this.desired = null;
    this.problem = null;
    this.stopped = false;
    this.acceptedPolicy = null;
  }

  snapshot() {
    return capture(this.files, this.judge);
  }

  stampNow() {
    return Object.values(this.files).map(stat).join('|');
  }

  accepts(uri) {
    return !uri || uri === OV_SOUL_URI || uri === LEGACY_OV_SOUL_URI || uri === this.files.soul || uri === this.files.mirror;
  }

  setSource(v) {
    const config = this.config;
    if (!this.accepts(config.soulUri)) fail('custom_soul');
    if (!config.manifestPath || (config.soulUri === this.files.soul && config.agentName === v.displayName)) return;
    updateManifest(config.manifestPath, value => {
      const agent = value.agents.find(a => a.id === config.instanceId);
      if (!agent || !this.accepts(agent.soulUri)) fail('custom_soul');
      agent.soulUri = this.files.soul;
      agent.displayName = v.displayName;
    });
  }

  load(config) {
    if (!this.desired) return false;
    config.soulText = this.desired.soulMarkdown;
    config.soulUri = this.files.soul;
    config.agentName = this.desired.displayName;
    config.soulMissing = false;
    return true;
  }

  prime() {
    try {
      const v = this.snapshot();
      if (!v) return false;
      this.setSource(v);
      this.desired = v;
      this.config.governance = v;
      this.load(this.config);
      return true;
    } catch {
      this.problem = 'invalid';
      this.host.logger.warn('governance_invalid_at_start', {});
      return false;
    }
  }

  live(v) {
    return this.config.soulText === v.soulMarkdown && this.config.soulUri === this.files.soul
      && this.config.agentName === v.displayName;
  }

  limits() {
    const base = { slots: this.config.workerSlots, reservedSlots: this.config.workerReservedSlots };
    return this.host.workerSettings?.limits(base) ?? base;
  }

  apply(v) {
    if (!v) {
      if (this.desired) fail();
      return;
    }
    const { actions, harness, tasks, workerSettings } = this.host;
    this.setSource(v);
    const old = this.desired;
    const actual = this.limits();
    // Never erase a model/effort override or interrupt a task already running.
    if (workerSettings && (actual.slots !== v.workerSlots || actual.reservedSlots !== v.reservedSlots)) {
      const result = workerSettings.setSlots(v.workerSlots, v.reservedSlots);
      if (!result.ok) fail();
      tasks?.pump();
    }
    this.desired = v;
    this.config.governance = v;
    if (actions?.routerToolBudget) actions.routerToolBudget.limit = v.routerToolLimit;
    if (harness?.listen) harness.listen.agentName = v.displayName;
    this.problem = null;
    if (!this.live(v)) this.reload();
    if (old?.revision !== v.revision) this.host.logger.info('governance_accepted', { version: v.revision.slice(0, 12) });
  }

  reload() {
    if (this.pending || this.stopped) return;
    const target = this.desired;
    this.pending = Promise.resolve(this.host.reloadSoulWhenIdle()).catch(() => {}).finally(() => {
      this.pending = null;
      if (this.stopped || this.problem === 'invalid') return;
      if (this.live(this.desired)) {
        this.problem = null;
        this.host.logger.info('governance_applied', { version: this.desired.revision.slice(0, 12) });
      } else if (target !== this.desired) this.reload();
      else {
        this.problem = 'error';
        this.host.logger.warn('governance_reload_failed', {});
      }
    });
  }

  observe(force = false) {
    try {
      const stamp = this.stampNow();
      if (!force && this.observed === stamp) return;
      if (!force && this.unstable !== stamp) { this.unstable = stamp; return; }
      const v = this.snapshot();
      if (this.stampNow() !== stamp) return;
      // SOUL is written before governance.json by the desktop. Never load
      // a half-saved pair, even when writing the files takes several seconds.
      if (this.desired && v?.soulMarkdown !== this.desired.soulMarkdown
          && this.acceptedPolicy === stat(this.files.policy)) fail();
      this.apply(v);
      this.acceptedPolicy = stat(this.files.policy);
      this.observed = stamp;
      this.unstable = null;
    } catch {
      if (this.problem !== 'invalid') this.host.logger.warn('governance_snapshot_rejected', {});
      this.problem = 'invalid';
      this.unstable = null;
    }
  }

  start() {
    this.observe(true);
    this.timer = setInterval(() => this.observe(), 350);
    this.timer.unref?.();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  empty() {
    const config = this.config;
    const limits = this.limits();
    const level = this.host.listenFile?.defaultLevel();
    const proactivity = Object.keys(levels).find(k => levels[k] === level) ?? 'mention_only';
    return { displayName: config.agentName, role: '', styleTags: [], standingRules: [], proactivity,
      preferReactionAck: true, hideIntermediateToolNoise: true, internalAccess: 'observe_only',
      workerSlots: limits.slots ?? 3, reservedSlots: limits.reservedSlots ?? 1, routerToolLimit: 6,
      soulMarkdown: config.soulText || '', mode: 'markdown', whitelist: [],
      revision: digest([config.soulUri, config.soulText, level]), updatedAt: '' };
  }

  view() {
    const v = this.desired ?? this.empty();
    const actual = this.limits();
    const listen = this.host.listenFile?.current();
    const matches = this.desired && this.live(v) && this.config.governance === v
      && this.host.actions?.routerToolBudget?.limit === v.routerToolLimit
      && !listen?.error && this.host.listenFile?.defaultLevel() === levels[v.proactivity]
      && actual.slots === v.workerSlots && actual.reservedSlots === v.reservedSlots;
    let status = this.problem ?? (!this.desired ? 'unconfigured' : matches ? 'applied' : 'pending');
    try {
      if (this.stampNow() !== this.observed && status === 'applied') status = 'pending';
    } catch { status = 'invalid'; }
    return { ...v, judgeConfigured: this.judge, judgeSettings: this.judgeSettings?.view(), whitelistCount: v.whitelist.length, status,
      applied: status === 'applied', effective: {
        soulMatches: Boolean(this.desired && this.live(v)), source: this.config.soulUri === this.files.soul ? 'instance' : 'other',
        slots: actual.slots, reservedSlots: actual.reservedSlots, routerToolLimit: this.host.actions?.routerToolBudget?.limit,
        listen: this.host.listenFile?.defaultLevel(), internalAccess: this.config.governance?.internalAccess,
      } };
  }

  save(body) {
    valid(body && typeof body === 'object' && !Array.isArray(body) && typeof body.expected === 'string');
    const f = this.files;
    if (!this.accepts(this.config.soulUri)) fail('custom_soul');
    const lock = new InstanceLock(f.listen + '.lock');
    lock.acquire();
    try {
      const assertFresh = () => {
        const old = this.snapshot();
        if ((old ?? this.empty()).revision !== body.expected) fail('router_settings_changed');
        if (!old && (stat(f.soul) || stat(f.mirror) || stat(f.groups))) fail('router_settings_changed');
      };
      assertFresh();
      const { mode, internalAccess, whitelist } = body;
      const v = { ...fields(body), mode, internalAccess, whitelist };
      const soul = mode === 'form' ? formSoul(v) : body.soulMarkdown;
      check({ ...v, soulMarkdown: soul }, this.judge);
      const saved = { ...fields(v), accessPreset: internalAccess === 'delegate' ? 'owner_and_whitelist' : 'owner_only',
        chatPolicies: chatPolicies(internalAccess), updatedAt: new Date().toISOString() };
      const listen = parseUniqueJson(read(f.listen, '{}'));
      const nextListen = json({ ...listen, '*': levels[v.proactivity] });
      parseListenConfig(nextListen, { judge: this.judge });
      commit([[f.mirror, soul], [f.soul, soul], [f.listen, nextListen], [f.groups, json(whitelist)], [f.policy, json(saved)]], assertFresh);
    } finally { lock.release(); }
    this.observe(true);
    return this.view();
  }

  handle(body) {
    if (body?.action === 'judge_catalog') return runtimeCatalog(this.host, body.runtime);
    try {
      if (body?.action === 'listen_judge') {
        if (!this.judgeSettings) return { status: 400, body: { error: 'judge_unavailable' } };
        this.judgeSettings.save(body, this);
        return { status: 200, body: this.view() };
      }
      if (body?.action !== undefined) return { status: 400, body: { error: 'invalid_governance' } };
      const result = body === undefined ? this.view() : this.save(body);
      return { status: 200, body: result };
    } catch (error) {
      const code = error.message;
      if (body?.action === 'listen_judge') {
        const conflict = ['judge_changed', 'judge_in_use', 'judge_busy', 'judge_shared_key'].includes(code);
        const known = ['judge_unavailable', 'judge_key', 'judge_url', 'judge_secret', 'invalid_judge', 'judge_router_unavailable', 'judge_model_unavailable'].includes(code);
        return { status: conflict ? 409 : 400, body: { error: conflict || known ? code : 'judge_unavailable' } };
      }
      if (code === 'router_settings_changed' || code === 'custom_soul') return { status: 409, body: { error: code } };
      if (error.code) return { status: 503, body: { error: 'governance_unavailable' } };
      return { status: 400, body: { error: code === 'listen_judge_required' ? code : 'invalid_governance' } };
    }
  }
}
