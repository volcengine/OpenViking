// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// New-instance form API (#/instances/new): preflight discovery, OpenViking and
// DSH verification, staging preparation, and atomic commit + start built on
// top of the shared single-channel binding engine (channel-flow.mjs). What it
// starts from and what it asks for are the terminal setup's (cli/src/setup.mjs):
// a name of its own, the API key as it is, and only what the server needs.

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as platform from '../../../daemon/src/platform/index.mjs';
import { OV_SOUL_URI, rolePresetText } from '../../../daemon/src/conversation-policy.mjs';
import { defaultDshSkillRoots, dshSkillDirectories, dshSkillRootChoices } from '../../../daemon/src/dsh-config.mjs';
import { updateListenFile } from '../../../daemon/src/listen-config.mjs';
import { writeOnboardingSeed } from '../../../daemon/src/onboarding.mjs';
import { seededSoul, soulRole } from '../../../cli/src/soul.mjs';
import { readOVConfig } from '../../../daemon/src/ov-connection.mjs';
import { WORKER_RUNTIMES } from '../../../daemon/src/worker-executor.mjs';
import { validateManifest, writeManifest } from '../../../daemon/src/deployment-manifest.mjs';
import { validateDshModelDraft, writeDshModelDraft, routeFromGateway, guessProtocol } from '../../../cli/src/dsh-model-wizard.mjs';
import {
  allocatePort,
  availableInstanceOvConfig,
  dataLeftBehind,
  detectionEnv,
  instanceIdProblem,
  readManifest,
  suggestInstance,
  superagentHome,
  withDefaultTempDir,
  withInstance,
} from '../../../cli/src/manifest.mjs';
import {
  BYTEPLUS_OV_CONSOLE_URL,
  BYTEPLUS_OV_URL,
  HOSTED_OV_CONSOLE_URL,
  HOSTED_OV_URL,
  OVRegistrationError,
  OVRegistrations,
  canRegisterUser,
  detectOpenViking,
  instanceOvConfig,
  hostedOVProvider,
  ovAddresses,
  ovMissing,
  ovPlace,
  requestNamesUser,
  writeInstanceOvConfig,
} from '../../../cli/src/ov.mjs';
import {
  connectionRows,
  discoverOpenViking,
  findOpenViking,
  hasLegacySoulExtraction,
  holderOf,
  knownInstances,
  readOVSoul,
  saveOVConnection,
  takenIdentities,
  typedConfigPath,
  writeOVSoul,
} from '../../../cli/src/ov-setup.mjs';
import { offeredConnectors } from '../../../cli/src/connectors.mjs';
import { larkDisplayName, placeInstance } from '../../../cli/src/new-instance.mjs';
import { consentPage } from '../../../cli/src/privacy-consent.mjs';
import { detectRuntimes } from '../../../cli/src/runtimes.mjs';
import { appManifest, createAppUrl } from '../../../cli/src/slack.mjs';
import { FlowError, manifestRevision, resolveLarkCliBin, validateChannelInput } from './channel-flow.mjs';

const require = createRequire(import.meta.url);
const { BUILTIN_CHANNELS, RESERVED_INSTANCE_IDS } = require('../../../../deployment-config.cjs');

const CACHE_TTL_MS = 30 * 60_000;
const BARE_DSH_MODELS = new Set(['dsh', 'deepseek-harness']);

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function resolveHome(env) {
  return platform.homeDir(env) || os.homedir();
}

function expandHome(value, homeDir) {
  if (value === '~') return homeDir;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homeDir, value.slice(2));
  return value;
}

function shortenHome(file, homeDir) {
  if (!file || !homeDir) return file ?? '';
  return file === homeDir || file.startsWith(`${homeDir}${path.sep}`) ? `~${file.slice(homeDir.length)}` : file;
}

// Where a connection goes, for the page to show. Null for the hosted service,
// which the page calls by its name.
const placeOf = (url) => (hostedOVProvider(url) === 'hosted' ? null : ovPlace(url));

function pruneCache(map) {
  const now = Date.now();
  for (const [key, entry] of map) {
    if (now - entry.at > CACHE_TTL_MS) map.delete(key);
  }
}

