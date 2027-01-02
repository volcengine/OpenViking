// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The pure half of adding a DSH model route: what a route id, a model id and a
// credential reference may look like, and the settings operation that adds a
// model. Nothing here spawns a process, writes a file or prompts.

import { t } from './i18n.mjs';
// This module only ever writes a DSH configuration, so it validates with
// the rule the DSH path of `/model` applies — the wider one, which admits the
// `+` a real dsh serves. Every other runtime keeps the narrower shared rule.
import { DSH_MODEL_ID_PATTERN } from '../../daemon/src/runtime-catalog.mjs';

// The wire protocols DSH's llm-pi-ai adapter serves.
const PROTOCOLS = Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages']);
// Same shape the host plugin enforces for a credential reference.
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A route key is a settings dict key: one label, never a `provider/model` id.
const ROUTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The model half of `<route>/<model>`. The grammar lives in runtime-catalog so
// the model wizard and `/model` cannot disagree about which ids are legal.

class UsageError extends Error {}

export function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The conventional credential reference of a route, as the DSH models page
 * derives it: `deepseek` → `DEEPSEEK_API_KEY`.
 * @param {string} route - provider route id.
 * @returns {string} a POSIX shell identifier usable as a credential reference.
 */
export function deriveKeyRef(route) {
  const slug = String(route).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const derived = slug ? `${slug}_API_KEY` : 'ROUTE_API_KEY';
  return /^[A-Za-z_]/.test(derived) ? derived : `ROUTE_${derived}`;
}

// The configured routes that resolve a reference, in configuration order.
function holdersOf(providers, ref) {
  return Object.entries(plainObject(providers) ? providers : {})
    .filter(([, profile]) => ref && text(profile?.apiKeyEnv) === ref)
    .map(([route]) => route);
}

/**
 * Split a `provider/model` id at its FIRST slash: the model id may contain
 * slashes (`openrouter/deepseek/deepseek-chat`), the route never may.
 * @param {string} value - the id as typed.
 * @returns {{route: string, model: string}} the two halves.
 */
function parseModelId(value) {
  const raw = text(value);
  const slash = raw.indexOf('/');
  if (slash <= 0 || slash === raw.length - 1) {
    throw new UsageError(t(`要写成 <route>/<model>，例如 deepseek/deepseek-chat；收到 "${raw}"`,
      `Expected <route>/<model>, e.g. deepseek/deepseek-chat; got "${raw}"`));
  }
  const route = raw.slice(0, slash);
  routeProblem(route);
  return { route, model: modelProblem(raw.slice(slash + 1), raw) };
}

// The one bound the grammar states, read out of the pattern itself so the CLI
// cannot drift from the rule `/model` applies on the DSH path.
const MODEL_ID_MAX_LENGTH = Number(/\{1,(\d+)\}/.exec(DSH_MODEL_ID_PATTERN.source)?.[1]) || 256;

// A model id reaches DSH as a settings value, so it is validated before any
// process starts rather than by the service that would refuse the whole write.
//
// The bound belongs to the COMPLETE id, not to the model half: `/model` tests
// the whole argument against the grammar (commands.mjs), so measuring only
// `<model>` here accepted a 256-character half that, with a route in front of
// it, produced an id no one could select. The charset still belongs to the half,
// so a bad character is reported against the part that carries it.
function modelProblem(model, fullId = model) {
  if (DSH_MODEL_ID_PATTERN.test(fullId)) return model;
  if (DSH_MODEL_ID_PATTERN.test(model)) {
    throw new UsageError(t(
      `完整 model id 太长：${fullId} 有 ${fullId.length} 个字符，<route>/<model> 合计最多 ${MODEL_ID_MAX_LENGTH} 个。/model 用的是同一条规则，这样的 ID 写进去也选不了。`,
      `The complete model id is too long: ${fullId} is ${fullId.length} characters, while <route>/<model> may be at most ${MODEL_ID_MAX_LENGTH}. /model applies the same rule, so an id this long could be written but never selected.`));
  }
  throw new UsageError(t(
    `model ${model} 不合法：只能用字母、数字和 . _ : @ + / [ ] -，且完整 <route>/<model> 最长 ${MODEL_ID_MAX_LENGTH} 个字符。`
    + `DSH 能服务更多字符（空格、#、非 ASCII），但 OpenViking SuperAgent 的 /model 只接受这一组；若你已有这类 ID，它仍留在配置里，用 /model 暂时选不了。`,
    `Invalid model name ${model}: use letters, digits and . _ : @ + / [ ] -, and keep the complete <route>/<model> within ${MODEL_ID_MAX_LENGTH} characters. `
    + 'DSH serves more characters than this (spaces, #, non-ASCII), but OpenViking SuperAgent\'s /model accepts only this set; an existing id of that kind stays in your configuration and cannot be selected from /model yet.'));
}

function routeProblem(route) {
  if (!ROUTE_PATTERN.test(route)) {
    throw new UsageError(t(`route id ${route} 不合法：只能用字母、数字、点、下划线和短横线，且不能以符号开头`,
      `Invalid route name ${route}: use letters, digits, dots, underscores and hyphens, starting with a letter or digit`));
  }
  return route;
}

