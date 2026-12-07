// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

import { mkdir, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { loadDeploymentManifest } = require('../../../deployment-config.cjs');

// When an upgrade job ends, the owner of each instance it moved, or failed to
// move, is told. The updater has no IM of its own: it leaves the notice in the
// instance's data directory, and the instance's daemon sends it to the owner
// once it is up (the daemon's own owner-notices.mjs reads the same
// directory). A file outlives the daemon being restarted, or still starting,
// when the job ends.
export const OWNER_NOTICE_DIR = 'owner-notices';
const MAX_ERROR_CHARS = 600;

// Every configured instance: its data directory and the name its owner knows.
// A manifest that cannot be read leaves nobody to tell, never a failed job.
export function configuredAgents(env = process.env) {
  // OV_SUPERAGENT_UPDATER_TARGETS_JSON stands in for the manifest (targets.mjs,
  // for tests): then the instances the updater works on are not the ones a
  // manifest under HOME names, and nobody there may be told anything.
  if (env.OV_SUPERAGENT_UPDATER_TARGETS_JSON) return new Map();
  try {
    return new Map(loadDeploymentManifest(env).agents.map((agent) => [
      agent.id, { dataDir: agent.dataDir, name: agent.displayName || agent.id },
    ]));
  } catch {
    return new Map();
  }
}

const instanceOf = (app) => (typeof app === 'string' && app.startsWith('superagent-') ? app.slice('superagent-'.length) : null);

// The notices one upgrade job leaves. A success tells each instance that was
// restarted onto the release; one already on it heard nothing new. A failure
// tells every instance the job was for: the error is the job's, and each
// instance keeps whichever release it now runs.
export function upgradeNotices({ jobId, target, result = null, error = null, agents }) {
  const id = `upgrade-${jobId}`;
  const createdAt = new Date().toISOString();
  if (error) {
    const version = error.targetVersion ? `（目标版本 ${error.targetVersion}）` : '';
    const reason = String(error.message ?? error).slice(0, MAX_ERROR_CHARS);
    const ids = target === 'all' ? [...agents.keys()] : [target];
    return ids.filter((instanceId) => agents.has(instanceId)).map((instanceId) => ({
      id, instanceId, kind: 'upgrade', createdAt,
      text: `⚠️ OpenViking SuperAgent 升级没有完成${version}：${reason}\n`
        + '可以在这台机器上运行 ovsa status 查看各实例，用 ovsa upgrade 重试。',
    }));
  }
  const version = result?.version || (result?.release ? path.basename(result.release) : '');
  return (result?.upgraded ?? []).map((app) => instanceOf(app)).filter((instanceId) => agents.has(instanceId)).map((instanceId) => {
    const from = result.previousReleases?.[`superagent-${instanceId}`];
    const was = from && from !== version ? `（原来是 ${from}）` : '';
    return {
      id, instanceId, kind: 'upgrade', createdAt,
      text: `✅ OpenViking SuperAgent 已升级到 ${version}${was}，${agents.get(instanceId).name} 已重启并就绪。`,
    };
  });
}

// Writes each notice where its instance's daemon looks, atomically, and returns
// the instances that now have one.
export async function writeOwnerNotices(notices, agents) {
  const written = [];
  for (const notice of notices) {
    const dataDir = agents.get(notice.instanceId)?.dataDir;
    if (!dataDir) continue;
    const dir = path.join(dataDir, OWNER_NOTICE_DIR);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, `${notice.id}.json`);
    const temp = path.join(dir, `.${notice.id}.${process.pid}.tmp`);
    const { instanceId, ...body } = notice;
    await writeFile(temp, `${JSON.stringify({ version: 1, ...body })}\n`, { mode: 0o600 });
    await rename(temp, file);
    written.push(instanceId);
  }
  return written;
}

export async function notifyUpgradeOwners({ agents = configuredAgents(), ...outcome }) {
  return writeOwnerNotices(upgradeNotices({ ...outcome, agents }), agents);
}
