// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// OpenViking memory consolidation (/compile) and git-style snapshot (/snapshot)
// orchestration shared by the owner-P2P slash commands and the owner-P2P
// `openviking_memory_admin` MCP tool.
//
// Guardrails:
// 1. Default compile scope strictly excludes `preferences/`: it targets only
//    existing non-empty subdirectories in OV_MEMORY_TYPES (`profile`, `entities`,
//    `events`), never passing the bare `viking://~/memories` root to OV compile.
//    `preferences/` is only compiled when explicitly requested.
// 2. Pre-compile snapshot is fail-closed: if the target directories are empty,
//    compile is skipped; if pre-compile snapshot fails or yields no valid
//    baseline commit OID (even on `noop`), compile aborts without modifying
//    any memory files.
// 3. Single-flight write lock prevents concurrent compile / restore writes in
//    the same instance, and AGFS path-lock conflicts (HTTP 409 / RESOURCE_BUSY)
//    are translated to a friendly retry hint without leaking raw diagnostics.
// 4. Snapshot restore is two-step by default (dry_run preview -> explicit
//    confirm), always scopes `project_dir` under `viking://~/memories`, waits
//    for the background `snapshot_restore_reindex` task before returning, and
//    surfaces `RESTORE_WRITEBACK_PARTIAL` transparently.

import { setTimeout as delay } from 'node:timers/promises';
import { OVConnection, OVUnavailableError, readOVConfig } from './ov-connection.mjs';
import { OV_MEMORY_TYPES } from './ov-session-context.mjs';
import { normalizeOVUri, reservedTarget } from './ov-tools.mjs';

export const MEMORIES_ROOT = 'viking://~/memories';
export const DEFAULT_COMPILE_MEMORY_TYPES = OV_MEMORY_TYPES;
export const ALLOWED_MEMORY_TYPES = Object.freeze([...OV_MEMORY_TYPES, 'preferences']);

const TERMINAL_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled']);
const SNAPSHOT_REF_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const TASK_ID_RE = /^[A-Za-z0-9:._-]{1,128}$/;
const IGNORED_META_FILES = new Set(['.abstract.md', '.overview.md', '.meta.json', '.ovgitignore']);

const DIFF_MAX_CHARS = 12_000;
const LIST_MAX_FILES = 60;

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

// Validate that `uri` stays strictly inside the instance's memories namespace.
// Returns the normalized URI and its relative subpath under `memories` ('' for root).
export function assertMemoryUri(uri, label = 'target') {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  const match = /^viking:\/\/(?:~|user\/[^/]+)\/memories(?:\/(.*))?$/.exec(normalized);
  if (!match) {
    throw adminError('invalid_input', `${label} 必须位于记忆目录（viking://~/memories）下。`);
  }
  return { uri: normalized, subpath: match[1] ?? '' };
}

// Validate that `uri` is a writable private resource target for document compile
// (under viking://~/resources, never touching reserved daemon/memory/skill/session trees).
export function assertDocumentTargetUri(uri, label = 'target') {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  const match = /^viking:\/\/(?:~|user\/[^/]+)\/resources\/(.+)$/.exec(normalized);
  if (!match || reservedTarget(normalized, { replaces: true })) {
    throw adminError('invalid_input', `${label} 必须位于私有资源目录（viking://~/resources/<目录>）下，且不能指向系统保留目录。`);
  }
  return { uri: normalized, subpath: match[1] };
}

