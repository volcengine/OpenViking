// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Lightweight event-driven organizer for external knowledge resources that land
// in the instance's private inbox (`viking://~/resources/inbox`).
//
// Strictly scoped: ONLY inspects direct children of `viking://~/resources/inbox`
// and moves 3-5+ same-topic items into `viking://~/resources/<topic>/`.
// Never touches memories/, skills/, sessions/, peers/, emails/, meetings/,
// superagent/, or any directory outside `viking://~/resources/inbox`.

export const INBOX_ROOT_URI = 'viking://~/resources/inbox';
export const PRIVATE_RESOURCES_ROOT = 'viking://~/resources';
export const DEFAULT_MIN_CLUSTER_SIZE = 3;
export const DEFAULT_MAX_CLUSTER_SIZE = 5;

const FORBIDDEN_TOPICS = new Set([
  'inbox', 'memories', 'skills', 'sessions', 'peers',
  'superagent', 'emails', 'meetings', 'onboarding', '.', '..',
]);

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'about',
  'doc', 'docs', 'page', 'pages', 'file', 'files', 'note', 'notes',
  'md', 'html', 'htm', 'txt', 'pdf', 'http', 'https', 'www', 'com', 'org',
  'index', 'content', 'readme', 'untitled', 'item', 'resource', 'resources',
  '文档', '资料', '内容', '页面', '测试', '记录', '总结', '说明', '关于', '一个', '以及', '相关',
]);

const trimmed = (value) => (typeof value === 'string' ? value.trim() : '');

function leafName(uri) {
  return String(uri ?? '').replace(/\/+$/, '').split('/').filter(Boolean).pop() ?? '';
}

function canonicalUserResourcesPrefix(uri) {
  const match = /^(viking:\/\/(?:~|user\/[^/]+)\/resources)\/inbox(?:\/|$)/.exec(String(uri ?? ''));
  return match ? match[1] : PRIVATE_RESOURCES_ROOT;
}

export function isInboxChildUri(uri) {
  return /^viking:\/\/(?:~|user\/[^/]+)\/resources\/inbox\/[^/]+(?:\/)?$/.test(String(uri ?? '').trim());
}

export function sanitizeTopicSegment(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s/\\:?#%*"<>|=\u0000-\u001f\u007f]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned || FORBIDDEN_TOPICS.has(cleaned) || cleaned.startsWith('.')) return null;
  return cleaned;
}

function stripNotReadyPlaceholders(raw) {
  return String(raw ?? '').replace(/\[[^\]]*is\s+not\s+ready\]/gi, ' ').trim();
}

function splitStemExt(leaf) {
  const dot = leaf.lastIndexOf('.');
  if (dot > 0 && dot < leaf.length - 1 && leaf.length - dot <= 9) {
    return { stem: leaf.slice(0, dot), ext: leaf.slice(dot) };
  }
  return { stem: leaf, ext: '' };
}

export function resolveUniqueLeaf(leaf, existingNames) {
  if (!existingNames || !existingNames.has(leaf)) {
    existingNames?.add(leaf);
    return leaf;
  }
  const { stem, ext } = splitStemExt(leaf);
  for (let idx = 2; idx < 1000; idx += 1) {
    const candidate = `${stem}-${idx}${ext}`;
    if (!existingNames.has(candidate)) {
      existingNames.add(candidate);
      return candidate;
    }
  }
  const fallback = `${stem}-${Date.now()}${ext}`;
  existingNames.add(fallback);
  return fallback;
}

function isTargetExistsConflict(error) {
  const msg = String(error?.message ?? '');
  return /already\s+exists|target.*exists|destination.*exists|duplicate\s+(?:name|path|target|file|dir)/i.test(msg);
}

function isTransientLockConflict(error) {
  if (isTargetExistsConflict(error)) return false;
  const msg = String(error?.message ?? '');
  return error?.httpStatus === 409
    || error?.code === 'openviking_conflict'
    || /locked|\block\b|busy|in\s+use|semantic/i.test(msg);
}

