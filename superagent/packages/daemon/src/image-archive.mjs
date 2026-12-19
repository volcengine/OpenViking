// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ovOutage } from './ov-archive.mjs';
import { OVConnection, OVUnavailableError, readOVConfig } from './ov-connection.mjs';
import { preparePrivateDirectory } from './private-temp.mjs';
import { prunePrivateMedia } from './media-retention.mjs';

// The images people send in Feishu/Lark chats, kept in the owner's private
// OpenViking area when the instance has agents[].imageArchive on, so the agent
// can find one again by words or by another picture.
//
// The chat line itself stays as it is (`[image image_key=...]`, synced like
// any other line). Each image is queued here when its message is accepted and
// stored in the background, off the ingress path: downloaded through the
// Connector's `message.media` query and imported into
//   <root>/<connector instance>/<chat>/<YYYY-MM>/<message>-<n>/image.<ext>
// with OV's semantic processing, so OV writes a description of the picture as
// well as the image's vector. The chat in the path is what the tools filter
// image hits by (actions/service.mjs imageScope); who sent it, when and what
// the message said are kept here, never in OV. A recalled message's image is
// deleted from OV. Images already stored stay when the switch is turned off.

export const IMAGE_ARCHIVE_DIR = 'resources/images';
// Larger images are not stored (the add_resource bound).
export const IMAGE_MAX_BYTES = 20 * 1024 * 1024;
// At most this many images of one message are stored.
const MESSAGE_IMAGES = 20;
const CAPTION_CHARS = 1_000;
// Retries: a download (the Connector) a few times, an OpenViking that cannot
// be reached for about a day, backing off up to an hour.
const DOWNLOAD_ATTEMPTS = 3;
const OV_ATTEMPTS = 30;
const BACKOFF_MS = [30_000, 120_000, 600_000, 3_600_000];
const POLL_MS = 5_000;
const BATCH = 10;
const UPLOAD_TIMEOUT_MS = 120_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
// Downloaded copies of stored images (openviking_read) sit beside the
// Connector's own media, pruned with them.
const OV_MEDIA = /^ov-[a-f0-9]{24}(?:\.[A-Za-z0-9]+)?$/;

const IMAGE_KEY = /\[image image_key=(img_[A-Za-z0-9_-]{8,})\]/g;
const IMAGE_MESSAGE_TYPES = new Set(['image', 'post']);
export const IMAGE_TYPES = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.bmp': 'image/bmp',
});
const EXTENSIONS = Object.freeze({
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp', 'image/bmp': '.bmp',
});

export function imageArchiveRoot(user) {
  return user ? `viking://user/${user}/${IMAGE_ARCHIVE_DIR}` : `viking://~/${IMAGE_ARCHIVE_DIR}`;
}

// One path segment from a provider id: ids are kept readable, anything else
// becomes `_`, so a segment never adds a level or escapes the root.
const segment = (value) => String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 120) || '_';
const month = (atMs) => new Date(Number.isFinite(atMs) ? atMs : 0).toISOString().slice(0, 7);

export function imageFolder(root, { instance, chatId, atMs, messageId, ordinal }) {
  return `${root}/${segment(instance)}/${segment(chatId)}/${month(atMs)}/${segment(messageId)}-${ordinal}`;
}

// Where a viking:// uri sits in the archive: the instance and chat segments,
// and the image's folder; null outside it. Both spellings of the user's root.
// OV's own files (.abstract.md, .overview.md) are no level: a directory's
// overview names no image folder.
export function imageArchivePlace(uri) {
  const level = '\\/([^/.][^/]*)';
  const match = new RegExp(`^viking:\\/\\/(?:~|user\\/[^/]+)\\/resources\\/images(?:${level}(?:${level}(?:${level}(?:${level})?)?)?)?(?:\\/|$)`)
    .exec(String(uri ?? ''));
  if (!match) return null;
  const [whole, instance = null, chat = null, monthPart = null, leaf = null] = match;
  const folder = leaf ? whole.replace(/\/$/, '') : null;
  return { instance, chat, month: monthPart, folder };
}

export const isImageArchiveUri = (uri) => imageArchivePlace(uri) !== null;

// The chat segment a chat id is stored under, for comparing with a place.
export const chatSegment = (chatId) => segment(chatId);

export function imageMimeType(name) {
  return IMAGE_TYPES[path.extname(String(name ?? '')).toLowerCase()] ?? null;
}