// Validate snapshot target URI: allows private memories or private non-reserved resources.
export function assertSnapshotUri(uri, label = 'target') {
  const normalized = normalizeOVUri(uri).replace(/\/+$/, '');
  if (/^viking:\/\/(?:~|user\/[^/]+)\/memories(?:\/.*)?$/.test(normalized)) {
    return { uri: normalized, kind: 'memory' };
  }
  if (/^viking:\/\/(?:~|user\/[^/]+)\/resources(?:\/.*)?$/.test(normalized) && !reservedTarget(normalized)) {
    return { uri: normalized, kind: 'resource' };
  }
  throw adminError('invalid_input', `${label} 必须位于记忆目录（viking://~/memories）或私有资源目录（viking://~/resources）下。`);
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
  const oid = trimmed(entry?.oid ?? entry?.commit_oid ?? '');
  const message = trimmed(entry?.message ?? '').split(/\r?\n/, 1)[0] || '(无备注)';
  const rawTime = entry?.committed_at ?? entry?.timestamp ?? entry?.time ?? entry?.committer?.time ?? entry?.author?.time ?? '';
  const timeText = typeof rawTime === 'number' && Number.isFinite(rawTime)
    ? new Date(rawTime > 1e12 ? rawTime : rawTime * 1000).toISOString().slice(0, 19).replace('T', ' ') + 'Z'
    : trimmed(String(rawTime));
  return `- ${shortOid(oid)}${oid && oid !== shortOid(oid) ? ` (${oid})` : ''}${timeText ? ` | ${timeText}` : ''} | ${message}`;
}

function formatPathList(items, limit = LIST_MAX_FILES) {
  const list = Array.isArray(items) ? items.filter(Boolean) : [];
  if (!list.length) return [];
  const shown = list.slice(0, limit).map((item) => `  - ${item}`);
  if (list.length > limit) shown.push(`  …（共 ${list.length} 项，已截断）`);
  return shown;
}

