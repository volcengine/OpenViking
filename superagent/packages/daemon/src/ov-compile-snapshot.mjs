// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking memory consolidation, git-style snapshot/restore, and read-only
// `/ov memory` directory inspection. Write operations (compile/snapshot/restore)
// are triggered strictly via natural language through the owner-P2P
// `openviking_memory_admin` MCP tool; `/ov memory` is read-only.
//
// Guardrails:
// 1. Default compile scope strictly excludes `preferences/`: it targets only
//    existing non-empty directory-based memories (`entities`, `events`), never
//    passing the bare `viking://~/memories` root to OV compile. `profile.md` is
//    a single file inspected by `/ov memory` and not a compile directory;
//    `preferences/` is only compiled when explicitly requested.
// 2. Pre-compile snapshot is fail-closed: if the target directories are empty,
//    compile is skipped; if pre-compile snapshot fails or yields no valid
//    baseline commit OID (even on `noop`), compile aborts without modifying
//    any memory files.
// 3. Single-flight write lock (plus pending-task guard on timeout) prevents
//    concurrent compile / restore writes in the same instance, and AGFS
//    path-lock conflicts (HTTP 409 / RESOURCE_BUSY) are translated to a
//    friendly retry hint without leaking raw diagnostics.
// 4. Snapshot restore is two-step by default (dry_run preview -> explicit
//    confirm), always scopes `project_dir` under `viking://~/memories`, waits
//    for the background `snapshot_restore_reindex` task before returning, and
//    surfaces `RESTORE_WRITEBACK_PARTIAL` (including commit_oid) transparently.

import { setTimeout as delay } from 'node:timers/promises';
import { OVConnection, OVUnavailableError, readOVConfig } from './ov-connection.mjs';
import { normalizeOVUri, reservedTarget, userRootFile } from './ov-tools.mjs';

export const MEMORIES_ROOT = 'viking://~/memories';
export const PROFILE_FILE_URI = `${MEMORIES_ROOT}/profile.md`;
export const DEFAULT_COMPILE_MEMORY_TYPES = Object.freeze(['entities', 'events']);
export const ALLOWED_COMPILE_MEMORY_TYPES = Object.freeze([...DEFAULT_COMPILE_MEMORY_TYPES, 'preferences']);
export const ALLOWED_MEMORY_TYPES = Object.freeze(['profile', 'entities', 'events', 'preferences']);

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const SNAPSHOT_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const TASK_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
const IGNORED_META_FILES = new Set(['.abstract.md', '.overview.md', '.meta.json', '.ovgitignore']);

const DIFF_MAX_CHARS = 12_000;
const LIST_MAX_FILES = 60;
const PENDING_TASK_GUARD_TTL_MS = 15 * 60_000;

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

function adminError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, ...extra });
}

function shortOid(oid) {
  const value = trimmed(oid);
  return value.length > 10 ? value.slice(0, 10) : value;
}

function isBusyError(error) {
  if (!error) return false;
  if (error.httpStatus === 409) return true;
  const code = String(error.ovCode ?? '').toUpperCase();
  if (code === 'RESOURCE_BUSY' || code === 'CONFLICT' || code === 'LOCK_ACQUISITION_FAILED') return true;
  return /\b(409|resource_busy|pathlock|lock\s+conflict)\b/i.test(String(error.message ?? ''));
}

function mapOVError(error, fallback = 'OpenViking 请求失败') {
  if (error?.code && !error?.httpStatus && !(error instanceof OVUnavailableError)) return error;
  if (isBusyError(error)) {
    return adminError('openviking_busy', '记忆库正在同步中，请稍后重试。');
  }
  const status = error?.httpStatus;
  if (error?.ovCode === 'RESTORE_WRITEBACK_PARTIAL') {
    return adminError('restore_writeback_partial', error.message, { ovDetails: error.ovDetails ?? null });
  }
  const message = error instanceof OVUnavailableError ? error.message : fallback;
  if (status === 400 || status === 422) return adminError('openviking_invalid_input', message);
  if (status === 401) return adminError('openviking_unauthorized', message);
  if (status === 403) return adminError('openviking_forbidden', message);
  if (status === 404) return adminError('openviking_not_found', message);
  if (error?.timedOut || status == null || status === 408 || status === 429 || status >= 500) {
    return adminError('openviking_unavailable', message);
  }
  return adminError('openviking_failed', message);
}