/**
 * Why a route id cannot be used, or null when it can.
 *
 * Exported for the setup wizard, which asks for a route id in a text prompt and
 * has to refuse a bad one there: the rule belongs to this module so the prompt
 * and the write can never disagree about which names are legal.
 * @param {string} route - the route id as typed.
 * @returns {string|null} the message to show, or null.
 */
export function routeIdProblem(route) {
  try { routeProblem(text(route)); return null; } catch (error) { return error.message; }
}

/**
 * Why a `<route>/<model>` pair cannot be selected, or null when it can.
 * The complete id is measured, exactly as the wizard and `/model` measure it.
 * @param {string} route - the route id.
 * @param {string} model - the model half as typed (may contain `/`).
 * @returns {string|null} the message to show, or null.
 */
export function modelIdProblem(route, model) {
  try { parseModelId(`${text(route)}/${typeof model === 'string' ? model : ''}`); return null; } catch (error) { return error.message; }
}

/**
 * Why a credential reference cannot be used, or null when it can.
 * @param {string} ref - the reference as typed.
 * @returns {string|null} the message to show, or null.
 */
export function credentialRefProblem(ref) {
  try { credentialRef(ref); return null; } catch (error) { return error.message; }
}

/**
 * Build the operations that make a model write an idempotent upsert.
 *
 * The current resolved profile is the base, so fields this command does not
 * name (compat, headers, capacities, other models) survive the write. One
 * `set` at `providers.<route>` is what the settings service takes; the CLI
 * itself never sees or writes the YAML document.
 * @param {object|undefined} providers - current resolved providers dict.
 * @param {object} spec - the route/model spec to merge.
 * @returns {Array<object>} settings path operations.
 */
export function addModelOps(providers, spec) {
  // The grammar is enforced here, not only in the wizard's prompts. This is the
  // write seam (`writeModelDraft` and `setup` both reach it), so a caller that
  // skips the prompts -- or a future one that does -- cannot land a route id the
  // CLI could no longer address, a model id `/model` would reject, or a base URL
  // the protocol cannot use. Each helper throws the same message the prompt shows.
  routeProblem(text(spec.route));
  parseModelId(`${text(spec.route)}/${text(spec.model)}`);
  credentialRef(spec.keyEnv);
  if (spec.baseURL !== null && spec.baseURL !== undefined) {
    let protocol = null;
    try { protocol = new URL(String(spec.baseURL)).protocol; } catch { protocol = null; }
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw new UsageError(t(`网关地址 ${spec.baseURL} 不合法：要写成 http(s) 地址`,
        `Invalid gateway URL ${spec.baseURL}: expected an http(s) address`));
    }
  }
  const existing = plainObject(providers) && plainObject(providers[spec.route]) ? providers[spec.route] : null;
  const profile = existing ? structuredClone(existing) : {};
  if (spec.api !== null) profile.api = spec.api;
  if (spec.baseURL !== null) profile.baseURL = spec.baseURL;
  if (!text(profile.api)) profile.api = PROTOCOLS[0];
  if (!text(profile.baseURL)) {
    throw new UsageError(t(`route ${spec.route} 还没有 baseURL：添加 model 时请填网关地址`,
      `Route ${spec.route} has no baseURL yet: fill in the gateway URL when adding the model`));
  }
  // Two routes on one reference would silently authenticate with one secret.
  const others = holdersOf(providers, text(spec.keyEnv)).filter((holder) => holder !== spec.route);
  if (others.length) {
    throw new UsageError(t(
      `credential reference ${spec.keyEnv} 已经被 ${others.join('、')} 解析，两个 route 不能共用同一个 reference：`
      + `那样一个 route 会带上另一个的密钥。换一个 reference。`,
      `The reference ${spec.keyEnv} is already resolved by ${others.join(', ')}; two routes may not share one reference, `
      + 'because one of them would then send the other\'s secret. Pick another reference.'));
  }
  profile.apiKeyEnv = spec.keyEnv;
  if (spec.name !== null && !existing) profile.displayName = spec.name;

  const models = Array.isArray(profile.models) ? [...profile.models] : [];
  const index = models.findIndex((entry) => plainObject(entry) && entry.id === spec.model);
  const entry = index >= 0 && plainObject(models[index]) ? { ...models[index] } : { id: spec.model };
  entry.id = spec.model;
  if (spec.name !== null) entry.name = spec.name;
  if (index >= 0) models[index] = entry;
  else models.push(entry);
  profile.models = models;
  return [{ op: 'set', path: ['providers', spec.route], value: profile }];
}

function credentialRef(value) {
  const ref = text(value);
  if (!REF_PATTERN.test(ref)) {
    // `REF=secret` puts the secret in the reference position, so only the part
    // before an `=` is shown.
    const shown = ref.includes('=') ? `${ref.slice(0, ref.indexOf('='))}=…` : ref;
    throw new UsageError(t(`credential reference ${shown || '(空)'} 不合法：只能用字母、数字、下划线，且不能以数字开头`,
      `Invalid credential reference ${shown || '(empty)'}: use letters, digits and underscores, not starting with a digit`));
  }
  return ref;
}
