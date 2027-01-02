// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';

const active = new AsyncLocalStorage();
export const scope = () => active.getStore();
export const ext = name => path.extname(name ?? '').toLowerCase();
const limit = 64 * 1024 ** 2;
function local(name) {
  if (typeof name !== 'string' || !name || /[:/\\<>"?*|\x00-\x1f]|[. ]$/.test(name) ||
      /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name))
    throw Error('Use simple filenames in the work directory');
  return name;
}

export function read(name) {
  const file = local(name);
  const staged = scope()?.pending.get(file);
  if (staged) return staged;
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw Error('Expected an unlinked local file up to 64 MiB');
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev ||
        current.nlink !== 1 || current.size > limit) throw Error('Input changed');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

export function fresh(name) {
  if (fs.lstatSync(local(name), { throwIfNoEntry: false }) || scope().pending.has(name))
    throw Error('Output exists: ' + name);
}

export function write(name, value) {
  fresh(name);
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value);
  const batch = scope();
  batch.total += data.length;
  if (data.length > limit || batch.total > limit * 2) throw Error('Output size exceeded');
  batch.pending.set(name, data);
}

// Stage until every job has succeeded. The OS has the final say about
// exclusive creation (including filesystem aliases and concurrent writers).
export function transaction(fn) {
  return active.run({ pending: new Map(), total: 0 }, async () => {
    try {
      const result = await fn();
      for (const [file, bytes] of scope().pending)
        fs.writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
      return result;
    } finally { await scope().browser?.close(); }
  });
}