// The images of one accepted message worth storing: Feishu/Lark image and
// rich-text (post) messages, by the image_key placeholders their text carries.
// Cards, stickers and files are left out.
export function imageKeysOf(event) {
  if (event?.source !== 'lark' || event.kind !== 'message.created' || !event.messageId || !event.chatId) return [];
  if (!IMAGE_MESSAGE_TYPES.has(event.messageType)) return [];
  return [...new Set([...String(event.content ?? '').matchAll(IMAGE_KEY)].map((match) => match[1]))].slice(0, MESSAGE_IMAGES);
}

// What the message said besides its images, kept with each of them.
function captionOf(event) {
  return String(event.content ?? '').replace(IMAGE_KEY, ' ').replace(/\s+/g, ' ').trim().slice(0, CAPTION_CHARS);
}

export function pruneOVMedia(tempDir, retentionMs, now = Date.now()) {
  return prunePrivateMedia(tempDir, 'media', OV_MEDIA, { retentionMs, now });
}

// Where openviking_read keeps a stored image it downloaded.
export function ovMediaPath(tempDir, uri, mimeType) {
  const directory = path.join(tempDir, 'media');
  for (const entry of [tempDir, directory]) preparePrivateDirectory(entry);
  const name = `ov-${createHash('sha256').update(String(uri)).digest('hex').slice(0, 24)}${EXTENSIONS[mimeType] ?? ''}`;
  return path.join(directory, name);
}

class Retry extends Error {
  constructor(reason, { download = false } = {}) {
    super(reason);
    this.download = download;
  }
}