function addHanNgrams(run, baseWeight, add) {
  const chars = [...run];
  if (chars.length <= 8) add(run, baseWeight);
  const maxN = Math.min(4, chars.length);
  for (let n = maxN; n >= 2; n -= 1) {
    // Slightly prefer longer shared Chinese stems (4-gram > 3-gram > 2-gram)
    const weight = baseWeight + (n - 2) * 0.25;
    for (let i = 0; i <= chars.length - n; i += 1) {
      add(chars.slice(i, i + n).join(''), weight);
    }
  }
}

// Extract ranked topic candidates for one inbox item from its tags, filename/dir
// prefix, and L0/L1 text. Higher weight favors explicit tags and title prefixes.
function extractTopicCandidates(item) {
  const scores = new Map();
  const add = (raw, weight) => {
    const key = sanitizeTopicSegment(raw);
    if (!key || key.length < 2 || STOP_WORDS.has(key) || /^\d+$/.test(key)) return;
    const prev = scores.get(key) ?? 0;
    if (weight > prev) scores.set(key, weight);
  };

  for (const tag of Array.isArray(item.tags) ? item.tags : []) {
    const value = String(tag ?? '').trim();
    const kv = /^(?:topic|category|project|tag)=(.+)$/i.exec(value);
    if (kv) {
      add(kv[1], 10);
    } else if (!value.includes('=')) {
      add(value, 10);
    }
  }

  const rawName = trimmed(item.name) || leafName(item.uri);
  const stem = rawName.replace(/\.[a-z0-9]{1,8}$/i, '');
  // Prefix before common delimiters (-, _, space, :, ：)
  const prefixMatch = /^([\p{Script=Han}A-Za-z0-9]{2,24})[\s_\-:：]/u.exec(stem);
  if (prefixMatch) add(prefixMatch[1], 8);

  // Tokens from name (with Chinese sliding n-grams for unseparated titles)
  const nameHanRuns = stem.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  for (const run of nameHanRuns) addHanNgrams(run, 5, add);
  const nameLatin = stem.match(/[A-Za-z][A-Za-z0-9]{1,23}/gu) ?? [];
  for (const token of nameLatin) add(token, 5);

  // Tokens from L0 abstract / L1 overview (stripping OV not-ready placeholders)
  const text = `${stripNotReadyPlaceholders(item.abstract)} ${stripNotReadyPlaceholders(item.overview)}`.slice(0, 1200);
  const textHanRuns = text.match(/[\p{Script=Han}]{2,}/gu) ?? [];
  for (const run of textHanRuns) addHanNgrams(run.slice(0, 12), 2, add);
  const textLatin = text.match(/[A-Za-z][A-Za-z0-9]{2,23}/gu) ?? [];
  for (const token of textLatin) add(token, 2);

  return scores;
}

/**
 * Group inbox items into topic clusters that reach `minClusterSize` (default 3),
 * or match an already-existing topic directory in `existingTopics`.
 * Returns an array of `{ topic, items }` sorted by strongest topic cohesion.
 * Items that do not belong to any 3+ cluster (or existing topic) stay in inbox.
 */
