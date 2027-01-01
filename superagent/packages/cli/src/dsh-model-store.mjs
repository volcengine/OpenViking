// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Writes one model route into a DSH home that already exists.
//
// The only source of truth is DSH's own `llm-pi-ai` settings document, so the
// write goes through the bridge of a short-lived DSH process (dsh-control.mjs):
// the service that owns the file is its one writer.

import path from 'node:path';
import { t } from './i18n.mjs';
import { CONTROL_PATCH_FILE, withDshControl } from '../../daemon/src/dsh-control.mjs';
import { addModelOps, plainObject, text } from './dsh-model-plan.mjs';
import { dshHomePath, dshHostHome } from '../../daemon/src/dsh-config.mjs';

// The document the routes live in, for the messages that send the owner to it.
function routeDocument({ dataDir, dshHomeMode, homeDir }) {
  return path.join(dshHomePath({ dataDir, mode: dshHomeMode, homeDir }), 'profiles', 'sdk', 'cordis.patch.yml');
}

async function describeProviders(client, location) {
  const { descriptor } = await client.describeSettings();
  if (!descriptor) {
    // v2.1 answers `descriptor: null` (not an error) when the settings
    // document cannot be read.
    const file = routeDocument(location);
    throw new Error(t(
      `DeepSeek Harness 读不到可写的 llm-pi-ai 配置项：文档可能被手工写坏，或 model 插件被禁用。请检查 ${file}`,
      `DeepSeek Harness cannot read a writable llm-pi-ai entry: the document may be hand-broken, or the model plugin is disabled. Check ${file}`));
  }
  // The resolved value is the base for an upsert: it already carries every
  // schema default, so merging into it keeps fields this write never names.
  return {
    descriptor,
    providers: plainObject(descriptor.value?.providers) ? descriptor.value.providers : {},
  };
}

function isConcurrentWrite(error) {
  // Bridge v2.1 names the taxonomy in `data.code`; the message match is the
  // fallback for a v2 bridge, where the numeric code is all that survives.
  if (error?.data?.code === 'SETTINGS_CONFLICT') return true;
  // `no longer configurable` is deliberately absent: the bridge classifies that
  // text as SETTINGS_NOT_CONFIGURABLE, which trying again cannot fix.
  return /no longer available|changed since it was read|SETTINGS_CONFLICT/i.test(String(error?.message ?? ''));
}

// The three refusals a settings write can answer with, each with the action
// that actually fixes it. Anything else is passed through unchanged.
function settingsFailure(error, { dataDir, dshHomeMode = 'isolated', homeDir } = {}) {
  const message = String(error?.message ?? error);
  // v2.1 answers with `data.code`; classify on it when it is there and fall
  // back to the message for an older bridge, which forwards only the numeric
  // JSON-RPC code. The message is always what the user sees.
  const code = error?.data?.code;
  const overridden = code === 'SETTINGS_OVERRIDDEN'
    || /overridden by a home patch or command-line overlay/i.test(message);
  const notConfigurable = code === 'SETTINGS_NOT_CONFIGURABLE'
    // The text fallback mirrors the bridge's own classification for a v2 frame,
    // which carries no `data.code`: these messages mean the entry cannot be
    // written at all, never that another writer won a race. `no longer available`
    // is deliberately absent -- that one is the concurrency class.
    || /No configurable plugin entry|no longer configurable|is not configurable|is no longer active|no volatile fields/i.test(message);
  const invalid = code === 'SETTINGS_INVALID';
  if (overridden) {
    // DSH composes bundle patches, then the profile document it writes routes
    // into, then the home patch (<DSH_HOME>/cordis.patch.yml), then launch-time
    // `--patch` overlays (packages/boot/app-boot/src/profile-context.ts:74-87 in
    // the DSH source). An override therefore comes from one of the last two, and
    // pointing at the profile document would tell the operator to delete exactly
    // the entry the routes live in.
    const dshHome = dshHomePath({ dataDir, mode: dshHomeMode, homeDir });
    const routes = routeDocument({ dataDir, dshHomeMode, homeDir });
    const homePatch = path.join(dshHome, 'cordis.patch.yml');
    const overlay = path.join(dataDir, 'dsh', 'run', CONTROL_PATCH_FILE);
    return new Error(t(
      `实例的 home patch 覆盖了 llm-pi-ai，DSH 拒绝写入。请删掉这两处里的 llm-pi-ai 段后重试：\n`
      + `  ${homePatch}（home patch）\n  ${overlay}（启动时的 --patch 覆盖层）\n`
      + `${routes} 是这次要写的 route 文档本身，不是覆盖来源：删它等于删掉全部 route。`,
      `The instance’s home patch overrides llm-pi-ai, so DSH refuses the write. Remove the llm-pi-ai entry from one of these and retry:\n`
      + `  ${homePatch} (the home patch)\n  ${overlay} (the --patch launch overlay)\n`
      + `${routes} is the route document being written, not the source of the override: deleting its entry would drop every route.`));
  }
  if (notConfigurable) {
    const file = routeDocument({ dataDir, dshHomeMode, homeDir });
    return new Error(t(
      `DeepSeek Harness 没有可写的 llm-pi-ai 配置项（可能被禁用或文档被手工写坏），请检查 ${file}\n${message}`,
      `DeepSeek Harness exposes no writable llm-pi-ai entry (it may be disabled, or the document was hand-edited). Check ${file}\n${message}`));
  }
  if (invalid) {
    return new Error(t(`DSH 拒绝了这次配置：${message}`, `DSH refused this configuration: ${message}`));
  }
  if (isConcurrentWrite(error)) {
    return new Error(t(
      '配置在读取后被其他进程改写，请重试。',
      'The configuration changed after it was read; try again.'));
  }
  return error;
}