export class ImageArchive {
  constructor({ dataDir, ovConfigPath = null, connection = null, connectors, logger, now = Date.now, pollMs = POLL_MS } = {}) {
    this.connection = connection;
    this.ovConfigPath = ovConfigPath;
    this.connectors = connectors;
    this.logger = logger;
    this.now = now;
    this.pollMs = pollMs;
    this.timer = null;
    this.running = null;
    this.stopped = false;
    this.closed = false;
    this.rootUri = null;
    // Its own private directory: an older dataDir may not be 0700.
    const directory = preparePrivateDirectory(path.join(dataDir, 'image-archive'));
    this.path = path.join(directory, 'images.sqlite3');
    const fd = fs.openSync(this.path, fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW, 0o600);
    fs.closeSync(fd);
    fs.chmodSync(this.path, 0o600);
    this.db = new DatabaseSync(this.path);
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS images (
        instance TEXT NOT NULL, message_id TEXT NOT NULL, image_key TEXT NOT NULL,
        ordinal INTEGER NOT NULL, chat_id TEXT NOT NULL, chat_type TEXT, thread_id TEXT,
        sender_id TEXT, sender_name TEXT, caption TEXT NOT NULL DEFAULT '', at_ms INTEGER NOT NULL,
        -- pending, stored, duplicate, skipped, failed, recalling, recalled
        status TEXT NOT NULL, reason TEXT, sha256 TEXT, folder TEXT, uri TEXT,
        attempts INTEGER NOT NULL DEFAULT 0, next_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL,
        PRIMARY KEY (instance, message_id, image_key)
      );
      CREATE INDEX IF NOT EXISTS images_due ON images(status, next_at_ms);
      CREATE INDEX IF NOT EXISTS images_folder ON images(folder);
      CREATE INDEX IF NOT EXISTS images_digest ON images(instance, chat_id, sha256);
    `);
  }

  conn() {
    this.connection ??= new OVConnection(readOVConfig(this.ovConfigPath), { timeoutMs: UPLOAD_TIMEOUT_MS });
    return this.connection;
  }

  // The archive root under the authenticated user, as search returns uris.
  async root() {
    if (this.rootUri) return this.rootUri;
    const user = await this.conn().authenticate();
    this.rootUri = imageArchiveRoot(user);
    return this.rootUri;
  }

  // An accepted event: a message's images are queued, a recall drops them.
  observe(event) {
    if (this.closed) return 0;
    try {
      if (event?.kind === 'message.recalled') return this.recall(event);
      return this.enqueue(event);
    } catch (error) {
      this.logger?.warn('image_archive_queue_failed', { error: error.message });
      return 0;
    }
  }

  enqueue(event) {
    const keys = imageKeysOf(event);
    if (!keys.length) return 0;
    const at = Number.isFinite(event.createTimeMs) && event.createTimeMs > 0 ? event.createTimeMs : this.now();
    const caption = captionOf(event);
    const insert = this.db.prepare(`INSERT OR IGNORE INTO images (instance, message_id, image_key, ordinal, chat_id, chat_type,
      thread_id, sender_id, sender_name, caption, at_ms, status, next_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`);
    let queued = 0;
    keys.forEach((key, index) => {
      queued += Number(insert.run(event.connectorInstance, event.messageId, key, index + 1, event.chatId, event.chatType ?? null,
        event.threadId ?? null, event.senderId ?? null, event.senderName ?? null, caption, at, this.now(), this.now()).changes);
    });
    if (queued) this.wake();
    return queued;
  }

  // A recalled message: what is still queued is dropped; a stored image is
  // deleted from OV by the queue, unless another message in that chat sent
  // the same picture and still points at it. A repeat (duplicate) is queued
  // too: it may be the last message pointing at the picture.
  recall(event) {
    const target = event.data?.target_message_id ?? event.parentId;
    if (event.source !== 'lark' || !target) return 0;
    const now = this.now();
    const rows = this.db.prepare('SELECT * FROM images WHERE instance = ? AND message_id = ?').all(event.connectorInstance, target);
    for (const row of rows) {
      if (['recalling', 'recalled'].includes(row.status)) continue;
      const next = ['stored', 'duplicate'].includes(row.status) ? 'recalling' : 'recalled';
      this.db.prepare(`UPDATE images SET status = ?, attempts = 0, next_at_ms = ?, updated_at_ms = ?
        WHERE instance = ? AND message_id = ? AND image_key = ?`).run(next, now, now, row.instance, row.message_id, row.image_key);
    }
    if (rows.length) this.wake();
    return rows.length;
  }

  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.wake(), this.pollMs);
    this.timer.unref?.();
    this.wake();
  }

  // No new row starts; the database closes once the row in progress is done.
  // What is left pending is picked up after the next start.
  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    const close = () => {
      if (this.closed) return;
      this.closed = true;
      this.db.close();
    };
    if (this.running) this.running.then(close, close);
    else close();
  }

  wake() {
    if (this.running || this.stopped || !this.timer) return this.running;
    this.running = this.drain().finally(() => { this.running = null; });
    return this.running;
  }

  // Due rows, oldest first, one at a time: an import is a few seconds of
  // upload and OV does the description in the background.
  async drain() {
    for (let done = 0; done < BATCH && !this.stopped; done += 1) {
      const row = this.db.prepare(`SELECT * FROM images WHERE status IN ('pending', 'recalling') AND next_at_ms <= ?
        ORDER BY next_at_ms, at_ms LIMIT 1`).get(this.now());
      if (!row) return;
      await (row.status === 'recalling' ? this.remove(row) : this.store(row));
    }
  }

  // Only while the row is as the queue took it: a recall that came in
  // meanwhile is not overwritten. Whether it was.
  update(row, fields) {
    const names = Object.keys(fields);
    return this.db.prepare(`UPDATE images SET ${names.map((name) => `${name} = ?`).join(', ')}, updated_at_ms = ?
      WHERE instance = ? AND message_id = ? AND image_key = ? AND status = ?`)
      .run(...names.map((name) => fields[name]), this.now(), row.instance, row.message_id, row.image_key, row.status).changes > 0;
  }

  // A failure retried later, or given up after its attempts.
  later(row, error) {
    const attempts = row.attempts + 1;
    const download = error instanceof Retry && error.download;
    const limit = download ? DOWNLOAD_ATTEMPTS : OV_ATTEMPTS;
    const removing = row.status === 'recalling';
    if (attempts >= limit) {
      this.update(row, { status: 'failed', reason: error.message.slice(0, 200), attempts });
      this.logger?.warn(removing ? 'image_archive_remove_failed' : 'image_archive_failed', { reason: error.message.slice(0, 200), attempts });
      return;
    }
    const delay = BACKOFF_MS[Math.min(attempts - 1, BACKOFF_MS.length - 1)];
    this.update(row, { attempts, next_at_ms: this.now() + delay, reason: error.message.slice(0, 200) });
  }

  async store(row) {
    try {
      let media;
      try {
        media = await this.connectors.invoke(row.instance, 'message.media', { message_id: row.message_id, key: row.image_key },
          DOWNLOAD_TIMEOUT_MS);
      } catch (error) {
        throw new Retry(`download failed: ${String(error?.message ?? error).slice(0, 120)}`, { download: true });
      }
      const item = media?.media?.[0];
      if (!item || item.kind !== 'image' || !String(item.mime_type ?? '').startsWith('image/')) {
        this.update(row, { status: 'skipped', reason: 'not an image' });
        return;
      }
      if (!(item.size > 0) || item.size > IMAGE_MAX_BYTES) {
        this.update(row, { status: 'skipped', reason: item.size > IMAGE_MAX_BYTES ? 'too large' : 'empty' });
        return;
      }
      const bytes = fs.readFileSync(item.path);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      // The same picture sent again in the same chat is kept once.
      const same = this.db.prepare(`SELECT folder, uri FROM images WHERE instance = ? AND chat_id = ? AND sha256 = ?
        AND status IN ('stored', 'duplicate') LIMIT 1`).get(row.instance, row.chat_id, sha256);
      if (same) {
        this.update(row, { status: 'duplicate', sha256, folder: same.folder, uri: same.uri, reason: null });
        return;
      }
      const root = await this.root();
      const folder = imageFolder(root, { instance: row.instance, chatId: row.chat_id, atMs: row.at_ms,
        messageId: row.message_id, ordinal: row.ordinal });
      const name = `image${EXTENSIONS[item.mime_type] ?? (path.extname(item.name || '') || '.png')}`;
      const upload = await this.conn().upload('/api/v1/resources/temp_upload',
        { data: bytes, name, type: item.mime_type }, { timeoutMs: UPLOAD_TIMEOUT_MS });
      await this.conn().json('/api/v1/resources', {
        temp_file_id: upload.result.temp_file_id, to: folder, source_name: name, wait: false,
        processing_mode: 'semantic_and_vectors',
      }, { timeoutMs: UPLOAD_TIMEOUT_MS });
      if (!this.update(row, { status: 'stored', sha256, folder, uri: `${folder}/${name}`, reason: null })) {
        // Recalled while it was being stored: deleted again.
        this.update({ ...row, status: 'recalled' }, { status: 'recalling', sha256, folder, uri: `${folder}/${name}`,
          attempts: 0, next_at_ms: this.now() });
        return;
      }
      this.logger?.info('image_archive_stored', { size: item.size });
    } catch (error) {
      if (error instanceof Retry || (error instanceof OVUnavailableError && ovOutage(error))) return this.later(row, error);
      this.update(row, { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) });
      this.logger?.warn('image_archive_failed', { reason: String(error?.message ?? error).slice(0, 200) });
    }
  }

  async remove(row) {
    try {
      const others = this.db.prepare(`SELECT COUNT(*) AS n FROM images WHERE folder = ? AND status IN ('stored', 'duplicate')
        AND NOT (instance = ? AND message_id = ? AND image_key = ?)`).get(row.folder, row.instance, row.message_id, row.image_key).n;
      if (row.folder && Number(others) === 0) {
        await this.conn().send(`/api/v1/fs?uri=${encodeURIComponent(row.folder)}&recursive=true`,
          { method: 'DELETE', headers: this.conn().headers }, UPLOAD_TIMEOUT_MS);
      }
      this.update(row, { status: 'recalled', reason: null });
    } catch (error) {
      if (error?.httpStatus === 404) return this.update(row, { status: 'recalled', reason: null });
      if (error instanceof OVUnavailableError && ovOutage(error)) return this.later(row, error);
      this.update(row, { status: 'failed', reason: String(error?.message ?? error).slice(0, 200) });
    }
  }

  // What is kept about the images in these folders, by folder: the first
  // message that sent each.
  describe(folders) {
    const found = new Map();
    const query = this.db.prepare(`SELECT * FROM images WHERE folder = ? AND status IN ('stored', 'duplicate')
      ORDER BY at_ms LIMIT 1`);
    for (const folder of new Set(folders)) {
      const row = query.get(folder);
      if (row) found.set(folder, row);
    }
    return found;
  }

  counts() {
    return Object.fromEntries(this.db.prepare('SELECT status, COUNT(*) AS n FROM images GROUP BY status').all()
      .map((row) => [row.status, Number(row.n)]));
  }
}