// Match `viking://~/...` or `viking://user/<allowedUser>/...` and return the
// subpath after the user root ('' for the root itself), or null if outside.
function ownNamespaceSubpath(normalized, allowedUser = null) {
  if (normalized === 'viking://~' || normalized.startsWith('viking://~/')) {
    return normalized.slice('viking://~'.length).replace(/^\//, '');
  }
  const user = trimmed(allowedUser);
  if (user) {
    const prefix = `viking://user/${user}`;
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return normalized.slice(prefix.length).replace(/^\//, '');
    }
  }
  return null;
}

// Validate that `uri` stays strictly inside the instance's memories namespace.
// Returns the normalized URI and its relative subpath under `memories` ('' for root).
export function assertMemoryUri(uri, label = 'target', { allowedUser = null } = {}) {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  const own = ownNamespaceSubpath(normalized, allowedUser);
  if (own === null || (own !== 'memories' && !own.startsWith('memories/'))) {
    throw adminError('invalid_input', `${label} 必须位于当前实例的记忆目录（viking://~/memories）下。`);
  }
  return { uri: normalized, subpath: own === 'memories' ? '' : own.slice('memories/'.length) };
}

// Validate that `uri` is a writable private resource target for document compile
// (under viking://~/resources/<dir>, never touching reserved daemon/memory/skill/session trees).
export function assertDocumentTargetUri(uri, label = 'target', { allowedUser = null } = {}) {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  const own = ownNamespaceSubpath(normalized, allowedUser);
  if (own === null || !own.startsWith('resources/') || own.length <= 'resources/'.length
    || reservedTarget(normalized, { replaces: true })) {
    throw adminError('invalid_input', `${label} 必须位于当前实例的私有资源目录（viking://~/resources/<目录>）下，且不能指向系统保留目录。`);
  }
  return { uri: normalized, subpath: own.slice('resources/'.length) };
}

// Validate that `uri` is a safe readable resource source for document compile:
// must be under private non-reserved `viking://~/resources/<dir>` (or configured
// user) or shared `viking://resources/<dir>`, never touching reserved trees
// (superagent/emails/meetings/memories/sessions/peers/skills) or user root files (SOUL.md).
export function assertDocumentSourceUri(uri, label = 'from', { allowedUser = null } = {}) {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  if (userRootFile(normalized) || reservedTarget(normalized, { replaces: true })) {
    throw adminError('invalid_input', `${label} 不能指向系统保留目录、记忆目录、会话目录或根配置文件（如 SOUL.md）。`);
  }
  const own = ownNamespaceSubpath(normalized, allowedUser);
  if (own !== null) {
    if (own.startsWith('resources/') && own.length > 'resources/'.length) {
      return { uri: normalized, subpath: own.slice('resources/'.length) };
    }
    throw adminError('invalid_input', `${label} 必须位于非保留的资源目录（viking://~/resources/<目录>）下。`);
  }
  if (normalized.startsWith('viking://resources/') && normalized.length > 'viking://resources/'.length) {
    return { uri: normalized, subpath: normalized.slice('viking://resources/'.length) };
  }
  throw adminError('invalid_input', `${label} 必须位于当前实例的非保留资源目录（viking://~/resources/<目录>）或共享资源目录（viking://resources/<目录>）下。`);
}

// Validate snapshot target URI: allows private memories or private non-reserved
// resource subdirectories (never bare `viking://~/resources` which would sweep in
// reserved superagent/emails/meetings subtrees on restore).
export function assertSnapshotUri(uri, label = 'target', { allowedUser = null } = {}) {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  const own = ownNamespaceSubpath(normalized, allowedUser);
  if (own !== null && (own === 'memories' || own.startsWith('memories/'))) {
    return { uri: normalized, kind: 'memory' };
  }
  if (own !== null && own.startsWith('resources/') && own.length > 'resources/'.length
    && !reservedTarget(normalized, { replaces: true })) {
    return { uri: normalized, kind: 'resource' };
  }
  throw adminError('invalid_input', `${label} 必须位于当前实例的记忆目录（viking://~/memories）或非保留的私有资源子目录（viking://~/resources/<目录>）下。`);
}

function isPreferencesSubpath(subpath) {
  return subpath === 'preferences' || subpath.startsWith('preferences/');
}

function isRealMemoryFile(entry) {
  if (!entry || entry.isDir === true || entry.is_dir === true) return false;
  const raw = String(entry.uri ?? entry.rel_path ?? entry.path ?? entry.name ?? '');
  const base = raw.split('/').pop() ?? '';
  if (!base || base.startsWith('.') || IGNORED_META_FILES.has(base)) return false;
  return true;
}

function formatCommitLine(entry) {
  const oid = trimmed(entry?.oid ?? entry?.commit_oid ?? entry?.new_commit_oid ?? '');
  const message = trimmed(entry?.message ?? '').split(/\r?\n/, 1)[0] || '(无备注)';
  const rawTime = entry?.committer?.time_seconds ?? entry?.author?.time_seconds
    ?? entry?.committed_at ?? entry?.timestamp ?? entry?.time
    ?? entry?.committer?.time ?? entry?.author?.time ?? '';
  const timeText = typeof rawTime === 'number' && Number.isFinite(rawTime)
    ? new Date(rawTime > 1e12 ? rawTime : rawTime * 1000).toISOString().slice(0, 19).replace('T', ' ') + 'Z'
    : trimmed(String(rawTime));
  return `- ${shortOid(oid)}${oid && oid !== shortOid(oid) ? ` (${oid})` : ''}${timeText ? ` | ${timeText}` : ''} | ${message}`;
}

function extractRestorePaths(items) {
  if (!Array.isArray(items)) return [];
  const out = [];
  for (const item of items) {
    if (typeof item === 'string') {
      const value = trimmed(item);
      if (value) out.push(value);
    } else if (Array.isArray(item)) {
      const value = trimmed(item[0]);
      if (value) out.push(value);
    } else if (item && typeof item === 'object') {
      const value = trimmed(item.path ?? item.uri ?? item.rel_path ?? '');
      if (value) out.push(value);
    }
  }
  return out;
}

function formatPathList(items, limit = LIST_MAX_FILES) {
  const list = extractRestorePaths(items);
  if (!list.length) return [];
  const shown = list.slice(0, limit).map((item) => `  - ${item}`);
  if (list.length > limit) shown.push(`  …（共 ${list.length} 项，已截断）`);
  return shown;
}

export function resolveCompileTargets({ scope = 'default', target = null, allowedUser = null } = {}) {
  const cleanTarget = trimmed(target);
  const cleanScope = trimmed(scope).toLowerCase() || 'default';

  if (cleanTarget) {
    const { uri, subpath } = assertMemoryUri(cleanTarget, 'target', { allowedUser });
    // Never pass bare memories root directly to OV compile: expand to default
    // directory-based memory types so preferences/ is never scanned implicitly.
    if (!subpath) {
      const rootPrefix = uri;
      return {
        targets: DEFAULT_COMPILE_MEMORY_TYPES.map((type) => `${rootPrefix}/${type}`),
        includesPreferences: false,
        scopeLabel: DEFAULT_COMPILE_MEMORY_TYPES.join('/'),
      };
    }
    if (subpath === 'profile' || subpath === 'profile.md' || subpath.startsWith('profile/')) {
      throw adminError(
        'invalid_input',
        'profile 在 OpenViking 中是单文件（memories/profile.md）而非目录，当前记忆整理仅支持目录型记忆（entities、events 及显式 preferences）。',
      );
    }
    const includesPreferences = isPreferencesSubpath(subpath);
    return {
      targets: [uri],
      includesPreferences,
      scopeLabel: subpath,
    };
  }

  if (cleanScope === 'default') {
    return {
      targets: DEFAULT_COMPILE_MEMORY_TYPES.map((type) => `${MEMORIES_ROOT}/${type}`),
      includesPreferences: false,
      scopeLabel: DEFAULT_COMPILE_MEMORY_TYPES.join('/'),
    };
  }
  if (cleanScope === 'profile') {
    throw adminError(
      'invalid_input',
      'profile 在 OpenViking 中是单文件（memories/profile.md）而非目录，当前记忆整理仅支持目录型记忆（entities、events 及显式 preferences）。',
    );
  }
  if (!ALLOWED_COMPILE_MEMORY_TYPES.includes(cleanScope)) {
    throw adminError(
      'invalid_input',
      `不支持的整理范围 "${cleanScope}"，可选：default、${ALLOWED_COMPILE_MEMORY_TYPES.join('、')}。`,
    );
  }
  return {
    targets: [`${MEMORIES_ROOT}/${cleanScope}`],
    includesPreferences: cleanScope === 'preferences',
    scopeLabel: cleanScope,
  };
}

// Parse `/ov ...` read-only command arguments deterministically.
export function parseOvCommandArgs(arg = '') {
  const raw = trimmed(arg);
  if (!raw) return { subcommand: 'help' };
  const tokens = raw.split(/\s+/);
  const head = tokens[0].toLowerCase();
  const rest = raw.slice(tokens[0].length).trim();

  if (head === 'help' || head === '-h' || head === '--help') {
    return { subcommand: 'help' };
  }
  if (head === 'memory' || head === 'memories' || head === 'mem' || head === 'm') {
    if (!rest) return { subcommand: 'memory', category: null };
    const category = rest.split(/\s+/)[0].toLowerCase();
    if (!ALLOWED_MEMORY_TYPES.includes(category)) {
      throw adminError(
        'invalid_input',
        `不支持的记忆子目录 "${category}"，可选：${ALLOWED_MEMORY_TYPES.join('、')}。`,
      );
    }
    return { subcommand: 'memory', category };
  }
  throw adminError(
    'invalid_input',
    `未知子命令 "${tokens[0]}"。当前仅支持只读命令 /ov memory [${ALLOWED_MEMORY_TYPES.join('|')}]；记忆整理、快照与回滚请在私聊直接用自然语言触发。`,
  );
}

export function ovHelpText() {
  return [
    '/ov 用法（仅限 owner 私聊，只读）：',
    '- /ov memory — 查看长期记忆（profile.md 单文件与 entities/events/preferences 目录）及最近快照',
    '- /ov memory <profile|entities|events|preferences> — 查看指定记忆类别的文件状态或清单',
    '记忆整理、文档编译、手动快照、查差异与回滚请直接在私聊用自然语言告诉 Agent。',
  ].join('\n');
}

export class OVCompileSnapshotClient {
  constructor(ovConfigPath, {
    connection = null,
    fetch = globalThis.fetch,
    timeoutMs = 30_000,
    pollIntervalMs = 1_000,
    // Keep default inline wait under the 35s MCP server call timeout used by
    // pi / Codex / OpenCode runtimes; slower tasks return pending + pre_oid + task_id.
    compileTimeoutMs = 25_000,
    restoreTimeoutMs = 25_000,
    sleep = delay,
    clock = () => Date.now(),
  } = {}) {
    this.ovConfigPath = ovConfigPath;
    this.connection = connection;
    this.fetch = fetch;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.compileTimeoutMs = compileTimeoutMs;
    this.restoreTimeoutMs = restoreTimeoutMs;
    this.sleep = sleep;
    this.clock = clock;
    this.activeWrite = null;
    this.pendingTask = null;
    this._cachedAllowedUser = undefined;
  }

  conn() {
    if (!this.connection) {
      this.connection = new OVConnection(readOVConfig(this.ovConfigPath), {
        fetch: this.fetch,
        timeoutMs: this.timeoutMs,
      });
    }
    return this.connection;
  }

  allowedUser() {
    if (this.connection?.user) return trimmed(this.connection.user) || null;
    if (this._cachedAllowedUser !== undefined) return this._cachedAllowedUser;
    if (!this.ovConfigPath) {
      this._cachedAllowedUser = null;
      return null;
    }
    try {
      const cfg = readOVConfig(this.ovConfigPath);
      this._cachedAllowedUser = trimmed(cfg?.user ?? '') || null;
    } catch {
      this._cachedAllowedUser = null;
    }
    return this._cachedAllowedUser;
  }

  async checkPendingTaskGuard() {
    if (!this.pendingTask) return;
    if (this.clock() - this.pendingTask.startedAt > PENDING_TASK_GUARD_TTL_MS) {
      this.pendingTask = null;
      return;
    }
    const { taskId, operation } = this.pendingTask;
    try {
      const response = await this.conn().json(`/api/v1/tasks/${encodeURIComponent(taskId)}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      const status = trimmed(response?.result?.status).toLowerCase();
      if (TERMINAL_TASK_STATUSES.has(status)) {
        this.pendingTask = null;
        return;
      }
      throw adminError(
        'write_in_progress',
        `上一次后台记忆写任务（${operation}，任务 ID：${taskId}，状态：${status || 'running'}）仍在运行中，请等待完成或先查询任务进度后再试。`,
      );
    } catch (error) {
      if (error?.code === 'write_in_progress') throw error;
      if (error?.httpStatus === 404) {
        this.pendingTask = null;
        return;
      }
      throw adminError(
        'write_in_progress',
        `上一次后台记忆写任务（${operation}，任务 ID：${taskId}）状态尚无法确认，请稍后查询任务进度确认结束后再试。`,
      );
    }
  }

  async withWriteLock(operationName, fn) {
    if (this.activeWrite) {
      throw adminError(
        'write_in_progress',
        `已有记忆写操作（${this.activeWrite}）正在执行，请等待完成后再试。`,
      );
    }
    await this.checkPendingTaskGuard();
    this.activeWrite = operationName;
    try {
      return await fn();
    } finally {
      this.activeWrite = null;
    }
  }

  async hasSingleFile(fileUri) {
    const encoded = encodeURIComponent(fileUri);
    try {
      const response = await this.conn().json(`/api/v1/fs/stat?uri=${encoded}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      const meta = response?.result ?? {};
      return meta.isDir !== true && meta.is_dir !== true;
    } catch (error) {
      if (error?.httpStatus === 404) return false;
      throw mapOVError(error, '检查记忆文件失败');
    }
  }

  async scanRealFiles(dirUri, { nodeLimit = 1000, offset = 0 } = {}) {
    const encoded = encodeURIComponent(dirUri);
    const limit = Math.max(1, Number.isInteger(nodeLimit) ? nodeLimit : 1000);
    const start = Math.max(0, Number.isInteger(offset) ? offset : 0);
    const offsetParam = start > 0 ? `&offset=${start}` : '';
    const extract = (entries) => entries
      .filter((entry) => isRealMemoryFile(entry))
      .map((entry) => {
        const raw = trimmed(entry.uri ?? entry.rel_path ?? entry.path ?? entry.name ?? '');
        const prefix = `${dirUri.replace(/\/+$/, '')}/`;
        if (raw.startsWith(prefix)) return raw.slice(prefix.length);
        const marker = `/${dirUri.split('/').pop()}/`;
        const idx = raw.indexOf(marker);
        return idx >= 0 ? raw.slice(idx + marker.length) : raw;
      })
      .filter(Boolean)
      .sort();
    try {
      const response = await this.conn().json(
        `/api/v1/fs/tree?uri=${encoded}&level_limit=16&node_limit=${limit}${offsetParam}&include_abstract=false&output=original`,
        undefined,
        { timeoutMs: this.timeoutMs },
      );
      const entries = Array.isArray(response?.result) ? response.result : [];
      return { files: extract(entries), hasMore: Boolean(response?.has_more) };
    } catch (error) {
      if (error?.httpStatus === 404) return { files: [], hasMore: false };
      // Fallback to recursive ls if tree is unavailable on a server build.
      try {
        const response = await this.conn().json(
          `/api/v1/fs/ls?uri=${encoded}&recursive=true&node_limit=${limit}${offsetParam}`,
          undefined,
          { timeoutMs: this.timeoutMs },
        );
        const entries = Array.isArray(response?.result) ? response.result : [];
        return { files: extract(entries), hasMore: Boolean(response?.has_more) };
      } catch (lsError) {
        if (lsError?.httpStatus === 404) return { files: [], hasMore: false };
        throw mapOVError(lsError, '检查记忆目录失败');
      }
    }
  }

  async listRealFiles(dirUri, options = {}) {
    return (await this.scanRealFiles(dirUri, options)).files;
  }

  async hasMemoryFiles(dirUri) {
    // Fast probe: avoid fetching 1,000 nodes just to check non-empty on large dirs.
    const probe = await this.scanRealFiles(dirUri, { nodeLimit: 64 });
    if (probe.files.length > 0) return true;
    if (!probe.hasMore) return false;
    // Rare case: first 64 entries were nested subdirs or hidden meta files.
    const pageSize = 1000;
    for (let page = 0; page < 5; page += 1) {
      const offset = 64 + page * pageSize;
      const next = await this.scanRealFiles(dirUri, { nodeLimit: pageSize, offset });
      if (next.files.length > 0) return true;
      if (!next.hasMore) return false;
    }
    return false;
  }

  // Read-only inspection for `/ov memory [profile|entities|events|preferences]`.
  async inspectMemoryDirectory({ category = null, snapshotLimit = 5 } = {}) {
    const cleanCategory = trimmed(category).toLowerCase() || null;
    if (cleanCategory && !ALLOWED_MEMORY_TYPES.includes(cleanCategory)) {
      throw adminError(
        'invalid_input',
        `不支持的记忆子目录 "${cleanCategory}"，可选：${ALLOWED_MEMORY_TYPES.join('、')}。`,
      );
    }
    const types = cleanCategory ? [cleanCategory] : [...ALLOWED_MEMORY_TYPES];
    const perCategoryLimit = cleanCategory ? 50 : 15;

    const [categories, snapshotOutcome] = await Promise.all([
      Promise.all(types.map(async (type) => {
        if (type === 'profile') {
          const exists = await this.hasSingleFile(PROFILE_FILE_URI);
          const files = exists ? ['profile.md'] : [];
          return {
            name: 'profile',
            kind: 'file',
            uri: PROFILE_FILE_URI,
            count: files.length,
            files,
            truncated: false,
          };
        }
        const dirUri = `${MEMORIES_ROOT}/${type}`;
        const { files, hasMore } = await this.scanRealFiles(dirUri, { nodeLimit: 1000 });
        return {
          name: type,
          kind: 'dir',
          uri: dirUri,
          count: files.length,
          files,
          truncated: hasMore,
        };
      })),
      this.snapshotLog({ target: MEMORIES_ROOT, limit: snapshotLimit })
        .then((log) => ({ snapshots: log.data?.entries ?? [], snapshotNote: '' }))
        .catch(() => ({ snapshots: [], snapshotNote: '（最近快照暂不可用）' })),
    ]);

    const totalFiles = categories.reduce((sum, cat) => sum + cat.count, 0);
    const anyTruncated = categories.some((cat) => cat.truncated);
    const { snapshots, snapshotNote } = snapshotOutcome;

    const lines = [
      cleanCategory === 'profile'
        ? `长期记忆文件 ${PROFILE_FILE_URI}（${totalFiles ? '已存在' : '暂无'}）：`
        : cleanCategory
          ? (anyTruncated
            ? `长期记忆目录 ${MEMORIES_ROOT}/${cleanCategory}（至少 ${totalFiles} 个文件，已达单次扫描上限）：`
            : `长期记忆目录 ${MEMORIES_ROOT}/${cleanCategory}（共 ${totalFiles} 个文件）：`)
          : (anyTruncated
            ? `长期记忆目录 ${MEMORIES_ROOT}（至少 ${totalFiles} 个文件，部分目录已达单次扫描上限）：`
            : `长期记忆目录 ${MEMORIES_ROOT}（共 ${totalFiles} 个文件）：`),
    ];
    for (const cat of categories) {
      if (cat.kind === 'file') {
        lines.push(`\nprofile.md（单文件，${cat.count ? '已存在' : '暂无'}）`);
        lines.push(cat.count ? '  - profile.md' : '  （暂无）');
        continue;
      }
      lines.push(
        cat.truncated
          ? `\n${cat.name}/（${cat.count}+ 个文件，已达单次扫描上限）`
          : `\n${cat.name}/（${cat.count} 个文件）`,
      );
      if (!cat.files.length) {
        lines.push(cat.truncated ? '  （前 1000 个节点内未发现普通记忆文件，已达单次扫描上限）' : '  （空）');
      } else {
        for (const rel of cat.files.slice(0, perCategoryLimit)) {
          lines.push(`  - ${rel}`);
        }
        if (cat.truncated) {
          lines.push(`  …（已扫描 ${cat.count}+ 个文件，因目录较大未全量展开，仅展示前 ${perCategoryLimit} 项）`);
        } else if (cat.files.length > perCategoryLimit) {
          lines.push(`  …（共 ${cat.files.length} 个文件，可用 /ov memory ${cat.name} 查看更多）`);
        }
      }
    }

    lines.push('\n最近快照：');
    if (snapshotNote) {
      lines.push(`  ${snapshotNote}`);
    } else if (!snapshots.length) {
      lines.push('  （暂无快照记录）');
    } else {
      for (const entry of snapshots) {
        lines.push(`  ${formatCommitLine(entry)}`);
      }
    }
    lines.push('\n提示：记忆整理、打快照、查差异与回滚请直接在私聊用自然语言告诉 Agent。');

    return {
      text: lines.join('\n'),
      data: {
        root: MEMORIES_ROOT,
        category: cleanCategory,
        total_files: totalFiles,
        truncated: anyTruncated,
        categories,
        snapshots,
      },
    };
  }

  async latestBaselineOid(paths) {
    const params = new URLSearchParams({ limit: '1' });
    for (const p of paths) params.append('paths', p);
    try {
      const response = await this.conn().json(`/api/v1/snapshot/log?${params.toString()}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      const entries = Array.isArray(response?.result) ? response.result : [];
      return trimmed(entries[0]?.oid ?? entries[0]?.commit_oid ?? '');
    } catch {
      return '';
    }
  }

  async commitSnapshotPaths(paths, message) {
    try {
      const response = await this.conn().json('/api/v1/snapshot/commit', {
        message,
        paths,
      }, { timeoutMs: this.timeoutMs });
      return response?.result ?? {};
    } catch (error) {
      throw mapOVError(error, '创建快照失败');
    }
  }

  async pollTask(taskId, { timeoutMs, label, maxTransientErrors = 3 }) {
    const deadline = this.clock() + Math.max(0, timeoutMs);
    let lastTask = null;
    let transientErrors = 0;
    while (true) {
      let task;
      try {
        const response = await this.conn().json(`/api/v1/tasks/${encodeURIComponent(taskId)}`, undefined, {
          timeoutMs: this.timeoutMs,
        });
        task = response?.result ?? {};
        transientErrors = 0;
      } catch (error) {
        const mapped = mapOVError(error, `查询任务 ${taskId} 失败`);
        const retryable = mapped.code === 'openviking_unavailable' || mapped.code === 'openviking_busy';
        transientErrors += 1;
        if (retryable && transientErrors <= maxTransientErrors && this.clock() < deadline) {
          const waitMs = Math.min(this.pollIntervalMs, Math.max(0, deadline - this.clock()));
          if (waitMs > 0) await this.sleep(waitMs);
          continue;
        }
        throw mapped;
      }
      lastTask = task;
      const status = trimmed(task?.status).toLowerCase();
      if (TERMINAL_TASK_STATUSES.has(status)) {
        return { timedOut: false, task };
      }
      if (this.clock() >= deadline) {
        return { timedOut: true, task: lastTask, label };
      }
      const waitMs = Math.min(this.pollIntervalMs, Math.max(0, deadline - this.clock()));
      if (waitMs > 0) await this.sleep(waitMs);
    }
  }

  async compileMemory({ scope = 'default', target = null, instruction = '' } = {}) {
    const { targets, includesPreferences, scopeLabel } = resolveCompileTargets({
      scope,
      target,
      allowedUser: this.allowedUser(),
    });
    const cleanInstruction = trimmed(instruction);

    return this.withWriteLock('compile', async () => {
      const totalDeadline = this.clock() + this.compileTimeoutMs;

      // 1. Discover existing non-empty directories.
      const nonEmptyDirs = [];
      for (const dir of targets) {
        if (await this.hasMemoryFiles(dir)) nonEmptyDirs.push(dir);
      }
      if (nonEmptyDirs.length === 0) {
        return {
          text: `目标记忆目录（${scopeLabel}）为空，无需整理。`,
          data: {
            skipped: true,
            reason: 'empty',
            targets: [],
            excludes_preferences: !includesPreferences,
          },
        };
      }

      // 2. Fail-closed pre-compile snapshot across all targeted dirs.
      const preLabel = `Pre-compile backup (${scopeLabel})`;
      let preResult;
      try {
        preResult = await this.commitSnapshotPaths(nonEmptyDirs, preLabel);
      } catch (error) {
        if (error?.code === 'openviking_busy') throw error;
        throw adminError(
          'pre_snapshot_failed',
          `前置快照创建失败，已中止记忆整理（记忆库未作任何改动）：${error.message}`,
        );
      }

      let preOid = trimmed(preResult?.commit_oid ?? preResult?.oid ?? '');
      const preNoop = preResult?.result === 'noop';
      if (!preOid && preNoop) {
        preOid = await this.latestBaselineOid(nonEmptyDirs);
      }
      if (!preOid) {
        throw adminError(
          'pre_snapshot_failed',
          '前置快照未返回有效回滚基线 ID，已中止记忆整理（记忆库未作任何改动）。',
        );
      }

      // 3. Compile each non-empty directory sequentially under a shared total deadline.
      const perDir = [];
      const taskIds = [];
      let totalAdds = 0;
      let totalUpdates = 0;
      let totalDeletes = 0;

      for (let i = 0; i < nonEmptyDirs.length; i += 1) {
        const dir = nonEmptyDirs[i];
        const remainingMs = totalDeadline - this.clock();
        if (remainingMs <= 0) {
          const remainingDirs = nonEmptyDirs.slice(i);
          return {
            text: [
              '记忆整理总等待时间已耗尽，后续目录尚未提交，也尚未创建整理后快照。',
              `已完成目录：${perDir.map((d) => d.dir).join('、') || '（无）'}`,
              `未提交目录：${remainingDirs.join('、')}`,
              `整理前基线快照：${shortOid(preOid)}（${preOid}）`,
            ].join('\n'),
            data: {
              pending: true,
              task_id: taskIds[taskIds.length - 1] ?? null,
              task_ids: taskIds,
              pre_oid: preOid,
              targets: nonEmptyDirs,
              completed_dirs: perDir.map((d) => d.dir),
              remaining_dirs: remainingDirs,
              excludes_preferences: !includesPreferences,
            },
          };
        }

        let created;
        try {
          const payload = {
            to: dir,
            skill: 'memory',
            ...(cleanInstruction ? { instruction: cleanInstruction } : {}),
          };
          const response = await this.conn().json('/api/v1/compile', payload, {
            timeoutMs: this.timeoutMs,
          });
          created = response?.result ?? {};
        } catch (error) {
          const mapped = mapOVError(error, `提交记忆整理任务失败（${dir}）`);
          throw adminError(
            mapped.code ?? 'compile_failed',
            `记忆整理在 ${dir} 阶段失败：${mapped.message}\n整理前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请直接让我回滚到该快照。`,
            { pre_oid: preOid },
          );
        }

        const taskId = trimmed(created?.task_id ?? '');
        if (!taskId) {
          throw adminError(
            'compile_failed',
            `记忆整理未返回任务 ID（${dir}）。整理前基线快照：${preOid}`,
            { pre_oid: preOid },
          );
        }
        taskIds.push(taskId);

        let polled;
        try {
          polled = await this.pollTask(taskId, {
            timeoutMs: Math.max(0, totalDeadline - this.clock()),
            label: `compile:${dir}`,
          });
        } catch (error) {
          throw adminError(
            error?.code ?? 'compile_failed',
            `记忆整理在 ${dir} 轮询进度失败：${error.message}\n整理前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请直接让我回滚到该快照。`,
            { pre_oid: preOid, task_id: taskId },
          );
        }
        if (polled.timedOut) {
          this.pendingTask = { operation: 'compile', taskId, startedAt: this.clock() };
          const remainingDirs = nonEmptyDirs.slice(i + 1);
          return {
            text: [
              '记忆整理仍在后台运行（超时未等待结束），在当前任务结束前已暂停新的记忆写操作。',
              `当前目录：${dir}`,
              `任务 ID：${taskId}（可让我帮你查询该任务进度）`,
              ...(remainingDirs.length ? [`尚未提交的后续目录：${remainingDirs.join('、')}（且尚未创建整理后快照）`] : ['尚未创建整理后快照']),
              `整理前基线快照：${shortOid(preOid)}（${preOid}）`,
            ].join('\n'),
            data: {
              pending: true,
              task_id: taskId,
              task_ids: taskIds,
              pre_oid: preOid,
              targets: nonEmptyDirs,
              completed_dirs: perDir.map((d) => d.dir),
              remaining_dirs: remainingDirs,
              excludes_preferences: !includesPreferences,
            },
          };
        }

        const task = polled.task;
        const status = trimmed(task?.status).toLowerCase();
        if (status !== 'completed') {
          const errText = trimmed(task?.error ?? task?.message ?? '') || `status=${status}`;
          throw adminError(
            'compile_failed',
            `记忆整理在 ${dir} 执行失败（${errText}）。\n整理前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请直接让我回滚到该快照。`,
            { pre_oid: preOid, task_id: taskId },
          );
        }

        const res = task?.result ?? {};
        const adds = Number(res.total_adds ?? (Array.isArray(res.adds) ? res.adds.length : 0)) || 0;
        const updates = Number(res.total_updates ?? (Array.isArray(res.updates) ? res.updates.length : 0)) || 0;
        const deletes = Number(res.total_deletes ?? (Array.isArray(res.deletes) ? res.deletes.length : 0)) || 0;
        totalAdds += adds;
        totalUpdates += updates;
        totalDeletes += deletes;
        perDir.push({
          dir,
          task_id: taskId,
          adds,
          updates,
          deletes,
          errors: Array.isArray(res.errors) ? res.errors : [],
        });
      }

      // 4. Post-compile snapshot.
      let postOid = '';
      let postWarning = '';
      try {
        const postResult = await this.commitSnapshotPaths(nonEmptyDirs, `Post-compile snapshot (${scopeLabel})`);
        postOid = trimmed(postResult?.commit_oid ?? postResult?.oid ?? '');
        if (!postOid && postResult?.result === 'noop') {
          postOid = await this.latestBaselineOid(nonEmptyDirs) || preOid;
        }
      } catch (error) {
        postWarning = `后置快照创建失败（${error.message}），但整理前快照 ${shortOid(preOid)} 仍可用于回滚。`;
      }

      const totalErrors = perDir.reduce((sum, item) => sum + (item.errors?.length ?? 0), 0);
      const lines = [
        `记忆整理已完成（目录：${nonEmptyDirs.join('、')}${includesPreferences ? '' : '；已排除 preferences/'}）。`,
        `变更汇总：新增 ${totalAdds}，更新 ${totalUpdates}，删除 ${totalDeletes}${totalErrors ? `，部分错误 ${totalErrors} 条` : ''}。`,
        `整理前快照：${shortOid(preOid)}（${preOid}${preNoop ? '，复用无变更基线' : ''}）`,
      ];
      if (postOid) lines.push(`整理后快照：${shortOid(postOid)}（${postOid}）`);
      if (totalErrors) {
        lines.push(`注意：后端整理返回了 ${totalErrors} 条局部错误，请核对整理结果或按需回滚到 ${shortOid(preOid)}。`);
      }
      if (postWarning) lines.push(`注意：${postWarning}`);
      if (postOid && postOid !== preOid) {
        lines.push(`如需查看变更或回滚，可直接让我对比 ${shortOid(preOid)}..${shortOid(postOid)} 或回滚到 ${shortOid(preOid)}。`);
      } else {
        lines.push(`如需回滚到整理前，可直接让我回滚到快照 ${shortOid(preOid)}（${preOid}）。`);
      }

      return {
        text: lines.join('\n'),
        data: {
          compiled: true,
          pre_oid: preOid,
          pre_noop: preNoop,
          post_oid: postOid || null,
          targets: nonEmptyDirs,
          excludes_preferences: !includesPreferences,
          total_adds: totalAdds,
          total_updates: totalUpdates,
          total_deletes: totalDeletes,
          total_errors: totalErrors,
          task_id: taskIds[taskIds.length - 1] ?? null,
          task_ids: taskIds,
          per_dir: perDir,
        },
      };
    });
  }

  async compileCapabilities() {
    try {
      const response = await this.conn().json('/api/v1/compile/capabilities', undefined, {
        timeoutMs: this.timeoutMs,
      });
      const caps = response?.result ?? {};
      const configured = Boolean(caps.configured);
      const canCreate = Boolean(caps.can_create);
      const reasonCode = trimmed(caps.reason_code ?? '');
      const docState = canCreate
        ? '已启用（可执行文档/资源编译整理）'
        : configured
          ? `已配置但当前凭据不可创建（${reasonCode || 'API_KEY_REQUIRED'}）`
          : '未启用（本地 OV 需使用 --with-bot 或配置 compile_api.base_url）';
      return {
        text: [
          'OpenViking 编译能力状态：',
          '- 记忆整理（mode=memory）：已内置可用',
          `- 文档/资源编译（mode=document）：${docState}`,
        ].join('\n'),
        data: { configured, can_create: canCreate, reason_code: reasonCode || null, memory_supported: true },
      };
    } catch (error) {
      throw mapOVError(error, '查询编译能力失败');
    }
  }

  async compileDocument({ from = [], target = '', skill = '', instruction = '' } = {}) {
    const allowedUser = this.allowedUser();
    const rawSources = (Array.isArray(from) ? from : [from])
      .map((item) => trimmed(item))
      .filter(Boolean);
    if (!rawSources.length) {
      throw adminError('invalid_input', '文档编译需要至少一个 from 源目录 URI。');
    }
    const sources = rawSources.map((item) => assertDocumentSourceUri(item, 'from', { allowedUser }).uri);
    const cleanSkill = trimmed(skill);
    if (!cleanSkill || cleanSkill === 'memory') {
      throw adminError('invalid_input', '文档编译需要指定有效的 skill（例如 Skill URI），不能为 memory。');
    }
    const { uri: targetUri } = assertDocumentTargetUri(target, 'target', { allowedUser });
    const cleanInstruction = trimmed(instruction);

    // 1. Capability probe before touching snapshots or submitting compile.
    const caps = await this.compileCapabilities();
    if (!caps.data.can_create) {
      const hint = !caps.data.configured
        ? '当前 OpenViking 实例未启用文档/资源编译（本地独立启动未挂接 --with-bot / compile_api.base_url），暂不支持文档整理；记忆整理（mode=memory）可直接使用。'
        : `当前实例文档编译暂不可用（${caps.data.reason_code || 'API_KEY_REQUIRED'}），需要有效的 API Key 认证。`;
      return {
        text: hint,
        data: {
          compiled: false,
          unsupported: true,
          mode: 'document',
          reason_code: caps.data.reason_code || 'NOT_CONFIGURED',
        },
      };
    }

    return this.withWriteLock('compile_document', async () => {
      // 2. Fail-closed pre-compile snapshot if target directory already has files.
      let preOid = '';
      let preNoop = false;
      const targetExists = await this.hasMemoryFiles(targetUri);
      if (targetExists) {
        let preResult;
        try {
          preResult = await this.commitSnapshotPaths([targetUri], `Pre-compile backup (document: ${targetUri})`);
        } catch (error) {
          if (error?.code === 'openviking_busy') throw error;
          throw adminError(
            'pre_snapshot_failed',
            `前置快照创建失败，已中止文档编译（目标目录未作任何改动）：${error.message}`,
          );
        }
        preOid = trimmed(preResult?.commit_oid ?? preResult?.oid ?? '');
        preNoop = preResult?.result === 'noop';
        if (!preOid && preNoop) preOid = await this.latestBaselineOid([targetUri]);
        if (!preOid) {
          throw adminError(
            'pre_snapshot_failed',
            '前置快照未返回有效回滚基线 ID，已中止文档编译（目标目录未作任何改动）。',
          );
        }
      }

      // 3. Submit document/resource compile task.
      let created;
      try {
        const payload = {
          from: sources,
          to: targetUri,
          skill: cleanSkill,
          ...(cleanInstruction ? { instruction: cleanInstruction } : {}),
        };
        const response = await this.conn().json('/api/v1/compile', payload, {
          timeoutMs: this.timeoutMs,
        });
        created = response?.result ?? {};
      } catch (error) {
        const mapped = mapOVError(error, `提交文档编译任务失败（${targetUri}）`);
        throw adminError(
          mapped.code ?? 'compile_failed',
          `文档编译提交失败：${mapped.message}${preOid ? `\n编译前基线快照：${shortOid(preOid)}（${preOid}）` : ''}`,
          { ...(preOid ? { pre_oid: preOid } : {}) },
        );
      }

      const taskId = trimmed(created?.task_id ?? '');
      if (!taskId) {
        throw adminError('compile_failed', `文档编译未返回任务 ID（${targetUri}）。`);
      }

      const polled = await this.pollTask(taskId, {
        timeoutMs: this.compileTimeoutMs,
        label: `compile_document:${targetUri}`,
      });
      if (polled.timedOut) {
        this.pendingTask = { operation: 'compile_document', taskId, startedAt: this.clock() };
        return {
          text: [
            '文档编译仍在后台运行（超时未等待结束），在当前任务结束前已暂停新的记忆写操作。',
            `源目录：${sources.join('、')}`,
            `目标目录：${targetUri}`,
            `任务 ID：${taskId}（可让我帮你查询该任务进度）`,
            ...(preOid ? [`编译前基线快照：${shortOid(preOid)}（${preOid}）`] : []),
          ].join('\n'),
          data: {
            pending: true,
            mode: 'document',
            task_id: taskId,
            from: sources,
            target: targetUri,
            pre_oid: preOid || null,
          },
        };
      }

      const task = polled.task;
      const status = trimmed(task?.status).toLowerCase();
      if (status !== 'completed') {
        const errText = trimmed(task?.error ?? task?.message ?? '') || `status=${status}`;
        throw adminError(
          'compile_failed',
          `文档编译执行失败（${errText}）。${preOid ? `\n编译前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请直接让我回滚 ${targetUri} 到该快照。` : ''}`,
          { task_id: taskId, ...(preOid ? { pre_oid: preOid } : {}) },
        );
      }

      // 4. Post-compile snapshot on target directory.
      let postOid = '';
      let postWarning = '';
      try {
        const postResult = await this.commitSnapshotPaths([targetUri], `Post-compile snapshot (document: ${targetUri})`);
        postOid = trimmed(postResult?.commit_oid ?? postResult?.oid ?? '');
        if (!postOid && postResult?.result === 'noop') {
          postOid = await this.latestBaselineOid([targetUri]) || preOid;
        }
      } catch (error) {
        postWarning = `后置快照创建失败（${error.message}）${preOid ? `，但编译前快照 ${shortOid(preOid)} 仍可用于回滚` : ''}。`;
      }

      const lines = [
        `文档编译已完成。`,
        `源目录：${sources.join('、')}`,
        `目标目录：${targetUri}`,
        `Skill：${cleanSkill}`,
        ...(preOid ? [`编译前快照：${shortOid(preOid)}（${preOid}${preNoop ? '，复用无变更基线' : ''}）`] : ['编译前快照：无（新建目标目录）']),
        ...(postOid ? [`编译后快照：${shortOid(postOid)}（${postOid}）`] : []),
        ...(postWarning ? [`注意：${postWarning}`] : []),
        ...(preOid ? [`如需回滚到编译前，可直接让我回滚 ${targetUri} 到快照 ${shortOid(preOid)}（${preOid}）。`] : []),
      ];
      return {
        text: lines.join('\n'),
        data: {
          compiled: true,
          mode: 'document',
          from: sources,
          target: targetUri,
          skill: cleanSkill,
          task_id: taskId,
          pre_oid: preOid || null,
          post_oid: postOid || null,
        },
      };
    });
  }

  async snapshotCommit({ target = MEMORIES_ROOT, message = '' } = {}) {
    const { uri } = assertSnapshotUri(target || MEMORIES_ROOT, 'target', { allowedUser: this.allowedUser() });
    const note = trimmed(message) || 'Manual memory snapshot';
    return this.withWriteLock('snapshot_commit', async () => {
      const result = await this.commitSnapshotPaths([uri], note);
      const oid = trimmed(result?.commit_oid ?? result?.new_commit_oid ?? result?.oid ?? '');
      const noop = result?.result === 'noop';
      const changed = Array.isArray(result?.changed)
        ? result.changed.length
        : (typeof result?.changed === 'number' && Number.isFinite(result.changed) ? result.changed : 0);
      const text = noop
        ? `目录 ${uri} 相对上次快照无变更（noop），当前基线快照：${oid ? `${shortOid(oid)}（${oid}）` : '（无）'}。`
        : `快照已创建：${shortOid(oid)}（${oid}）\n目录：${uri}\n变动文件数：${changed}\n备注：${note}`;
      return {
        text,
        data: {
          stored: !noop,
          noop,
          commit_oid: oid || null,
          target: uri,
          changed,
        },
      };
    });
  }

  async snapshotLog({ target = MEMORIES_ROOT, limit = 10 } = {}) {
    const { uri } = assertSnapshotUri(target || MEMORIES_ROOT, 'target', { allowedUser: this.allowedUser() });
    const clamped = Math.max(1, Math.min(50, Number.isInteger(limit) ? limit : 10));
    const params = new URLSearchParams({ limit: String(clamped) });
    params.append('paths', uri);
    let entries;
    try {
      const response = await this.conn().json(`/api/v1/snapshot/log?${params.toString()}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      entries = Array.isArray(response?.result) ? response.result : [];
    } catch (error) {
      if (error?.httpStatus === 404) {
        return { text: `目录 ${uri} 暂无快照记录。`, data: { entries: [], total: 0, target: uri } };
      }
      throw mapOVError(error, '查询快照历史失败');
    }
    if (!entries.length) {
      return { text: `目录 ${uri} 暂无快照记录。`, data: { entries: [], total: 0, target: uri } };
    }
    const lines = [`最近 ${entries.length} 条记忆快照（${uri}）：`, ...entries.map(formatCommitLine)];
    return {
      text: lines.join('\n'),
      data: { entries, total: entries.length, target: uri },
    };
  }

  async snapshotDiff({ fromSnapshot = null, toSnapshot = null, path = null, target = MEMORIES_ROOT } = {}) {
    const allowedUser = this.allowedUser();
    let fromRef = trimmed(fromSnapshot);
    let toRef = trimmed(toSnapshot);
    const fileUri = trimmed(path);
    const { uri: dirUri } = assertSnapshotUri(target || MEMORIES_ROOT, 'target', { allowedUser });

    if (fromRef && !SNAPSHOT_REF_RE.test(fromRef)) {
      throw adminError('invalid_input', 'from_snapshot 格式不合法。');
    }
    if (toRef && !SNAPSHOT_REF_RE.test(toRef)) {
      throw adminError('invalid_input', 'to_snapshot 格式不合法。');
    }

    // If neither ref is specified, diff the two latest snapshots.
    if (!fromRef && !toRef) {
      const log = await this.snapshotLog({ target: dirUri, limit: 2 });
      const commits = log.data.entries;
      if (commits.length < 2) {
        return {
          text: `目录 ${dirUri} 快照不足 2 条，无法自动对比。请先创建快照或指定快照 ID。`,
          data: { changes: [], total: 0 },
        };
      }
      toRef = trimmed(commits[0]?.oid ?? commits[0]?.commit_oid ?? '');
      fromRef = trimmed(commits[1]?.oid ?? commits[1]?.commit_oid ?? '');
    } else if (fromRef && !toRef) {
      toRef = 'main';
    }

    if (fileUri) {
      const { uri: checkedFile } = assertSnapshotUri(fileUri, 'path', { allowedUser });
      const params = new URLSearchParams({ path: checkedFile, to: toRef });
      if (fromRef) params.set('from', fromRef);
      let result;
      try {
        const response = await this.conn().json(`/api/v1/snapshot/diff?${params.toString()}`, undefined, {
          timeoutMs: this.timeoutMs,
        });
        result = response?.result ?? {};
      } catch (error) {
        throw mapOVError(error, '查询单文件差异失败');
      }
      const diffText = String(result?.diff_text ?? result?.diff ?? result?.unified_diff ?? result?.patch ?? '');
      if (!diffText.trim()) {
        return {
          text: `文件 ${checkedFile} 在 ${shortOid(fromRef || '空')}..${shortOid(toRef)} 之间无差异。`,
          data: { path: checkedFile, from: fromRef || null, to: toRef, empty: true },
        };
      }
      const clipped = diffText.length > DIFF_MAX_CHARS
        ? `${diffText.slice(0, DIFF_MAX_CHARS)}\n…（差异过长，已截断）`
        : diffText;
      return {
        text: `文件差异（${checkedFile}，${shortOid(fromRef || '空')} -> ${shortOid(toRef)}）：\n\`\`\`diff\n${clipped}\n\`\`\``,
        data: { path: checkedFile, from: fromRef || null, to: toRef, diff: clipped },
      };
    }

    const params = new URLSearchParams({ to: toRef, limit: '100' });
    params.append('paths', dirUri);
    if (fromRef) params.set('from', fromRef);
    let result;
    try {
      const response = await this.conn().json(`/api/v1/snapshot/diff-paths?${params.toString()}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      result = response?.result ?? {};
    } catch (error) {
      throw mapOVError(error, '查询快照变更文件列表失败');
    }
    const changes = Array.isArray(result?.changes) ? result.changes : [];
    if (!changes.length) {
      return {
        text: `快照 ${shortOid(fromRef || '空')} -> ${shortOid(toRef)} 在 ${dirUri} 下无文件变更。`,
        data: { from: fromRef || null, to: toRef, changes: [], total: 0 },
      };
    }
    const lines = [
      `快照变更清单（${shortOid(fromRef || '空')} -> ${shortOid(toRef)}，共 ${result.total ?? changes.length} 个文件）：`,
      ...changes.slice(0, LIST_MAX_FILES).map((item) => {
        const status = trimmed(item?.status ?? item?.change_type ?? item?.kind ?? 'M');
        return `- [${status}] ${item?.uri ?? item?.path ?? ''}`;
      }),
    ];
    if (changes.length > LIST_MAX_FILES) {
      lines.push(`…（仅展示前 ${LIST_MAX_FILES} 项）`);
    }
    return {
      text: lines.join('\n'),
      data: { from: fromRef || null, to: toRef, changes, total: result.total ?? changes.length },
    };
  }

  async snapshotRestore({ snapshotId, target = MEMORIES_ROOT, confirm = false, message = '' } = {}) {
    const cleanId = trimmed(snapshotId);
    if (!cleanId || !SNAPSHOT_REF_RE.test(cleanId)) {
      throw adminError('invalid_input', 'snapshot_id 必填且必须为合法的快照 ID。');
    }
    const { uri: projectDir } = assertSnapshotUri(target || MEMORIES_ROOT, 'target', { allowedUser: this.allowedUser() });
    const cleanMessage = trimmed(message) || `Restore ${projectDir} to ${shortOid(cleanId)}`;

    // Step 1: Dry-run preview (plain text, no writes).
    if (confirm !== true) {
      let plan;
      try {
        const response = await this.conn().json('/api/v1/snapshot/restore', {
          project_dir: projectDir,
          source_commit: cleanId,
          dry_run: true,
        }, { timeoutMs: this.timeoutMs });
        plan = response?.result ?? {};
      } catch (error) {
        throw mapOVError(error, '回滚预览失败');
      }

      const toWrite = extractRestorePaths(
        plan.diff?.to_write ?? plan.to_write ?? plan.written_paths ?? plan.write_paths ?? plan.diff?.writes ?? plan.writes,
      );
      const toDelete = extractRestorePaths(
        plan.diff?.to_delete ?? plan.to_delete ?? plan.deleted_paths ?? plan.delete_paths ?? plan.diff?.deletes ?? plan.deletes,
      );
      const unchanged = plan.result === 'noop' || (!toWrite.length && !toDelete.length);
      if (unchanged) {
        return {
          text: `回滚预览：目录 ${projectDir} 当前内容与快照 ${shortOid(cleanId)} 一致，无需变更。`,
          data: {
            dry_run: true,
            noop: true,
            snapshot_id: cleanId,
            target: projectDir,
            to_write: [],
            to_delete: [],
          },
        };
      }
      const lines = [
        `回滚预览（尚未执行任何写入）：`,
        `目标目录：${projectDir}`,
        `目标快照：${shortOid(cleanId)}（${cleanId}）`,
        `将恢复/覆盖 ${toWrite.length} 个文件，删除 ${toDelete.length} 个文件。`,
      ];
      if (toWrite.length) {
        lines.push('将恢复/覆盖：', ...formatPathList(toWrite));
      }
      if (toDelete.length) {
        lines.push('将删除：', ...formatPathList(toDelete));
      }
      lines.push('请回复“确认”继续执行回滚。');
      return {
        text: lines.join('\n'),
        data: {
          dry_run: true,
          snapshot_id: cleanId,
          target: projectDir,
          to_write: toWrite,
          to_delete: toDelete,
        },
      };
    }

    // Step 2: Confirmed restore + wait for background reindex task.
    return this.withWriteLock('snapshot_restore', async () => {
      let applied;
      try {
        const response = await this.conn().json('/api/v1/snapshot/restore', {
          project_dir: projectDir,
          source_commit: cleanId,
          dry_run: false,
          message: cleanMessage,
        }, { timeoutMs: this.timeoutMs });
        applied = response?.result ?? {};
      } catch (error) {
        if (error?.ovCode === 'RESTORE_WRITEBACK_PARTIAL') {
          const details = error.ovDetails ?? {};
          const failedWrites = extractRestorePaths(details.failed_writes);
          const failedDeletes = extractRestorePaths(details.failed_deletes);
          const reindexTaskId = trimmed(details.task_id ?? '');
          const commitOid = trimmed(details.new_commit_oid ?? details.commit_oid ?? '');
          const lines = [
            '快照回滚部分失败（RESTORE_WRITEBACK_PARTIAL）：Git 快照指针已前移，但部分文件回写失败。',
            ...(commitOid ? [`前移后的提交快照：${shortOid(commitOid)}（${commitOid}，可用于排查或回滚）`] : []),
            ...(failedWrites.length ? [`回写失败文件（${failedWrites.length}）：`, ...formatPathList(failedWrites)] : []),
            ...(failedDeletes.length ? [`删除失败文件（${failedDeletes.length}）：`, ...formatPathList(failedDeletes)] : []),
            ...(reindexTaskId ? [`后台重索引任务 ID：${reindexTaskId}（可让我帮你查询任务进度）`] : []),
          ];
          return {
            text: lines.join('\n'),
            data: {
              restored: false,
              partial: true,
              snapshot_id: cleanId,
              target: projectDir,
              commit_oid: commitOid || null,
              failed_writes: failedWrites,
              failed_deletes: failedDeletes,
              task_id: reindexTaskId || null,
            },
          };
        }
        throw mapOVError(error, '执行快照回滚失败');
      }

      const newOid = trimmed(applied?.new_commit_oid ?? applied?.commit_oid ?? applied?.oid ?? '');
      const written = extractRestorePaths(applied?.written_paths);
      const deleted = extractRestorePaths(applied?.deleted_paths);
      const reindexTaskId = trimmed(applied?.task_id ?? applied?.reindex_task_id ?? '');

      if (applied?.result === 'noop') {
        return {
          text: `目录 ${projectDir} 当前已与快照 ${shortOid(cleanId)} 一致，无需回滚。`,
          data: {
            restored: false,
            noop: true,
            snapshot_id: cleanId,
            target: projectDir,
            commit_oid: newOid || null,
          },
        };
      }

      let reindexState = 'not_needed';
      let reindexNote = '无需重建检索索引。';
      if (reindexTaskId) {
        const polled = await this.pollTask(reindexTaskId, {
          timeoutMs: this.restoreTimeoutMs,
          label: 'snapshot_restore_reindex',
        });
        if (polled.timedOut) {
          reindexState = 'pending';
          reindexNote = `文件已回滚，但后台检索重索引仍在运行（任务 ID：${reindexTaskId}，可让我帮你查询任务进度）。`;
        } else {
          const status = trimmed(polled.task?.status).toLowerCase();
          if (status === 'completed') {
            reindexState = 'completed';
            reindexNote = '文件与向量检索索引均已恢复完成，现在即可立即搜索旧记忆。';
          } else {
            reindexState = 'failed';
            const errText = trimmed(polled.task?.error ?? '') || `status=${status}`;
            reindexNote = `文件已回滚，但后台检索重索引失败（${errText}，任务 ID：${reindexTaskId}）。`;
          }
        }
      }

      const lines = [
        `已回滚目录 ${projectDir} 到快照 ${shortOid(cleanId)}（${cleanId}）。`,
        `恢复/覆盖 ${written.length} 个文件，删除 ${deleted.length} 个文件。`,
        ...(newOid ? [`本次前向回滚快照：${shortOid(newOid)}（${newOid}，可再次回滚以撤销本次操作）`] : []),
        reindexNote,
      ];
      return {
        text: lines.join('\n'),
        data: {
          restored: true,
          confirmed: true,
          snapshot_id: cleanId,
          target: projectDir,
          commit_oid: newOid || null,
          written_count: written.length,
          deleted_count: deleted.length,
          task_id: reindexTaskId || null,
          reindex_status: reindexState,
        },
      };
    });
  }

  async taskStatus({ taskId } = {}) {
    const cleanId = trimmed(taskId);
    if (!cleanId || !TASK_ID_RE.test(cleanId)) {
      throw adminError('invalid_input', 'task_id 必填且格式必须合法。');
    }
    let task;
    try {
      const response = await this.conn().json(`/api/v1/tasks/${encodeURIComponent(cleanId)}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      task = response?.result ?? {};
    } catch (error) {
      throw mapOVError(error, `查询任务 ${cleanId} 失败`);
    }
    const status = trimmed(task?.status) || 'unknown';
    const stage = trimmed(task?.stage ?? '');
    const taskType = trimmed(task?.task_type ?? '');
    const errText = trimmed(task?.error ?? '');
    const lines = [
      `任务 ${cleanId} 状态：${status}${stage ? `（阶段：${stage}）` : ''}${taskType ? ` [${taskType}]` : ''}`,
    ];
    if (errText) lines.push(`错误：${errText}`);
    return {
      text: lines.join('\n'),
      data: { task_id: cleanId, status, stage: stage || null, task_type: taskType || null, task },
    };
  }
}