export function clusterInboxItems(
  items,
  { minClusterSize = DEFAULT_MIN_CLUSTER_SIZE, maxClusterSize = DEFAULT_MAX_CLUSTER_SIZE, existingTopics = null } = {},
) {
  const list = Array.isArray(items) ? items.filter((item) => item?.uri && isInboxChildUri(item.uri)) : [];
  const existing = existingTopics instanceof Set
    ? new Set([...existingTopics].map((t) => sanitizeTopicSegment(t)).filter(Boolean))
    : new Set();
  if (list.length === 0) return [];
  if (list.length < minClusterSize && existing.size === 0) return [];

  const itemCandidates = list.map((item) => ({ item, candidates: extractTopicCandidates(item) }));
  const clusters = [];
  const assigned = new Set();

  // Pass 1: form new topic clusters of size minClusterSize..maxClusterSize
  if (list.length >= minClusterSize) {
    while (true) {
      const topicBuckets = new Map();
      for (const entry of itemCandidates) {
        if (assigned.has(entry.item.uri)) continue;
        for (const [topic, weight] of entry.candidates.entries()) {
          let bucket = topicBuckets.get(topic);
          if (!bucket) {
            bucket = { topic, score: 0, entries: [] };
            topicBuckets.set(topic, bucket);
          }
          bucket.score += weight;
          bucket.entries.push({ entry, weight });
        }
      }

      let best = null;
      for (const bucket of topicBuckets.values()) {
        if (bucket.entries.length < minClusterSize) continue;
        if (
          !best
          || bucket.score > best.score
          || (bucket.score === best.score && bucket.entries.length > best.entries.length)
          || (bucket.score === best.score && bucket.entries.length === best.entries.length && bucket.topic.length > best.topic.length)
          || (bucket.score === best.score && bucket.entries.length === best.entries.length && bucket.topic.length === best.topic.length && bucket.topic < best.topic)
        ) {
          best = bucket;
        }
      }
      if (!best) break;

      const chosen = best.entries
        .sort((a, b) => b.weight - a.weight || String(a.entry.item.uri).localeCompare(String(b.entry.item.uri)))
        .slice(0, Math.max(minClusterSize, maxClusterSize))
        .map((x) => x.entry.item);

      for (const item of chosen) assigned.add(item.uri);
      clusters.push({ topic: best.topic, items: chosen });
      existing.add(best.topic);
    }
  }

  // Pass 2: fold any remaining items that match an already-existing topic
  // directory (including topics just formed above when > maxClusterSize items
  // shared a topic, so 1-2 leftovers do not stay stranded in inbox/).
  if (existing.size > 0) {
    const existingBuckets = new Map();
    for (const entry of itemCandidates) {
      if (assigned.has(entry.item.uri)) continue;
      let bestTopic = null;
      let bestWeight = 0;
      for (const [topic, weight] of entry.candidates.entries()) {
        if (!existing.has(topic)) continue;
        if (weight > bestWeight || (weight === bestWeight && (!bestTopic || topic < bestTopic))) {
          bestTopic = topic;
          bestWeight = weight;
        }
      }
      if (bestTopic && bestWeight >= 5) {
        assigned.add(entry.item.uri);
        const existingCluster = clusters.find((c) => c.topic === bestTopic);
        if (existingCluster) {
          existingCluster.items.push(entry.item);
        } else {
          let listForTopic = existingBuckets.get(bestTopic);
          if (!listForTopic) {
            listForTopic = [];
            existingBuckets.set(bestTopic, listForTopic);
          }
          listForTopic.push(entry.item);
        }
      }
    }
    for (const [topic, matchedItems] of existingBuckets.entries()) {
      clusters.push({ topic, items: matchedItems });
    }
  }

  return clusters;
}