function moveDirectoryContents(fromDir, toDir) {
  fs.mkdirSync(toDir, { recursive: true, mode: 0o700 });
  if (!fs.existsSync(fromDir)) return;
  for (const name of fs.readdirSync(fromDir)) {
    const src = path.join(fromDir, name);
    const dest = path.join(toDir, name);
    fs.rmSync(dest, { recursive: true, force: true });
    try {
      fs.renameSync(src, dest);
    } catch (error) {
      if (error.code !== 'EXDEV') throw error;
      fs.cpSync(src, dest, { recursive: true });
      fs.rmSync(src, { recursive: true, force: true });
    }
  }
}

export function createInstanceCreator({
  env = process.env,
  fetchImpl = globalThis.fetch,
  jobs = null,
  channelFlows,
  detect = null,
  dshTools = null,
  soulTools = null,
  allocate = allocatePort,
} = {}) {
  const detectors = {
    runtimes: (options) => detectRuntimes(options),
    openViking: (options) => detectOpenViking(options),
    discoverOV: (options) => discoverOpenViking(options),
    ...(detect ?? {}),
  };
  const dsh = {
    validate: validateDshModelDraft,
    write: writeDshModelDraft,
    ...(dshTools ?? {}),
  };
  const soul = {
    read: (input) => readOVSoul({ ...input, fetchImpl }),
    write: (input) => writeOVSoul({ ...input, fetchImpl }),
    ...(soulTools ?? {}),
  };

  // Server-side short-lived caches so discovered OV API keys never travel
  // through the browser and verified OV/DSH configs can be referenced by token.
  const candidateCache = new Map();
  const ovVerifiedCache = new Map();
  const dshVerifiedCache = new Map();
  const runtimeCache = { at: 0, list: null };

  async function getRuntimes(manifest, { fresh = false } = {}) {
    if (!fresh && runtimeCache.list && Date.now() - runtimeCache.at < 30_000) {
      return runtimeCache.list;
    }
    const probeEnv = detectionEnv(env, manifest);
    const list = await detectors.runtimes({ env: probeEnv });
    runtimeCache.at = Date.now();
    runtimeCache.list = list;
    return list;
  }

  async function preflight({ writable = false, refresh = false } = {}) {
    pruneCache(candidateCache);
    pruneCache(ovVerifiedCache);
    pruneCache(dshVerifiedCache);
    const homeDir = resolveHome(env);
    const { value: manifest } = readManifest(env);
    const revision = manifestRevision(manifest);
    const isFirst = !manifest?.agents?.length;
    const { id: suggestedId, displayName: suggestedName } = suggestInstance(manifest, { taken: dataLeftBehind(env) });
    const larkCliAvailable = Boolean(resolveLarkCliBin(env, manifest));

    const [runtimes, rawCandidates] = await Promise.all([
      getRuntimes(manifest, { fresh: refresh }),
      detectors.discoverOV({ env, homeDir, fetchImpl, detect: detectors.openViking }).catch(() => []),
    ]);

    const taken = takenIdentities({ agents: manifest?.agents ?? [], homeDir });
    // The rows the terminal lists. `needs` is what one of them lacks (ovMissing).
    const ovCandidates = connectionRows(rawCandidates).map((candidate) => {
      const id = randomBytes(6).toString('hex');
      const config = candidate.config ?? (candidate.configPath ? (() => { try { return readOVConfig(candidate.configPath); } catch { return null; } })() : null);
      candidateCache.set(id, { at: Date.now(), candidate, config });
      const url = candidate.url || config?.url || '';
      const holder = config ? holderOf(taken, { url, apiKey: config.api_key, user: candidate.user }) : null;
      return {
        id,
        local: Boolean(candidate.local),
        place: placeOf(url),
        user: config && !requestNamesUser(candidate.authMode, config) ? candidate.user ?? null : null,
        needs: candidate.missing,
        sharedWith: holder?.instance ?? null,
      };
    });

    const dshSkillChoices = dshSkillRootChoices('isolated').map((id) => {
      const [directory] = dshSkillDirectories({
        workspace: path.join(homeDir, 'superagent-workspace', suggestedId),
        dataDir: path.join(superagentHome(env), 'data', suggestedId),
        homeDir,
        mode: 'isolated',
        selected: [id],
      });
      return { id, path: shortenHome(directory, homeDir) };
    });

    return {
      writable,
      controllable: Boolean(jobs),
      revision,
      isFirst,
      suggestedId,
      suggestedName,
      takenIds: (manifest?.agents ?? []).map((agent) => agent.id),
      reservedIds: RESERVED_INSTANCE_IDS,
      workspaceBase: shortenHome(path.join(homeDir, 'superagent-workspace'), homeDir),
      hostedOvConsoleUrl: HOSTED_OV_CONSOLE_URL,
      byteplusOvConsoleUrl: BYTEPLUS_OV_CONSOLE_URL,
      ovCandidates,
      runtimes: runtimes.map((rt) => ({
        id: rt.id,
        label: rt.label,
        model: rt.model,
        available: Boolean(rt.available),
        found: Boolean(rt.available || rt.builtIn || rt.bin),
        builtIn: Boolean(rt.builtIn),
        note: rt.note || '',
        route: rt.route || '',
      })),
      dshSkillChoices,
      defaultDshSkillRoots: defaultDshSkillRoots('isolated'),
      larkCliAvailable,
      channels: BUILTIN_CHANNELS.map((id) => ({
        id,
        canBePrimary: true,
        available: id === 'lark' ? larkCliAvailable : true,
      })),
      externalConnectors: offeredConnectors({}, env).map(({ id }) => id),
      consent: consentPage(),
      slack: {
        createUrl: createAppUrl('OpenViking SuperAgent'),
        manifest: appManifest('OpenViking SuperAgent'),
      },
    };
  }

  async function checkOv(body) {
    pruneCache(candidateCache);
    pruneCache(ovVerifiedCache);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FlowError(400, 'invalid_body');
    const homeDir = resolveHome(env);
    const { value: manifest } = readManifest(env);
    const taken = takenIdentities({ agents: manifest?.agents ?? [], homeDir });
    const mode = trimString(body.mode);
    const fieldErrors = {};

    let config = null;
    let configPath = null;
    let result = null;
    // What this server asked for, once the page has shown a field for it.
    const typed = Object.fromEntries([['api_key', body.apiKey], ['account', body.account], ['user', body.user]]
      .map(([field, value]) => [field, trimString(value)]).filter(([, value]) => value));

    if (mode === 'candidate') {
      const entry = candidateCache.get(trimString(body.candidateId));
      if (!entry || !entry.config) throw new FlowError(400, 'ov_candidate_expired');
      config = structuredClone(entry.config);
      configPath = entry.candidate.configPath ?? null;
    } else if (mode === 'hosted' || mode === 'byteplus') {
      if (!typed.api_key) throw new FlowError(400, 'validation_failed', { fieldErrors: { apiKey: 'required' } });
      config = { url: mode === 'byteplus' ? BYTEPLUS_OV_URL : HOSTED_OV_URL };
    } else if (mode === 'manual') {
      const address = trimString(body.url);
      configPath = typedConfigPath(address, homeDir);
      if (configPath) {
        try { config = readOVConfig(configPath); } catch { fieldErrors.url = 'ov_config_unreadable'; }
      } else if (!ovAddresses(address).length) fieldErrors.url = 'invalid_ov_url';
      if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });
      if (!config) {
        const found = await findOpenViking(address, { detect: detectors.openViking, env, homeDir, fetchImpl });
        config = { url: found.url };
        result = found.result;
      }
    } else {
      throw new FlowError(400, 'invalid_body');
    }
    if (Object.keys(typed).length) {
      config = { ...config, ...typed };
      configPath = null;
      result = null;
    }

    result ??= await detectors.openViking({ env, homeDir, fetchImpl, config });
    const missing = ovMissing(result);
    if (missing) {
      return {
        usable: false,
        place: placeOf(result?.url || config.url),
        needs: missing,
        // Whether what it lacks was sent and turned down, not just absent.
        refused: missing === 'key' ? Boolean(config.api_key) : missing === 'identity' && Boolean(config.account && config.user),
        rootKey: result?.role === 'root',
        httpStatus: result?.httpStatus ?? null,
      };
    }

    const normalizedConfig = result.authMode === 'api_key' && result.user
      ? (() => { const { account: _acc, ...rest } = config; return { ...rest, user: result.user }; })()
      : structuredClone(config);

    const namesUser = requestNamesUser(result.authMode, normalizedConfig);
    const holder = holderOf(taken, { url: result.url || normalizedConfig.url, apiKey: normalizedConfig.api_key, user: result.user });
    // The key as it is, unless a user of the instance's own is asked for.
    const canRegister = !namesUser && canRegisterUser(result, normalizedConfig);
    const identityChoices = [];
    if (namesUser) identityChoices.push({ mode: 'instance' });
    else {
      identityChoices.push({ mode: 'key', user: result.user ?? null, sharedWith: holder?.instance ?? null });
      if (canRegister) identityChoices.push({ mode: 'register' });
    }

    // Best-effort: the soul that is there already (relevant when not registering a new user).
    let soulText = '';
    if (identityChoices[0].mode === 'key') {
      try {
        const text = await soul.read({ config: normalizedConfig, uri: OV_SOUL_URI });
        if (text?.trim()) soulText = text;
      } catch {
        // Non-fatal: soul check never blocks OV verification.
      }
    }

    // Another machine's instance of this id on this OpenViking user would run
    // the same timers, so a name that was only suggested gives way to a free
    // one. The assistant the soul was written for comes back under its own name.
    const known = namesUser ? [] : await knownInstances({ config: normalizedConfig }, { fetchImpl });
    const { name: ownName } = seededSoul(soulText);
    const suggestion = suggestInstance(manifest, { taken: [...known, ...dataLeftBehind(env)], name: ownName });
    const renamed = known.includes(trimString(body.instanceId)) || (ownName && suggestion.displayName === ownName);

    const ovToken = randomBytes(8).toString('hex');
    ovVerifiedCache.set(ovToken, {
      at: Date.now(),
      detected: { ...result, usable: true, configPath, config: normalizedConfig },
      soulText,
      sharedWith: holder?.instance ?? null,
      canRegister,
      known,
    });

    return {
      usable: true,
      ovToken,
      place: placeOf(result.url || normalizedConfig.url),
      user: namesUser ? null : result.user ?? null,
      version: result.version ?? null,
      legacySoulWarning: hasLegacySoulExtraction(result.version),
      identityChoices,
      soulExists: Boolean(soulText),
      ...(renamed ? { suggestedId: suggestion.id, suggestedName: suggestion.displayName } : {}),
    };
  }

  async function checkDsh(body) {
    pruneCache(dshVerifiedCache);
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FlowError(400, 'invalid_body');
    const baseURL = trimString(body.baseURL);
    const model = trimString(body.model);
    const apiKey = trimString(body.apiKey);
    const api = trimString(body.api) || guessProtocol(baseURL) || 'openai-completions';
    const fieldErrors = {};

    let parsedUrl = null;
    try { parsedUrl = new URL(baseURL); } catch {}
    if (!parsedUrl || !['http:', 'https:'].includes(parsedUrl.protocol) || parsedUrl.username || parsedUrl.password) {
      fieldErrors.dshBaseURL = 'invalid_gateway_url';
    }
    if (!model || model.length > 200) fieldErrors.dshModel = 'required';
    if (!apiKey || apiKey.length > 16_000) fieldErrors.dshApiKey = 'required';
    if (!['openai-completions', 'openai-responses', 'anthropic-messages'].includes(api)) {
      fieldErrors.dshApi = 'invalid_dsh_api';
    }
    if (Object.keys(fieldErrors).length) throw new FlowError(400, 'validation_failed', { fieldErrors });

    const { value: manifest } = readManifest(env);
    const runtimes = await getRuntimes(manifest);
    const dshRuntime = runtimes.find((item) => item.id === 'dsh');
    const route = trimString(body.route) || routeFromGateway(parsedUrl.href) || `console-${randomBytes(4).toString('hex')}`;
    const token = randomBytes(4).toString('hex').toUpperCase();
    const draft = {
      route,
      model,
      api,
      baseURL: parsedUrl.href,
      keyEnv: `OVSA_DSH_${token}`,
      keyValue: apiKey,
    };
    const checked = await dsh.validate({
      bin: dshRuntime?.bin || 'dsh',
      env: detectionEnv(env, manifest),
      draft,
    });
    if (!checked?.ok) {
      return { ok: false, error: checked?.error || 'dsh_model_validation_failed' };
    }
    const dshToken = randomBytes(8).toString('hex');
    dshVerifiedCache.set(dshToken, { at: Date.now(), draft });
    return { ok: true, dshToken, route: draft.route, model: draft.model };
  }

  async function startCreateFlow(body) {
    pruneCache(ovVerifiedCache);
    pruneCache(dshVerifiedCache);
    const release = channelFlows.reserveStart();
    let handedOff = false;
    try {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new FlowError(400, 'invalid_body');

      const homeDir = resolveHome(env);
      const { path: configPath, value: manifest } = readManifest(env);
      if (body.revision && body.revision !== manifestRevision(manifest)) throw new FlowError(409, 'manifest_conflict');

      const fieldErrors = {};
      // An id or a workspace is sent when the owner typed one, and is kept then.
      const typedId = trimString(body.id);
      const idProblem = typedId ? instanceIdProblem(typedId, manifest) : null;
      if (idProblem) fieldErrors.id = idProblem;

      const displayName = trimString(body.displayName);
      if (!displayName) fieldErrors.displayName = 'required';
      else if (displayName.length > 40) fieldErrors.displayName = 'display_name_too_long';

      const typedWorkspace = trimString(body.workspace) ? path.resolve(expandHome(trimString(body.workspace), homeDir)) : null;
      if (typedWorkspace === homeDir) fieldErrors.workspace = 'workspace_is_home';
      else if (typedWorkspace && (typedWorkspace.startsWith(`${superagentHome(env)}${path.sep}`) || typedWorkspace === superagentHome(env))) {
        fieldErrors.workspace = 'workspace_in_superagent_home';
      }

      const ovEntry = ovVerifiedCache.get(trimString(body.ovToken));
      if (!ovEntry) fieldErrors.ovToken = 'ov_not_verified';

      const runtimes = await getRuntimes(manifest);
      const runtimeId = trimString(body.runtimeId);
      const runtime = runtimes.find((item) => item.id === runtimeId);
      if (!runtime || !runtime.available) fieldErrors.runtimeId = 'runtime_unavailable';

      let dshDraft = null;
      let dshSkillRoots = null;
      if (runtime?.id === 'dsh') {
        const allowedRoots = dshSkillRootChoices('isolated');
        dshSkillRoots = Array.isArray(body.dshSkillRoots) ? body.dshSkillRoots : defaultDshSkillRoots('isolated');
        if (dshSkillRoots.some((root) => !allowedRoots.includes(root))
          || new Set(dshSkillRoots).size !== dshSkillRoots.length) {
          fieldErrors.dshSkillRoots = 'invalid_skill_roots';
        }
        if (trimString(body.dshToken)) {
          const cachedDsh = dshVerifiedCache.get(trimString(body.dshToken));
          if (!cachedDsh) fieldErrors.dshToken = 'dsh_not_verified';
          else dshDraft = cachedDsh.draft;
        } else if (!runtime.route) {
          fieldErrors.dshToken = 'dsh_model_required';
        }
      }

      const channelType = trimString(body.channelType);
      if (!BUILTIN_CHANNELS.includes(channelType)) {
        fieldErrors.channelType = 'invalid_primary_channel';
      }

      if (Object.keys(fieldErrors).length) {
        throw new FlowError(400, 'validation_failed', { fieldErrors });
      }

      const identityMode = trimString(body.identityMode) || 'key';
      // Only a connection checked as able to create users is asked to.
      if (identityMode === 'register' && !ovEntry.canRegister) throw new FlowError(400, 'ov_register_unsupported');
      const detectedOv = { ...ovEntry.detected, identity: { mode: identityMode } };
      // The soul that is there is used as it is.
      const kept = ['register', 'instance'].includes(identityMode) ? '' : ovEntry.soulText;

      const larkCliBin = channelType === 'lark' ? resolveLarkCliBin(env, manifest) : null;
      const validatedChannel = validateChannelInput(channelType, body.channelPayload ?? {}, {
        larkCliAvailable: Boolean(larkCliBin),
      });

      // Build candidate manifest and validate BEFORE touching disk or showing QR.
      const candidatePort = await allocate(manifest);
      const probeEnv = detectionEnv(env, manifest);
      const pinned = runtime.binEnv && runtime.bin ? { [runtime.binEnv]: runtime.bin } : {};
      // Where it lives, under the name people @ it by. A Feishu/Lark bot can be
      // renamed on the page that makes it, so this is asked again after that.
      const taken = [...dataLeftBehind(env), ...ovEntry.known];
      const agents = manifest?.agents ?? [];
      const placeFor = (name, profiles = []) => {
        const placed = typedId ? {
          id: typedId, dataDir: path.join(superagentHome(env), 'data', typedId), workspace: path.join(homeDir, 'superagent-workspace', typedId),
          ovConfig: availableInstanceOvConfig(env, typedId, new Set(agents.map((agent) => agent.ovConfig))),
        } : placeInstance({ name, fallback: suggestInstance(manifest, { taken }).id, agents, taken, profiles, env, homeDir });
        return { ...placed, displayName: name, ...(typedWorkspace ? { workspace: typedWorkspace } : {}) };
      };
      const buildAgent = ({ id, displayName: name, dataDir, workspace, ovConfig }, { port, bound = null, meetingNotes = false }) => {
        let model = runtime.model;
        if (dshDraft) model = `dsh:${dshDraft.route}/${dshDraft.model}`;
        else if (BARE_DSH_MODELS.has(model) && runtime.route) model = `dsh:${runtime.route}`;
        const agent = {
          id,
          displayName: name,
          channel: channelType,
          connectors: [channelType],
          dataDir,
          workspace,
          model,
          soulUri: OV_SOUL_URI,
          ovConfig,
          scheduler: WORKER_RUNTIMES.includes(runtime.id) ? 'workers' : 'legacy',
        };
        if (runtime.id === 'dsh') {
          agent.dshHomeMode = 'isolated';
          agent.dshSkillRoots = [...dshSkillRoots];
        }
        if (channelType === 'lark') {
          agent.profile = bound?.profile || `superagent-${id}`;
          if (validatedChannel.access === 'bot' && bound?.ownerOpenId) agent.larkOwnerOpenId = bound.ownerOpenId;
          if (meetingNotes) agent.meetingNotes = true;
        }
        return withDefaultTempDir({ ...agent, port }, {
          OV_SUPERAGENT_TEMP_DIR: env.OV_SUPERAGENT_TEMP_DIR ?? manifest?.env?.OV_SUPERAGENT_TEMP_DIR,
        });
      };

      const planned = placeFor(displayName);
      try {
        validateManifest(configPath, withInstance(manifest, buildAgent(planned, { port: candidatePort }), pinned));
      } catch (error) {
        throw new FlowError(400, 'invalid_manifest', { message: String(error?.message ?? error) });
      }

      // The binding's files wait in a staging dir until the instance is saved.
      fs.mkdirSync(superagentHome(env), { recursive: true, mode: 0o700 });
      const stagingDir = fs.mkdtempSync(path.join(superagentHome(env), '.staging-'));
      const registrations = new OVRegistrations();
      let ownedOvConfig = null;
      const cleanup = async () => {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        if (ownedOvConfig) fs.rmSync(ownedOvConfig, { force: true });
        await registrations.discard({ fetchImpl }).catch(() => {});
      };
      // Makes the instance's OpenViking config, once, by the name it turns out
      // to have. `ownedOvConfig` is set only after the exclusive creation, so
      // that a racing writer never deletes another request's file.
      let place = null;
      const make = async (name, profiles) => {
        place = placeFor(larkDisplayName(name) || displayName, profiles);
        let config;
        for (let left = typedId ? 0 : 3; !config; left -= 1) {
          try {
            config = await instanceOvConfig({ detected: detectedOv, instanceId: place.id, fetchImpl, registrations });
          } catch (error) {
            if (!(error instanceof OVRegistrationError)) throw error;
            // OpenViking has a user of that name already: another id will do.
            if (!error.taken || left <= 0) throw new FlowError(502, 'ov_register_failed', { message: error.message });
            taken.push(place.id);
            place = placeFor(place.displayName, profiles);
          }
        }
        try {
          writeInstanceOvConfig({ config, target: place.ovConfig, exclusive: true });
        } catch (error) {
          if (error?.code === 'EEXIST') throw new FlowError(409, 'manifest_conflict');
          throw error;
        }
        ownedOvConfig = place.ovConfig;
        const recheck = await detectors.openViking({ env, homeDir, fetchImpl, configPath: ownedOvConfig });
        if (!recheck?.usable) {
          throw new FlowError(503, 'ov_unavailable', { message: recheck?.reason || 'OpenViking check failed' });
        }
        return `superagent-${place.id}`;
      };

      try {
        if (channelType !== 'lark') await make();
        handedOff = true;
        return await channelFlows.startBindingFlow({
          mode: 'new-instance',
          instanceId: planned.id,
          displayName,
          dataDir: stagingDir,
          channelType,
          validated: validatedChannel,
          resolveProfile: make,
          larkCliBin,
          reservation: release,
          onCleanup: cleanup,
          onCommit: async (bound) => {
            const { value: latestManifest } = readManifest(env);
            if (body.revision && manifestRevision(latestManifest) !== body.revision) {
              throw new FlowError(409, 'manifest_conflict');
            }
            if (!place) await make(bound?.appName);
            const { id, dataDir, workspace } = place;

            // Move staged connector files into final dataDir and create workspace.
            moveDirectoryContents(stagingDir, dataDir);
            fs.rmSync(stagingDir, { recursive: true, force: true });
            fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });

            if (dshDraft) {
              await dsh.write({
                dataDir,
                draft: dshDraft,
                bin: runtime.bin || 'dsh',
                env: probeEnv,
                dshHomeMode: 'isolated',
                homeDir,
              });
            }

            // Without a soul it gets the role its access goes with, as in the
            // terminal setup: a bot with only its own access is a Q&A assistant,
            // any other an AI colleague.
            let text = kept;
            try {
              if (!text) text = await soul.read({ configPath: ownedOvConfig, uri: OV_SOUL_URI });
              if (!text?.trim()) {
                text = rolePresetText(validatedChannel.access === 'bot' ? 'qa' : 'colleague');
                await soul.write({ configPath: ownedOvConfig, uri: OV_SOUL_URI, content: text });
              }
            } catch {
              // Non-fatal, as in setup.mjs. A soul that cannot be read is left alone.
            }
            const seededRole = soulRole(text);
            // One AI colleague on a machine stores its owner's meeting notes.
            const meetingNotes = channelType === 'lark' && validatedChannel.access !== 'bot' && seededRole !== 'qa' && !agents.some((agent) => agent.meetingNotes);
            const finalAgent = buildAgent(place, { port: await allocate(latestManifest), bound, meetingNotes });

            // Write default listen.json based on the role.
            const listenLevel = seededRole === 'qa' ? 'all' : 'mention';
            try {
              updateListenFile(path.join(dataDir, 'listen.json'), (value) => { value['*'] = listenLevel; }, { judge: false });
            } catch {
              // Non-fatal fallback; daemon initializes default listen config on start.
            }

            writeManifest(configPath, withInstance(latestManifest, finalAgent, pinned), { expected: latestManifest });
            // What the first start's onboarding goes by, as setup leaves it.
            try { writeOnboardingSeed(dataDir, { role: seededRole }); } catch {}
            registrations.keep(ownedOvConfig);
            ownedOvConfig = null; // Committed — do not delete in cleanup.
            try { saveOVConnection(detectedOv, { env, homeDir }); } catch {}

            const started = channelFlows.startServiceJob('start', id);
            return {
              instanceId: id,
              connectorId: channelType,
              displayName: finalAgent.displayName,
              primary: true,
              // A user made for it has a key its owner has not seen: said
              // where it is, not what it is.
              ...(identityMode === 'register'
                ? { memoryUser: { user: readOVConfig(finalAgent.ovConfig).user, file: shortenHome(finalAgent.ovConfig, homeDir) } } : {}),
              ...started,
            };
          },
        });
      } catch (error) {
        await cleanup();
        throw error;
      }
    } finally {
      if (!handedOff) release();
    }
  }

  return {
    preflight,
    checkOv,
    checkDsh,
    startCreateFlow,
    readFlow: (id, { version = null } = {}) => channelFlows.readFlow(id, { mode: 'new-instance', version }),
    submitFlowInput: (id, body) => channelFlows.submitFlowInput(id, body, { mode: 'new-instance' }),
    cancelFlow: (id) => channelFlows.cancelFlow(id, { mode: 'new-instance' }),
  };
}
