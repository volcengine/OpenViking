// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { replaceFile } from './file-replace.mjs';
import { sameGroup } from './lark-group-access.mjs';
import { InstanceLock } from './lock.mjs';
import { groupAudienceSql } from './runtime-input.mjs';
import { parseUniqueJson } from './unique-json.mjs';

const valid = test => { if (!test) throw new Error('invalid_governance'); };
const line = (value, length) => typeof value === 'string' && value.trim() && value.length <= length && !/[\0\r\n]/.test(value);
const limit = 256 * 1024;
const configured = 'group_policy_configured';
const denied = Object.freeze({ invalid: true, internalAccess: 'observe_only', whitelist: Object.freeze([]), hideIntermediateToolNoise: true });

const groupId = id => typeof id === 'string' && /^oc_[a-zA-Z0-9_-]{3,125}$/.test(id);
const validScope = g => typeof g?.connectorInstance === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(g.connectorInstance)
  && line(g.tenantKey, 1024) && g.tenantKey === g.tenantKey.trim() && g.tenantKey !== '-'
  && !/[\x00-\x1f\x7f]/.test(g.tenantKey) && groupId(g.chatId);

function checkAccess(access, whitelist) {
  valid(['delegate', 'observe_only'].includes(access) && Array.isArray(whitelist));
  const seen = new Set();
  for (const g of whitelist) {
    valid(validScope(g) && Object.keys(g).length === 3);
    const key = JSON.stringify([g.connectorInstance, g.tenantKey, g.chatId]);
    valid(!seen.has(key));
    seen.add(key);
  }
}

// The directory supplies names and IDs, never the authority for a tenant.
// Only connector events provide the instance and tenant of each joined group.
function groupScopes(db, ids) {
  if (!db || !ids.length) return [];
  // Seek the first event of each distinct scope, then skip its whole
  // history. One query for the directory, independent of messages per group.
  const first = `SELECT seq FROM connector_events
    WHERE source = 'lark' AND kind = 'message.created' AND chat_type = 'group'
      AND tenant_key IS NOT NULL AND chat_id = `;
  const order = 'ORDER BY connector_instance, tenant_key LIMIT 1';
  const rows = db.prepare(`WITH RECURSIVE directory(seq) AS (
      SELECT (${first}ids.value ${order}) FROM json_each(?) ids
      UNION ALL
      SELECT coalesce(
        (${first}prev.chat_id AND connector_instance = prev.connector_instance
          AND tenant_key > prev.tenant_key ${order}),
        (${first}prev.chat_id AND connector_instance > prev.connector_instance ${order})
      )
      FROM directory JOIN connector_events prev ON prev.seq = directory.seq
    )
    SELECT g.chat_id, g.connector_instance, g.tenant_key, (${groupAudienceSql(true)}) AS external
    FROM directory JOIN connector_events g ON g.seq = directory.seq`).all(JSON.stringify([...new Set(ids)]));
  return rows.map(row => ({ connectorInstance: row.connector_instance, tenantKey: row.tenant_key,
    chatId: row.chat_id, external: row.external == null ? null : Boolean(row.external) })).filter(validScope);
}