function sameResourceUri(a, b) {
  const norm = (v) => String(v ?? '').trim().replace(/\/+$/, '').replace(/^viking:\/\/user\/[^/]+\//, 'viking://~/');
  return Boolean(norm(a)) && norm(a) === norm(b);
}

export class OVInboxOrganizer {
  constructor(ovClient, {
    minClusterSize = DEFAULT_MIN_CLUSTER_SIZE,
    maxClusterSize = DEFAULT_MAX_CLUSTER_SIZE,
    pollIntervalMs = 1500,
    pollTimeoutMs = 90_000,
    debounceMs = 400,
    mvRetryDelayMs = 2000,
    mvMaxRetries = 2,
    logger = null,
  } = {}) {
    this.ovClient = ovClient;
    this.minClusterSize = minClusterSize;
    this.maxClusterSize = maxClusterSize;
    this.pollIntervalMs = pollIntervalMs;
    this.pollTimeoutMs = pollTimeoutMs;
    this.debounceMs = debounceMs;
    this.mvRetryDelayMs = mvRetryDelayMs;
    this.mvMaxRetries = mvMaxRetries;
    this.logger = logger;
    this._running = false;
    this._pending = false;
    this._closed = false;
    this._timer = null;
    this._waitTimers = new Set();
  }

  close() {
    this._closed = true;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    for (const timer of this._waitTimers) clearTimeout(timer);
    this._waitTimers.clear();
  }

  // Triggered asynchronously after a resource lands in inbox/. Waits until the
  // ingestion task completes (so L0/L1 abstracts exist), then runs one serialized
  // inbox scan.
  notifyInboxIngest({ taskId = null } = {}) {
    if (this._closed) return;
    Promise.resolve()
      .then(async () => {
        if (taskId) await this._waitForTask(taskId);
        if (!this._closed) this.scheduleScan();
      })
      .catch((error) => {
        this.logger?.warn?.('ov_inbox_organizer_notify_failed', { taskId, error: String(error?.message ?? error) });
      });
  }

  async _waitForTask(taskId) {
    const deadline = Date.now() + this.pollTimeoutMs;
    while (!this._closed && Date.now() < deadline) {
      try {
        const res = await this.ovClient.taskStatus({ task_id: taskId });
        const status = String(res?.data?.status ?? '').toLowerCase();
        if (status === 'completed') return true;
        if (['failed', 'cancelled'].includes(status)) return false;
      } catch {
        return false;
      }
      await new Promise((resolve) => {
        const t = setTimeout(() => {
          this._waitTimers.delete(t);
          resolve();
        }, this.pollIntervalMs);
        t.unref?.();
        this._waitTimers.add(t);
      });
    }
    return false;
  }

  scheduleScan() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.scanAndOrganize().catch((error) => {
        this.logger?.warn?.('ov_inbox_organizer_scan_failed', { error: String(error?.message ?? error) });
      });
    }, this.debounceMs);
    this._timer.unref?.();
  }

  async scanAndOrganize() {
    if (this._running) {
      this._pending = true;
      return { skipped: true, reason: 'already_running' };
    }
    this._running = true;
    try {
      const result = await this._runOnce();
      return result;
    } finally {
      this._running = false;
      if (this._pending) {
        this._pending = false;
        this.scheduleScan();
      }
    }
  }

  async _busyUris() {
    const busy = new Set();
    for (const status of ['running', 'pending', 'cancelling']) {
      try {
        const listed = await this.ovClient.listTasks({ status, limit: 50 });
        for (const task of listed?.data?.tasks ?? []) {
          for (const candidate of [task?.resource_id, task?.result?.root_uri]) {
            if (typeof candidate === 'string' && candidate.startsWith('viking://')) {
              busy.add(candidate.replace(/\/+$/, ''));
            }
          }
        }
      } catch (error) {
        // Fail-closed: if we cannot verify active tasks, skip this organize pass
        // rather than moving an item that may still be ingesting.
        this.logger?.warn?.('ov_inbox_organizer_busy_check_failed', { status, error: String(error?.message ?? error) });
        return null;
      }
    }
    return busy;
  }

  async _listWatchesSafe() {
    try {
      const res = await this.ovClient.listWatches({ active_only: false });
      return Array.isArray(res?.data?.tasks) ? res.data.tasks : [];
    } catch {
      return [];
    }
  }

  async _listDirectoryNamesSafe(uri) {
    if (typeof this.ovClient.listDirectoryForOrganize !== 'function') return new Set();
    try {
      const rows = await this.ovClient.listDirectoryForOrganize(uri);
      const names = new Set();
      for (const row of rows ?? []) {
        const name = trimmed(row?.name) || leafName(row?.uri);
        if (name && !name.startsWith('.')) names.add(name);
      }
      return names;
    } catch {
      return new Set();
    }
  }

  async _listSubdirMapSafe(uri) {
    if (typeof this.ovClient.listDirectoryForOrganize !== 'function') return new Map();
    try {
      const rows = await this.ovClient.listDirectoryForOrganize(uri);
      const map = new Map();
      for (const row of rows ?? []) {
        if (!Boolean(row?.isDir ?? row?.is_dir)) continue;
        const name = trimmed(row?.name) || leafName(row?.uri);
        if (!name || name.startsWith('.')) continue;
        const norm = sanitizeTopicSegment(name);
        if (norm && !map.has(norm)) map.set(norm, name);
      }
      return map;
    } catch {
      return new Map();
    }
  }

  async _runOnce() {
    let listing;
    try {
      listing = await this.ovClient.listInboxForOrganize();
    } catch (error) {
      if (error?.code === 'openviking_not_found' || error?.httpStatus === 404) {
        return { skipped: true, reason: 'inbox_empty', moved: [] };
      }
      throw error;
    }

    const entries = (listing ?? []).filter((entry) => {
      const uri = trimmed(entry?.uri);
      const name = trimmed(entry?.name) || leafName(uri);
      return uri && name && !name.startsWith('.') && isInboxChildUri(uri);
    });

    if (entries.length === 0) {
      return { skipped: true, reason: 'below_threshold', count: 0, moved: [] };
    }

    const baseResourcesRoot = canonicalUserResourcesPrefix(entries[0].uri);
    const existingTopicMap = await this._listSubdirMapSafe(baseResourcesRoot);
    const existingTopics = new Set(existingTopicMap.keys());

    if (entries.length < this.minClusterSize && existingTopics.size === 0) {
      return { skipped: true, reason: 'below_threshold', count: entries.length, moved: [] };
    }

    const busy = await this._busyUris();
    if (busy === null) {
      return { skipped: true, reason: 'busy_check_unavailable', count: entries.length, moved: [] };
    }
    const eligible = entries.filter((entry) => {
      const norm = entry.uri.replace(/\/+$/, '');
      for (const b of busy) {
        if (sameResourceUri(norm, b) || norm.startsWith(`${b}/`) || b.startsWith(`${norm}/`)) return false;
      }
      return true;
    });

    if (eligible.length < this.minClusterSize && existingTopics.size === 0) {
      return { skipped: true, reason: 'items_busy', count: eligible.length, moved: [] };
    }

    const clusters = clusterInboxItems(eligible, {
      minClusterSize: this.minClusterSize,
      maxClusterSize: this.maxClusterSize,
      existingTopics,
    });
    if (!clusters.length) {
      return { skipped: true, reason: entries.length < this.minClusterSize ? 'below_threshold' : 'no_topic_cluster', count: eligible.length, moved: [] };
    }

    const watchesBefore = await this._listWatchesSafe();
    const moved = [];

    for (const cluster of clusters) {
      const baseResources = canonicalUserResourcesPrefix(cluster.items[0].uri);
      const targetDirName = existingTopicMap.get(cluster.topic) ?? cluster.topic;
      const categoryUri = `${baseResources}/${targetDirName}`;
      try {
        await this.ovClient.mkdir({ uri: categoryUri, description: `Auto-organized inbox topic: ${cluster.topic}` });
      } catch (error) {
        // Directory may already exist (409/400); continue to move into it.
        if (
          ![400, 409].includes(error?.httpStatus)
          && error?.code !== 'openviking_invalid_input'
          && error?.code !== 'openviking_conflict'
        ) {
          this.logger?.warn?.('ov_inbox_organizer_mkdir_warning', { categoryUri, error: String(error?.message ?? error) });
        }
      }

      const existingDestNames = await this._listDirectoryNamesSafe(categoryUri);

      for (const item of cluster.items) {
        const leaf = leafName(item.uri);
        const uniqueLeaf = resolveUniqueLeaf(leaf, existingDestNames);
        let destUri = `${categoryUri}/${uniqueLeaf}`;
        const matchingWatches = watchesBefore.filter((w) => sameResourceUri(w?.to_uri, item.uri));
        try {
          try {
            await this._mvWithRetry(item.uri, destUri);
          } catch (mvErr) {
            if (!isTargetExistsConflict(mvErr)) throw mvErr;
            const fallbackLeaf = resolveUniqueLeaf(leaf, existingDestNames);
            destUri = `${categoryUri}/${fallbackLeaf}`;
            await this._mvWithRetry(item.uri, destUri);
          }
          let watchSync = null;
          if (matchingWatches.length > 0) {
            watchSync = await this._ensureWatchesUpdated(matchingWatches, item.uri, destUri);
          }
          moved.push({ from: item.uri, to: destUri, topic: cluster.topic, ...(watchSync ? { watchSync } : {}) });
        } catch (error) {
          this.logger?.warn?.('ov_inbox_organizer_move_failed', {
            from: item.uri, to: destUri, error: String(error?.message ?? error),
          });
        }
      }
    }

    return { skipped: false, clusters: clusters.map((c) => ({ topic: c.topic, count: c.items.length })), moved };
  }

  async _mvWithRetry(fromUri, toUri) {
    let lastError;
    for (let attempt = 0; attempt <= this.mvMaxRetries; attempt += 1) {
      try {
        return await this.ovClient.mv({ from_uri: fromUri, to_uri: toUri });
      } catch (error) {
        lastError = error;
        if (!isTransientLockConflict(error) || attempt >= this.mvMaxRetries) throw error;
        await new Promise((resolve) => setTimeout(resolve, this.mvRetryDelayMs));
      }
    }
    throw lastError;
  }

  async _ensureWatchesUpdated(oldWatches, oldUri, newUri) {
    const current = await this._listWatchesSafe();
    let rewrittenByServer = 0;
    let recreated = 0;

    for (const oldWatch of oldWatches) {
      const updated = current.find((w) => w.task_id === oldWatch.task_id);
      if (updated && sameResourceUri(updated.to_uri, newUri)) {
        rewrittenByServer += 1;
        continue;
      }
      // Fallback for older OV servers that do not rewrite Watch targets on fs/mv:
      // create the new Watch at newUri FIRST (preserving all watch config from
      // processor_kwargs / top-level fields), and only delete the old Watch AFTER
      // creation succeeds so no Watch is lost.
      if (oldWatch.path && oldWatch.watch_interval > 0) {
        try {
          const pk = (oldWatch.processor_kwargs && typeof oldWatch.processor_kwargs === 'object')
            ? oldWatch.processor_kwargs
            : {};
          const extraArgs = {};
          for (const key of ['depth', 'max_pages', 'feishu_recursive', 'feishu_max_depth', 'feishu_max_nodes']) {
            if (pk[key] !== undefined) extraArgs[key] = pk[key];
          }
          const mergedArgs = {
            ...(oldWatch.args && typeof oldWatch.args === 'object' ? oldWatch.args : {}),
            ...(pk.args && typeof pk.args === 'object' ? pk.args : {}),
            ...extraArgs,
          };
          await this.ovClient.rebindWatchTarget({
            path: oldWatch.path,
            to: newUri,
            watch_interval: oldWatch.watch_interval,
            is_active: oldWatch.is_active !== false,
            reason: oldWatch.reason || '',
            instruction: oldWatch.instruction,
            tags: pk.tags ?? oldWatch.tags,
            tag_mode: pk.tag_mode ?? oldWatch.tag_mode,
            ignore_dirs: pk.ignore_dirs ?? oldWatch.ignore_dirs,
            include: pk.include ?? oldWatch.include,
            exclude: pk.exclude ?? oldWatch.exclude,
            preserve_structure: pk.preserve_structure ?? oldWatch.preserve_structure,
            ...(Object.keys(mergedArgs).length ? { args: mergedArgs } : {}),
          });
          await this.ovClient.deleteWatch({ task_id: oldWatch.task_id });
          recreated += 1;
        } catch (error) {
          this.logger?.warn?.('ov_inbox_organizer_watch_rebind_failed', {
            taskId: oldWatch.task_id, oldUri, newUri, error: String(error?.message ?? error),
          });
        }
      }
    }

    return { rewrittenByServer, recreated };
  }
}
