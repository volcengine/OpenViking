// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { assertManagedDshNode, versions, managedDshBin, testedDshVersion } from '../../../../managed-dsh.cjs';
import { resolveDeploymentManifestPath } from '../../../../deployment-config.cjs';
import { writeManifest } from '../../../daemon/src/deployment-manifest.mjs';
import { dshSkillRootChoices, defaultDshSkillRoots } from '../../../daemon/src/dsh-config.mjs';
import { installManagedDsh } from '../downloader/dsh.mjs';
import { validateDshModelDraft, writeDshModelDraft } from '../../../cli/src/dsh-model-wizard.mjs';
import { probeDsh } from '../../../cli/src/runtime-probe.mjs';

const revision = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const error = (status, code) => Object.assign(new Error(code), { status, code });
const busy = new Set();
function read(id, env, manifest) {
  const file = manifest == null ? resolveDeploymentManifestPath(env) : null;
  const value = manifest ?? JSON.parse(fs.readFileSync(file, 'utf8'));
  const agent = value.agents.find(agent => agent.id === id);
  if (!agent) throw error(404, 'instance_not_found');
  return { file, value, agent };
}
export function readDshSettings(id, env, manifest) {
  const { value, agent } = read(id, env, manifest);
  return {
    revision: revision(value), version: agent.dshVersion ?? null, model: agent.model,
    skillRoots: agent.dshSkillRoots ?? defaultDshSkillRoots(agent.dshHomeMode),
    skillChoices: dshSkillRootChoices('isolated'),
    versions: versions.filter(row => !row.retired).map(row => {
      let installed = false;
      try { managedDshBin(row.version, env); installed = true; } catch {}
      return { version: row.version, installed };
    }),
  };
}
export async function saveDshSettings(id, body, { env = process.env, install = installManagedDsh,
  validate = validateDshModelDraft, write = writeDshModelDraft, probe = probeDsh } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw error(400, 'invalid_dsh_settings');
  try { if (testedDshVersion(body.version).retired) throw new Error('retired'); } catch { throw error(400, 'invalid_dsh_version'); }
  try { assertManagedDshNode(body.version); } catch { throw error(400, 'dsh_node_upgrade_required'); }
  const allowed = dshSkillRootChoices('isolated');
  if (!Array.isArray(body.skillRoots) || body.skillRoots.length !== new Set(body.skillRoots).size
    || body.skillRoots.some(root => !allowed.includes(root))) throw error(400, 'invalid_skill_roots');
  const snapshot = read(id, env);
  if (body.revision !== revision(snapshot.value)) throw error(409, 'manifest_conflict');
  const lock = `${snapshot.file}:${id}`;
  if (busy.has(lock)) throw error(409, 'dsh_setup_busy');
  busy.add(lock);
  try {
    let draft;
    if (body.baseURL || body.model || body.apiKey) {
      let url;
      try { url = new URL(body.baseURL); } catch { throw error(400, 'invalid_gateway_url'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw error(400, 'invalid_gateway_url');
      if (typeof body.model !== 'string' || !body.model.trim() || body.model.length > 200
        || typeof body.apiKey !== 'string' || !body.apiKey.trim() || body.apiKey.length > 16000
        || !['openai-completions', 'openai-responses', 'anthropic-messages'].includes(body.api)) throw error(400, 'invalid_dsh_model');
      // New route names avoid overwriting a live route/key before restart or
      // when setup elsewhere wins the manifest compare-and-swap.
      const token = randomUUID().replaceAll('-', '');
      draft = { route: `console-${token}`, model: body.model.trim(), api: body.api, baseURL: url.href,
        keyEnv: `OVSA_DSH_${token.toUpperCase()}`, keyValue: body.apiKey };
    } else if (!String(snapshot.agent.model).startsWith('dsh:') || snapshot.agent.dshHomeMode === 'shared') {
      throw error(400, 'dsh_model_required');
    }
    let bin;
    try { bin = await install({ version: body.version, env }); }
    catch { throw error(503, 'dsh_install_failed'); }
    if (draft) {
      const checked = await validate({ bin, env, draft });
      if (!checked.ok) throw error(400, 'dsh_model_validation_failed');
    } else {
      const checked = await probe(bin, { env, dataDir: snapshot.agent.dataDir, dshHomeMode: 'isolated' });
      const route = snapshot.agent.model.slice(4);
      if (!checked.compatible || !checked.routes?.some(row => row.models.some(model => `${row.provider}/${model}` === route))) throw error(400, 'dsh_model_required');
    }
    // Recheck after the slow download before writing the isolated profile.
    if (revision(read(id, env).value) !== body.revision) throw error(409, 'manifest_conflict');
    if (draft) await write({ dataDir: snapshot.agent.dataDir, draft, bin, env, dshHomeMode: 'isolated' });
    const next = structuredClone(snapshot.value);
    Object.assign(next.agents.find(agent => agent.id === id), {
      dshVersion: body.version, dshHomeMode: 'isolated', dshSkillRoots: body.skillRoots,
      ...(snapshot.agent.primaryRuntime ? { primaryRuntime: 'dsh' } : {}),
      ...(draft ? { model: `dsh:${draft.route}/${draft.model}` } : {}),
    });
    try { writeManifest(snapshot.file, next, { expected: snapshot.value }); }
    catch (cause) { if (cause.code === 'manifest_conflict') throw error(409, 'manifest_conflict'); throw cause; }
    return { saved: true, restartRequired: true };
  } finally { busy.delete(lock); }
}