export function resolveCompileTargets({ scope = 'default', target = null } = {}) {
  const cleanTarget = trimmed(target);
  const cleanScope = trimmed(scope).toLowerCase() || 'default';

  if (cleanTarget) {
    const { uri, subpath } = assertMemoryUri(cleanTarget, 'target');
    // Never pass bare memories root directly to OV compile: expand to default
    // memory types so preferences/ is never scanned implicitly.
    if (!subpath) {
      const rootPrefix = uri;
      return {
        targets: DEFAULT_COMPILE_MEMORY_TYPES.map((type) => `${rootPrefix}/${type}`),
        includesPreferences: false,
        scopeLabel: DEFAULT_COMPILE_MEMORY_TYPES.join('/'),
      };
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
  if (!ALLOWED_MEMORY_TYPES.includes(cleanScope)) {
    throw adminError(
      'invalid_input',
      `不支持的整理范围 "${cleanScope}"，可选：default、${ALLOWED_MEMORY_TYPES.join('、')}。`,
    );
  }
  return {
    targets: [`${MEMORIES_ROOT}/${cleanScope}`],
    includesPreferences: cleanScope === 'preferences',
    scopeLabel: cleanScope,
  };
}

// Parse `/compile ...` command arguments deterministically.
export function parseCompileCommandArgs(arg = '') {
  const raw = trimmed(arg);
  if (!raw) return { subcommand: 'compile', scope: 'default', target: null, instruction: '' };
  const tokens = raw.split(/\s+/);
  const head = tokens[0].toLowerCase();
  const rest = raw.slice(tokens[0].length).trim();

  if (head === 'help' || head === '-h' || head === '--help') {
    return { subcommand: 'help' };
  }
  if (head === 'status') {
    if (!rest) throw adminError('invalid_input', '用法：/compile status <任务ID>');
    const taskId = rest.split(/\s+/)[0];
    return { subcommand: 'status', taskId };
  }
  if (head === 'capabilities' || head === 'caps') {
    return { subcommand: 'capabilities' };
  }
  if (head === 'run' || head === 'doc' || head === 'document') {
    const parts = rest ? rest.split(/\s+/) : [];
    const from = [];
    let target = '';
    let skill = '';
    const instrParts = [];
    for (let i = 0; i < parts.length; i += 1) {
      const tok = parts[i];
      if (tok === '--from' && parts[i + 1]) {
        from.push(parts[++i]);
      } else if (tok === '--to' && parts[i + 1]) {
        target = parts[++i];
      } else if (tok === '--skill' && parts[i + 1]) {
        skill = parts[++i];
      } else if ((tok === '--instruction' || tok === '--reason') && parts[i + 1]) {
        instrParts.push(...parts.slice(i + 1));
        break;
      } else if (tok.startsWith('--')) {
        throw adminError('invalid_input', `未知参数 ${tok}。用法：/compile run --from <源URI> --to <目标URI> --skill <Skill URI> [--instruction <说明>]`);
      } else {
        instrParts.push(tok);
      }
    }
    if (!from.length || !target || !skill) {
      throw adminError('invalid_input', '用法：/compile run --from <源URI> [--from <源URI2>] --to <目标URI> --skill <Skill URI> [--instruction <说明>]');
    }
    return { subcommand: 'document', from, target, skill, instruction: instrParts.join(' ').trim() };
  }
  if (head === 'memory') {
    if (!rest) return { subcommand: 'compile', scope: 'default', target: null, instruction: '' };
    const subTokens = rest.split(/\s+/);
    const second = subTokens[0];
    const secondLower = second.toLowerCase();
    const afterSecond = rest.slice(second.length).trim();
    if (ALLOWED_MEMORY_TYPES.includes(secondLower)) {
      return { subcommand: 'compile', scope: secondLower, target: null, instruction: afterSecond };
    }
    if (second.startsWith('viking://')) {
      return { subcommand: 'compile', scope: 'default', target: second, instruction: afterSecond };
    }
    return { subcommand: 'compile', scope: 'default', target: null, instruction: rest };
  }
  if (ALLOWED_MEMORY_TYPES.includes(head)) {
    return { subcommand: 'compile', scope: head, target: null, instruction: rest };
  }
  if (tokens[0].startsWith('viking://')) {
    return { subcommand: 'compile', scope: 'default', target: tokens[0], instruction: rest };
  }
  return { subcommand: 'compile', scope: 'default', target: null, instruction: raw };
}

// Parse `/snapshot ...` command arguments deterministically.
export function parseSnapshotCommandArgs(arg = '') {
  const raw = trimmed(arg);
  if (!raw) return { subcommand: 'log', target: MEMORIES_ROOT, limit: 10 };
  const tokens = raw.split(/\s+/);
  const head = tokens[0].toLowerCase();
  const rest = raw.slice(tokens[0].length).trim();

  if (head === 'help' || head === '-h' || head === '--help') {
    return { subcommand: 'help' };
  }
  if (head === 'log') {
    let target = MEMORIES_ROOT;
    let limit = 10;
    for (const token of rest ? rest.split(/\s+/) : []) {
      if (token.startsWith('viking://')) target = token;
      else if (/^\d+$/.test(token)) limit = Math.max(1, Math.min(50, Number(token)));
    }
    return { subcommand: 'log', target, limit };
  }
  if (head === 'commit') {
    let target = MEMORIES_ROOT;
    let message = rest;
    if (rest.startsWith('viking://')) {
      const first = rest.split(/\s+/)[0];
      target = first;
      message = rest.slice(first.length).trim();
    }
    return { subcommand: 'commit', target, message };
  }
  if (head === 'diff') {
    const parts = rest ? rest.split(/\s+/) : [];
    let fromSnapshot = null;
    let toSnapshot = null;
    let filePath = null;
    for (const part of parts) {
      if (part.startsWith('viking://')) {
        filePath = part;
      } else if (!fromSnapshot) {
        fromSnapshot = part;
      } else if (!toSnapshot) {
        toSnapshot = part;
      }
    }
    return { subcommand: 'diff', fromSnapshot, toSnapshot, path: filePath, target: MEMORIES_ROOT };
  }
  if (head === 'restore') {
    const parts = rest ? rest.split(/\s+/) : [];
    let confirm = false;
    let snapshotId = null;
    let target = MEMORIES_ROOT;
    for (const part of parts) {
      if (part === '--confirm' || part === 'confirm') confirm = true;
      else if (part.startsWith('viking://')) target = part;
      else if (!snapshotId) snapshotId = part;
    }
    if (!snapshotId) {
      throw adminError('invalid_input', '用法：/snapshot restore <快照ID> [目录URI] [--confirm]');
    }
    return { subcommand: 'restore', snapshotId, target, confirm };
  }
  throw adminError(
    'invalid_input',
    `未知子命令 "${tokens[0]}"。可用：/snapshot log、/snapshot commit [说明]、/snapshot diff [快照A] [快照B] [文件URI]、/snapshot restore <快照ID> [--confirm]。`,
  );
}

export function compileHelpText() {
  return [
    '/compile 用法（仅限 owner 私聊）：',
    '- /compile [整理要求] — 整理默认记忆目录（profile/entities/events，默认排除 preferences），自动打前后快照',
    '- /compile memory [profile|entities|events|preferences] [整理要求] — 整理指定记忆目录（仅显式指定 preferences 时才整理偏好）',
    '- /compile run --from <源URI> --to <目标URI> --skill <Skill URI> [--instruction <说明>] — 文档/资源编译整理（需服务端开启外部 Compile Runtime 或本地 --with-bot）',
    '- /compile capabilities — 查看当前实例是否已启用文档/资源编译能力',
    '- /compile status <任务ID> — 查询整理或重索引任务进度',
  ].join('\n');
}

export function snapshotHelpText() {
  return [
    '/snapshot 用法（仅限 owner 私聊）：',
    '- /snapshot 或 /snapshot log [条数] — 查看最近记忆快照历史',
    '- /snapshot commit [说明] — 手动为记忆库打一个快照',
    '- /snapshot diff [快照A] [快照B] [文件URI] — 查看两次快照变更的文件清单或单文件正文差异',
    '- /snapshot restore <快照ID> [--confirm] — 不带 --confirm 先预览影响清单；确认后加 --confirm 执行回滚并等待索引同步',
  ].join('\n');
}

export class OVCompileSnapshotClient {
  constructor(ovConfigPath, {
    connection = null,
    fetch = globalThis.fetch,
    timeoutMs = 30_000,
    pollIntervalMs = 1_000,
    compileTimeoutMs = 240_000,
    restoreTimeoutMs = 120_000,
    sleep = delay,
  } = {}) {
    this.ovConfigPath = ovConfigPath;
    this.connection = connection;
    this.fetch = fetch;
    this.timeoutMs = timeoutMs;
    this.pollIntervalMs = pollIntervalMs;
    this.compileTimeoutMs = compileTimeoutMs;
    this.restoreTimeoutMs = restoreTimeoutMs;
    this.sleep = sleep;
    this.activeWrite = null;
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

  async withWriteLock(operationName, fn) {
    if (this.activeWrite) {
      throw adminError(
        'write_in_progress',
        `已有记忆写操作（${this.activeWrite}）正在执行，请等待完成后再试。`,
      );
    }
    this.activeWrite = operationName;
    try {
      return await fn();
    } finally {
      this.activeWrite = null;
    }
  }

  async hasMemoryFiles(dirUri) {
    const encoded = encodeURIComponent(dirUri);
    try {
      const response = await this.conn().json(`/api/v1/fs/tree?uri=${encoded}`, undefined, {
        timeoutMs: this.timeoutMs,
      });
      const entries = Array.isArray(response?.result) ? response.result : [];
      return entries.some((entry) => isRealMemoryFile(entry));
    } catch (error) {
      if (error?.httpStatus === 404) return false;
      // Fallback to recursive ls if tree is unavailable on a server build.
      try {
        const response = await this.conn().json(`/api/v1/fs/ls?uri=${encoded}&recursive=true`, undefined, {
          timeoutMs: this.timeoutMs,
        });
        const entries = Array.isArray(response?.result) ? response.result : [];
        return entries.some((entry) => isRealMemoryFile(entry));
      } catch (lsError) {
        if (lsError?.httpStatus === 404) return false;
        throw mapOVError(lsError, '检查记忆目录失败');
      }
    }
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

  async pollTask(taskId, { timeoutMs, label }) {
    const deadline = Date.now() + timeoutMs;
    let lastTask = null;
    while (true) {
      let task;
      try {
        const response = await this.conn().json(`/api/v1/tasks/${encodeURIComponent(taskId)}`, undefined, {
          timeoutMs: this.timeoutMs,
        });
        task = response?.result ?? {};
      } catch (error) {
        throw mapOVError(error, `查询任务 ${taskId} 失败`);
      }
      lastTask = task;
      const status = trimmed(task?.status).toLowerCase();
      if (TERMINAL_TASK_STATUSES.has(status)) {
        return { timedOut: false, task };
      }
      if (Date.now() >= deadline) {
        return { timedOut: true, task: lastTask, label };
      }
      await this.sleep(this.pollIntervalMs);
    }
  }

  async compileMemory({ scope = 'default', target = null, instruction = '' } = {}) {
    const { targets, includesPreferences, scopeLabel } = resolveCompileTargets({ scope, target });
    const cleanInstruction = trimmed(instruction);

    return this.withWriteLock('compile', async () => {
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

      // 3. Compile each non-empty directory sequentially (never passing bare memories root).
      const perDir = [];
      const taskIds = [];
      let totalAdds = 0;
      let totalUpdates = 0;
      let totalDeletes = 0;

      for (const dir of nonEmptyDirs) {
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
            `记忆整理在 ${dir} 阶段失败：${mapped.message}\n整理前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请执行 /snapshot restore ${preOid}`,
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

        const polled = await this.pollTask(taskId, {
          timeoutMs: this.compileTimeoutMs,
          label: `compile:${dir}`,
        });
        if (polled.timedOut) {
          return {
            text: [
              `记忆整理仍在后台运行（超时未等待结束）。`,
              `目录：${dir}`,
              `任务 ID：${taskId}（可用 /compile status ${taskId} 查询进度）`,
              `整理前基线快照：${shortOid(preOid)}（${preOid}）`,
            ].join('\n'),
            data: {
              pending: true,
              task_id: taskId,
              task_ids: taskIds,
              pre_oid: preOid,
              targets: nonEmptyDirs,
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
            `记忆整理在 ${dir} 执行失败（${errText}）。\n整理前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请执行 /snapshot restore ${preOid}`,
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

      const lines = [
        `记忆整理已完成（目录：${nonEmptyDirs.join('、')}${includesPreferences ? '' : '；已排除 preferences/'}）。`,
        `变更汇总：新增 ${totalAdds}，更新 ${totalUpdates}，删除 ${totalDeletes}。`,
        `整理前快照：${shortOid(preOid)}（${preOid}${preNoop ? '，复用无变更基线' : ''}）`,
      ];
      if (postOid) lines.push(`整理后快照：${shortOid(postOid)}（${postOid}）`);
      if (postWarning) lines.push(`注意：${postWarning}`);
      if (postOid && postOid !== preOid) {
        lines.push(`查看变更：/snapshot diff ${preOid} ${postOid}`);
      }
      lines.push(`如需回滚到整理前：/snapshot restore ${preOid}`);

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
    const sources = (Array.isArray(from) ? from : [from])
      .map((item) => trimmed(item))
      .filter(Boolean)
      .map((item) => normalizeOVUri(item).replace(/\/+$/, ''));
    if (!sources.length) {
      throw adminError('invalid_input', '文档编译需要至少一个 from 源目录 URI。');
    }
    const cleanSkill = trimmed(skill);
    if (!cleanSkill || cleanSkill === 'memory') {
      throw adminError('invalid_input', '文档编译需要指定有效的 skill（例如 Skill URI），不能为 memory。');
    }
    const { uri: targetUri } = assertDocumentTargetUri(target, 'target');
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
        return {
          text: [
            '文档编译仍在后台运行（超时未等待结束）。',
            `源目录：${sources.join('、')}`,
            `目标目录：${targetUri}`,
            `任务 ID：${taskId}（可用 /compile status ${taskId} 查询进度）`,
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
          `文档编译执行失败（${errText}）。${preOid ? `\n编译前基线快照：${shortOid(preOid)}（${preOid}），如需回滚请执行 /snapshot restore ${preOid} ${targetUri}` : ''}`,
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
        ...(preOid ? [`如需回滚到编译前：/snapshot restore ${preOid} ${targetUri}`] : []),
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
    const { uri } = assertSnapshotUri(target || MEMORIES_ROOT, 'target');
    const note = trimmed(message) || 'Manual memory snapshot';
    const result = await this.commitSnapshotPaths([uri], note);
    const oid = trimmed(result?.commit_oid ?? result?.oid ?? '');
    const noop = result?.result === 'noop';
    const changed = Array.isArray(result?.changed) ? result.changed.length : 0;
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
  }

  async snapshotLog({ target = MEMORIES_ROOT, limit = 10 } = {}) {
    const { uri } = assertSnapshotUri(target || MEMORIES_ROOT, 'target');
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
    let fromRef = trimmed(fromSnapshot);
    let toRef = trimmed(toSnapshot);
    const fileUri = trimmed(path);
    const { uri: dirUri } = assertSnapshotUri(target || MEMORIES_ROOT, 'target');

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
      const { uri: checkedFile } = assertSnapshotUri(fileUri, 'path');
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
      const diffText = String(result?.diff ?? result?.unified_diff ?? result?.patch ?? '');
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
    const { uri: projectDir } = assertSnapshotUri(target || MEMORIES_ROOT, 'target');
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

      const toWrite = plan.written_paths ?? plan.to_write ?? plan.write_paths ?? plan.writes ?? plan.diff?.writes ?? [];
      const toDelete = plan.deleted_paths ?? plan.to_delete ?? plan.delete_paths ?? plan.deletes ?? plan.diff?.deletes ?? [];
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
      lines.push(`请回复“确认”继续执行回滚，或运行：/snapshot restore ${cleanId}${projectDir !== MEMORIES_ROOT ? ` ${projectDir}` : ''} --confirm`);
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
          const failedWrites = Array.isArray(details.failed_writes) ? details.failed_writes : [];
          const failedDeletes = Array.isArray(details.failed_deletes) ? details.failed_deletes : [];
          const reindexTaskId = trimmed(details.task_id ?? '');
          const lines = [
            `快照回滚部分失败（RESTORE_WRITEBACK_PARTIAL）：Git 快照指针已前移，但部分文件回写失败。`,
            ...(failedWrites.length ? [`回写失败文件（${failedWrites.length}）：`, ...formatPathList(failedWrites)] : []),
            ...(failedDeletes.length ? [`删除失败文件（${failedDeletes.length}）：`, ...formatPathList(failedDeletes)] : []),
            ...(reindexTaskId ? [`后台重索引任务 ID：${reindexTaskId}（可用 /compile status ${reindexTaskId} 查询）`] : []),
          ];
          return {
            text: lines.join('\n'),
            data: {
              restored: false,
              partial: true,
              snapshot_id: cleanId,
              target: projectDir,
              failed_writes: failedWrites,
              failed_deletes: failedDeletes,
              task_id: reindexTaskId || null,
            },
          };
        }
        throw mapOVError(error, '执行快照回滚失败');
      }

      const newOid = trimmed(applied?.commit_oid ?? applied?.oid ?? '');
      const written = Array.isArray(applied?.written_paths) ? applied.written_paths : [];
      const deleted = Array.isArray(applied?.deleted_paths) ? applied.deleted_paths : [];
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
          reindexNote = `文件已回滚，但后台检索重索引仍在运行（任务 ID：${reindexTaskId}，可用 /compile status ${reindexTaskId} 查询）。`;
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