/**
 * The spec a wizard draft translates into.
 *
 * The setup wizard's fresh-home seeding uses this too, so a directly seeded
 * document and a service write cannot disagree about the fields.
 * @param {object} draft - `{route, model, api, baseURL, name, keyEnv, input, ...}`.
 * @returns {object} the spec `addModelOps` takes.
 */
export function modelSpecFromDraft(draft) {
  return {
    route: draft.route,
    model: draft.model,
    api: draft.api,
    baseURL: draft.baseURL,
    keyEnv: draft.keyEnv ?? null,
    name: draft.name ?? null,
    input: Array.isArray(draft.input) && draft.input.length ? [...draft.input] : null,
    contextWindow: Number.isSafeInteger(draft.contextWindow) ? draft.contextWindow : null,
    maxTokens: Number.isSafeInteger(draft.maxTokens) ? draft.maxTokens : null,
    noReasoning: draft.noReasoning === true,
  };
}

/**
 * Write one model route into a DSH home through DSH's own settings service.
 *
 * This is the write `ovsa setup` uses for an instance whose DSH home already
 * exists: the settings service owns that document, so the merge into the
 * existing `providers` map is an upsert through it (`addModelOps`), never a
 * second YAML writer. A literal credential captured by the caller is
 * stored under the reference the route ends up resolving; a route that names a
 * reference with no value is written as-is and DSH reports it as unusable
 * until one is stored.
 * @param {object} options
 * @param {string} options.dataDir - the instance data directory (its DSH home).
 * @param {object} options.draft - `{route, model, api, baseURL, name, keyEnv, keyValue}`.
 * @param {string} [options.bin] - the dsh executable.
 * @param {object} [options.env] - environment to pass on.
 * @param {Function} [options.spawnImpl] - injectable spawn for tests.
 * @returns {Promise<{profile: object, keyRef: string, notes: string[]}>} what was written.
 */
export async function writeModelDraft({ dataDir, draft, bin = 'dsh', env = process.env, spawnImpl, dshHomeMode = 'isolated', homeDir = dshHostHome(env) }) {
  const spec = modelSpecFromDraft(draft);
  const notes = [];
  const options = { dataDir, bin, env, dshHomeMode, homeDir };
  if (spawnImpl) options.spawnImpl = spawnImpl;
  let profile = null;
  await withDshControl(options, async (client) => {
    profile = await writeRouteWithCredential({
      client,
      dataDir,
      dshHomeMode,
      homeDir,
      spec,
      notes,
      keyValue: draft.keyValue,
      build: (state) => addModelOps(state.providers, spec, { notes }),
    });
  });
  return { profile, keyRef: text(profile?.apiKeyEnv), notes };
}

/**
 * One route write, with its credential stored first.
 *
 * At the instant the route lands, the reference it names already holds its
 * value. Writing it the other way round leaves a route pointing at a reference
 * with nothing behind it whenever the credential write is refused -- the
 * instance then looks configured and serves nothing, and `ovsa setup` reports a
 * failure while the route stays in the document.
 *
 * A refused credential therefore leaves the document untouched. A refused
 * settings write removes the value this call stored, but only when it created
 * that reference: an unconfirmed write is kept, because it may have landed.
 * @returns {Promise<object|null>} the written route profile, or null.
 */
async function writeRouteWithCredential({ client, dataDir, dshHomeMode = 'isolated', homeDir, spec, notes, keyValue, build }) {
  const state = await describeProviders(client, { dataDir, dshHomeMode, homeDir });
  const ops = build(state);
  if (ops.length === 0) return null;
  const profile = ops[0].value;
  const ref = text(profile?.apiKeyEnv);
  const wanted = text(keyValue);
  if (wanted && ref) {
    // Refused here means nothing was written at all: the route write has not
    // been attempted yet.
    await client.setCredential(ref, wanted);
  }
  try {
    await client.mutateSettings(ops, state.descriptor.revision);
  } catch (error) {
    if (isConcurrentWrite(error)) {
      // Another writer moved the document between the read and the write. The
      // value is already in place and is the reference this attempt allocated,
      // so it is kept and the caller sees the conflict.
      throw settingsFailure(error, { dataDir, dshHomeMode, homeDir });
    }
    if (wanted && ref && !routeStillNames(state.providers, ref)) {
      // This attempt is what put the value there and no route resolves it, so
      // removing it restores the state before the call. A failure to remove it
      // is reported: a stray value is not a write, but it is not nothing either.
      try {
        await client.unsetCredential(ref);
      } catch (cleanupError) {
        const credentials = path.join(dshHomePath({ dataDir, mode: dshHomeMode, homeDir }), '.credentials.yaml');
        notes.push(t(
          `credential reference ${ref} 已写入但 route 未写成，且清理失败（${cleanupError.message}）；它还留在 ${credentials} 里`,
          `The reference ${ref} was stored but the route was not written, and removing it failed (${cleanupError.message}); it is still in ${credentials}`));
      }
    }
    throw settingsFailure(error, { dataDir, dshHomeMode, homeDir });
  }
  return profile;
}

// Whether any route already resolves a reference, the test for "this call
// created it" in `writeRouteWithCredential`.
function routeStillNames(providers, ref) {
  return Object.values(plainObject(providers) ? providers : {})
    .some((profile) => text(profile?.apiKeyEnv) === ref);
}
