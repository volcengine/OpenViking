// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertPrivateDirectory, preparePrivateDirectory } from './private-temp.mjs';
import { readWorkspaceFile } from './workspace-file.mjs';

export const MAX_RETAINED_FILES = 20;

const REPORT_BYTES = 20 * 1024 ** 2;
const INSTANCE_BYTES = 1024 ** 3;
const RETAIN_MS = 30 * 86_400_000;
const ARTIFACT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

export class TaskArtifacts {
  constructor({ db, dataDir, now }) {
    Object.assign(this, { db, directory: dataDir ? path.join(dataDir, 'task-artifacts') : null, now });
    db.exec(`
      CREATE TABLE IF NOT EXISTS task_artifacts (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        round INTEGER NOT NULL,
        report_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        retained_at_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS task_artifacts_task ON task_artifacts(task_id);
    `);
  }

  // The caller holds the report transaction while staging and indexing. This
  // serializes the quota check and keeps cleanup from seeing in-flight copies.
  stage(workdir, paths, staged) {
    let total = 0;
    const files = paths.map((relative) => {
      const file = readWorkspaceFile(relative, workdir, REPORT_BYTES);
      total += file.bytes.length;
      if (total > REPORT_BYTES) throw new Error('Retained files may total at most 20 MiB per report');
      return file;
    });
    const { stored } = this.db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS stored FROM task_artifacts').get();
    if (stored + total > INSTANCE_BYTES) throw new Error('Task artifact storage is full; wait for expired copies to be cleaned up');
    const directory = preparePrivateDirectory(this.directory);
    for (const { name, bytes } of files) {
      const id = randomUUID();
      const fd = fs.openSync(path.join(directory, id), 'wx', 0o600);
      staged.push({ id, name, size: bytes.length });
      try {
        fs.writeFileSync(fd, bytes, { flush: true });
      } finally {
        fs.closeSync(fd);
      }
    }
  }

  index(staged, { id: taskId, round }, reportId, time) {
    const insert = this.db.prepare(`INSERT INTO task_artifacts
      (id, task_id, round, report_id, name, size_bytes, retained_at_ms, expires_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const { id, name, size } of staged) insert.run(id, taskId, round, reportId, name, size, time, time + RETAIN_MS);
  }

  discard(staged) {
    for (const { id } of staged) {
      try { fs.unlinkSync(path.join(this.directory, id)); } catch { /* The sweep reclaims any orphan. */ }
    }
  }

  list(taskId, rounds, { limit, cursor }) {
    const rows = this.db.prepare(`SELECT rowid AS position, * FROM task_artifacts
      WHERE task_id = ? AND round IN (SELECT value FROM json_each(?)) AND expires_at_ms > ?
      AND (? IS NULL OR rowid < ?) ORDER BY rowid DESC LIMIT ?`)
      .all(taskId, JSON.stringify(rounds), this.now(), cursor, cursor, limit + 1);
    const page = rows.slice(0, limit);
    return { artifacts: page.map(({ position, ...artifact }) => artifact),
      next_cursor: rows.length > limit ? page.at(-1).position : null };
  }

  get(id) {
    if (!ARTIFACT_ID.test(id)) return null;
    return this.db.prepare('SELECT * FROM task_artifacts WHERE id = ? AND expires_at_ms > ?').get(id, this.now()) ?? null;
  }

  read({ id, name, size_bytes: size }) {
    try {
      assertPrivateDirectory(this.directory);
      const file = readWorkspaceFile(id, this.directory, size);
      if (file.name === id && file.bytes.length === size) return { name, bytes: file.bytes };
    } catch { /* A missing or unreadable copy is unavailable. */ }
    return null;
  }

  restore(workdir, { name, bytes }, protect) {
    const directory = fs.mkdtempSync(path.join(workdir, 'artifact-'));
    let removeProtection;
    try {
      removeProtection = protect();
      fs.writeFileSync(path.join(directory, name), bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      removeProtection?.();
      throw error;
    }
    return `${path.basename(directory)}/${name}`;
  }

  // Called inside the sweep transaction, which shares the report write lock.
  sweep() {
    if (!this.directory) return;
    const now = this.now();
    const remove = this.db.prepare('DELETE FROM task_artifacts WHERE id = ?');
    const lookup = this.db.prepare('SELECT expires_at_ms FROM task_artifacts WHERE id = ?');
    let entries;
    try {
      assertPrivateDirectory(this.directory);
      entries = fs.readdirSync(this.directory, { withFileTypes: true });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      entries = [];
    }
    // Keep an expired copy on the index (and on the quota) if deletion fails.
    const remaining = new Set(entries.map(({ name }) => name));
    let failure = null;
    for (const entry of entries) {
      if (entry.isDirectory() || !ARTIFACT_ID.test(entry.name)) continue;
      const artifact = lookup.get(entry.name);
      if (artifact?.expires_at_ms > now) continue;
      try {
        fs.unlinkSync(path.join(this.directory, entry.name));
      } catch (error) {
        if (error.code !== 'ENOENT') {
          failure ??= error;
          continue;
        }
      }
      remaining.delete(entry.name);
    }
    for (const { id } of this.db.prepare('SELECT id FROM task_artifacts WHERE expires_at_ms <= ?').all(now)) {
      if (!remaining.has(id)) remove.run(id);
    }
    return failure;
  }
}