// Public visibility is an administrator assertion for one complete document
// URL, never a host wildcard. Do not follow links or resolve DNS here.
function publicDocument(value) {
  if (!line(value, 1024) || !/^https:\/\/[a-z0-9.-]+\/[a-zA-Z0-9._/-]+$/.test(value)) return false;
  const url = URL.parse(value);
  return url?.href === value && /^(?:[a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$/.test(url.hostname)
    && !/\.(?:internal|intranet|lan|local|localhost|home|corp|invalid|test|onion)$/.test(url.hostname)
    && !/\/$|\/\/|(?:token|password|secret|signature|api[_-]?key)/i.test(url.pathname);
}

function checkedRules(rules) {
  valid(Array.isArray(rules));
  const keys = ['connectorInstance', 'tenantKey', 'chatId', 'allowTicketNumber', 'allowSenderMention', 'publicDocuments'];
  const seen = new Set();
  for (const rule of rules) {
    valid(validScope(rule) && Object.keys(rule).every(key => keys.includes(key)));
    const id = JSON.stringify([rule.connectorInstance, rule.tenantKey, rule.chatId]);
    valid(!seen.has(id));
    seen.add(id);
    for (const flag of ['allowTicketNumber', 'allowSenderMention']) {
      valid(!Object.hasOwn(rule, flag) || typeof rule[flag] === 'boolean');
    }
    if (Object.hasOwn(rule, 'publicDocuments')) {
      valid(Array.isArray(rule.publicDocuments) && rule.publicDocuments.every(publicDocument));
      Object.freeze(rule.publicDocuments);
    }
    Object.freeze(rule);
  }
  return Object.freeze(rules);
}

function stamp(file) {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  valid(stat.isFile() && stat.size <= limit);
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join('/');
}

function checked({ permissionsEnabled, internalAccess, whitelist }) {
  valid(typeof permissionsEnabled === 'boolean');
  checkAccess(internalAccess, whitelist);
  return { permissionsEnabled, internalAccess, whitelist };
}

// The lock serializes console edits. Check for out-of-band revocation on use,
// including after async recall and before delivery, without an idle timer.
export class GroupPolicy {
  constructor({ config, store }) {
    this.config = config;
    this.store = store;
    this.file = path.join(config.dataDir, 'group-policy.json');
  }

  prime() {
    Object.defineProperty(this.config, 'governance', { configurable: true, get: () => this.current() });
    this.required = this.store.getSetting(configured) === '1';
    if (this.current(true)?.invalid) throw new Error('Invalid SuperAgent group policy');
    this.persistRequirement();
  }

  // Only startup and committed edits update the restart guard. Reads, even
  // after an administrator changes the file, never write to the journal DB.
  persistRequirement() {
    const enabled = this.state.permissionsEnabled;
    if (enabled !== (this.store.getSetting(configured) === '1')) this.store.setSetting(configured, enabled ? '1' : '0');
    this.required = enabled;
  }

  current(force = false) {
    try {
      const key = stamp(this.file);
      if (force || this.key !== key) {
        const raw = key === null ? null : fs.readFileSync(this.file, 'utf8');
        valid(key === stamp(this.file));
        // Once enabled, disappearance (even across restarts) is not an opt-out.
        valid(raw !== null || !this.required);
        const data = raw === null ? { permissionsEnabled: false, internalAccess: 'observe_only', whitelist: [] }
          : parseUniqueJson(raw);
        valid(data && Object.keys(data).every(key => ['permissionsEnabled', 'internalAccess', 'whitelist', 'externalRules'].includes(key)));
        const state = checked(data);
        if (Object.hasOwn(data, 'externalRules')) state.externalRules = checkedRules(data.externalRules);
        if (state.permissionsEnabled) this.required = true;
        state.whitelist = Object.freeze(state.whitelist.map(g => Object.freeze(g)));
        this.revision = createHash('sha256').update(JSON.stringify([raw, state.whitelist])).digest('hex');
        this.state = state;
        this.key = key;
      }
      const { permissionsEnabled, whitelist, internalAccess } = this.state;
      return permissionsEnabled ? { whitelist, internalAccess, externalRules: this.state.externalRules,
        hideIntermediateToolNoise: this.config.groupPreferences?.hideIntermediateToolNoise ?? false } : null;
    } catch {
      this.key = undefined;
      this.state = null;
      this.revision = null;
      return denied;
    }
  }

  view(active = this.current()) {
    const { permissionsEnabled, internalAccess, whitelist } = this.state ?? { ...denied, permissionsEnabled: true };
    return { permissionsEnabled, internalAccess, whitelist, whitelistCount: whitelist.length,
      permissionsRevision: this.revision, effective: { internalAccess: active?.internalAccess },
      sections: { permissions: active?.invalid ? 'invalid' : active ? 'applied' : 'disabled' } };
  }

  verify(expected, whitelist) {
    if (this.current(true)?.invalid || expected !== this.revision) throw new Error('router_settings_changed');
    const added = whitelist.filter(g => !this.state.whitelist.some(item => sameGroup(item, g)));
    const scopes = groupScopes(this.store.db, added.map(g => g.chatId));
    valid(added.every(g => scopes.some(item => sameGroup(item, g) && item.external === false)));
  }

  async save(body) {
    valid(typeof body.expected === 'string');
    const state = checked(body);
    valid(!Object.hasOwn(body, 'externalRules'));
    const lock = new InstanceLock(this.file + '.lock');
    lock.acquire();
    try {
      const verify = () => this.verify(body.expected, state.whitelist);
      verify();
      // Only a direct administrator edit may change external exceptions.
      const text = JSON.stringify({ ...state, externalRules: this.state.externalRules }, null, 2) + '\n';
      valid(Buffer.byteLength(text) <= limit);
      const staged = this.file + '.' + randomUUID() + '.tmp';
      try {
        fs.writeFileSync(staged, text, { flag: 'wx', mode: 0o600 });
        verify();
        await replaceFile(staged, this.file, { codes: ['EPERM', 'EACCES', 'EBUSY'], delays: [5, 10, 20, 40], verify });
      } finally {
        fs.rmSync(staged, { force: true });
      }
      const active = this.current(true);
      if (active?.invalid) throw new Error('router_settings_changed');
      this.persistRequirement();
      return this.view(active);
    } finally {
      lock.release();
    }
  }

  async handle(body) {
    try {
      if (body === undefined) return { status: 200, body: this.view() };
      if (body?.action === 'group_scopes') {
        const ids = body.chatIds;
        valid(Array.isArray(ids) && ids.length <= 300 && ids.every(groupId));
        const groups = groupScopes(this.store.db, ids);
        return { status: 200, body: { groups } };
      }
      valid(body?.action === 'permissions');
      if (this.writing) return { status: 409, body: { error: 'busy' } };
      this.writing = true;
      try { return { status: 200, body: await this.save(body) }; }
      finally { this.writing = false; }
    } catch (error) {
      if (error.message === 'router_settings_changed') return { status: 409, body: { error: error.message } };
      if (error.message === 'invalid_governance') return { status: 400, body: { error: error.message } };
      return { status: 503, body: { error: 'governance_unavailable' } };
    }
  }
}
