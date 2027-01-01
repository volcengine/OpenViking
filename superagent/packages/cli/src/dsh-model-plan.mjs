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
export const PROTOCOLS = Object.freeze(['openai-completions', 'openai-responses', 'anthropic-messages']);
// Same shape the bridge enforces for a credential reference.
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
// A route key is a settings dict key: one label, never a `provider/model` id.
const ROUTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The model half of `<route>/<model>`. The grammar lives in runtime-catalog so
// the model wizard and `/model` cannot disagree about which ids are legal.

export class UsageError extends Error {}

export function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The conventional credential reference of a route, as the DSH models page
 * derives it: `deepseek` → `DEEPSEEK_API_KEY`.
 *
 * This is only the *starting point*. The mapping is many-to-one — `foo-bar`,
 * `foo_bar` and `foo.bar` all collapse to `FOO_BAR_API_KEY` — so a caller must
 * never treat it as the assignment: `KeyRefAllocator.claim` is what decides.
 * @param {string} route - provider route id.
 * @returns {string} a POSIX shell identifier usable as a credential reference.
 */
export function deriveKeyRef(route) {
  const slug = String(route).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  const derived = slug ? `${slug}_API_KEY` : 'ROUTE_API_KEY';
  return /^[A-Za-z_]/.test(derived) ? derived : `ROUTE_${derived}`;
}

/**
 * Allocate credential references without ever handing the same name to two
 * routes, and without ever writing a name somebody may already be using.
 *
 * The readable slug stays on its first owner, which keeps the common case
 * (`deepseek` → `DEEPSEEK_API_KEY`) exactly as documented. Every later claimant
 * gets the smallest free `_2`, `_3`, … suffix, and the note names the route
 * that already holds the name so the operator can see the disambiguation.
 *
 * Two entry points, because the two callers have different contracts:
 * `claim` is for a route that only *names* a reference (the add wizard), so a route
 * keeping its own reference is idempotent; `claimFresh` is for a reference a
 * value is *written* under (the migration), where the invariant is stricter —
 * see `claimFresh`.
 *
 * A reference is "taken" when a configured route resolves it or when the
 * credential store already holds a value under it. The second half is what
 * makes "this run created the reference" a fact instead of a guess: a name the
 * store already had is never adopted, so a failure path can delete exactly the
 * names it wrote and nothing else.
 */
class KeyRefAllocator {
  /**
   * @param {object|undefined} providers - the routes already configured, so a
   *   live reference is never handed to a different route.
   * @param {string[]} notes - the plan's note sink.
   * @param {object} [options] - `stored`, the references the credential store
   *   already holds a value under.
   */
  constructor(providers, notes, { stored = [] } = {}) {
    this.notes = notes;
    // reference → every route that resolves it. A shared reference has more
    // than one, which is exactly the state that must never be written.
    this.holders = new Map();
    for (const [route, profile] of Object.entries(plainObject(providers) ? providers : {})) {
      const ref = text(profile?.apiKeyEnv);
      if (ref) this.#hold(ref, route);
    }
    this.stored = new Set(stored);
  }

  /**
   * Record a reference a route names explicitly (`apiKey: "$NAME"`), so a
   * derived name can never be handed to a second route that would then
   * resolve the first route's secret.
   * @param {string} ref - the reference the document names.
   * @param {string} route - the route that names it.
   */
  reserve(ref, route) {
    if (!this.holders.has(ref)) this.#hold(ref, route);
  }

  /**
   * The routes that resolve a reference, so a message can name the owner.
   * @param {string} ref - the reference.
   * @returns {string[]} routes, in configuration order.
   */
  holdersOf(ref) {
    return this.holders.get(ref) ?? [];
  }

  /** Whether writing this reference would change what a configured route resolves. */
  isLive(ref) {
    return this.holdersOf(ref).length > 0;
  }

  /** Whether this reference already exists at all: a route resolves it, or a value is stored. */
  isTaken(ref) {
    return this.isLive(ref) || this.stored.has(ref);
  }

  /**
   * The reference a route may merely *name*, allocating a fresh one when its
   * conventional name belongs to somebody else. The route's own reference is
   * not a collision with itself, so repeating the write is idempotent.
   * @param {string} route - the route being described.
   * @returns {string} a reference no other route claims.
   */
  claim(route) {
    const preferred = deriveKeyRef(route);
    const holders = this.holdersOf(preferred);
    if (holders.length === 0 || (holders.length === 1 && holders[0] === route)) {
      this.#hold(preferred, route);
      return preferred;
    }
    const chosen = this.#freeName(preferred);
    this.notes.push(t(
      `${route}：credential reference ${preferred} 已被 ${holders.join('、')} 使用，改用 ${chosen}`,
      `${route}: the reference ${preferred} is already used by ${holders.join(', ')}; using ${chosen} instead`));
    this.#hold(chosen, route);
    return chosen;
  }

  // The smallest untaken `<base>_<n>`, so a document's references stay
  // readable instead of carrying a hash nobody can retype.
  #freeName(base) {
    for (let index = 2; ; index += 1) {
      const candidate = `${base}_${index}`;
      if (!this.isTaken(candidate)) return candidate;
    }
  }

  #hold(ref, route) {
    if (!this.holders.has(ref)) this.holders.set(ref, []);
    const routes = this.holders.get(ref);
    if (!routes.includes(route)) routes.push(route);
  }
}

/**
 * Split a `provider/model` id at its FIRST slash: the model id may contain
 * slashes (`openrouter/deepseek/deepseek-chat`), the route never may.
 * @param {string} value - the id as typed.
 * @returns {{route: string, model: string}} the two halves.
 */
export function parseModelId(value) {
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

export function routeProblem(route) {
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
 * and the wizard/`remove` can never disagree about which names are legal.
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
 * A new route's reference is allocated the same way a migration allocates one:
 * the conventional `<ROUTE>_API_KEY` is only taken when no other route already
 * resolves it, because two routes sharing a reference means one of them sends
 * the other's secret.
 * @param {object|undefined} providers - current resolved providers dict.
 * @param {object} spec - the route/model spec to merge.
 * @param {object} [options] - `notes`, the sink for a disambiguation message.
 * @returns {Array<object>} settings path operations.
 */
export function addModelOps(providers, spec, { notes = [] } = {}) {
  // The grammar is enforced here, not only in the wizard's prompts. This is the
  // write seam (`writeModelDraft` and `setup` both reach it), so a caller that
  // skips the prompts -- or a future one that does -- cannot land a route id the
  // CLI could no longer address, a model id `/model` would reject, or a base URL
  // the protocol cannot use. Each helper throws the same message the prompt shows.
  routeProblem(text(spec.route));
  parseModelId(`${text(spec.route)}/${text(spec.model)}`);
  if (spec.keyEnv !== null && spec.keyEnv !== undefined) credentialRef(spec.keyEnv);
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
  const allocator = new KeyRefAllocator(providers, notes);
  if (spec.keyEnv !== null) {
    // An explicit reference is a decision, not a guess: if another route already
    // resolves it, the two would silently authenticate with one secret, and a
    // later import of either route would find the name shared. Refusing keeps
    // the operator in charge of a name that is about to mean one secret.
    const others = allocator.holdersOf(spec.keyEnv).filter((holder) => holder !== spec.route);
    if (others.length) {
      throw new UsageError(t(
        `credential reference ${spec.keyEnv} 已经被 ${others.join('、')} 解析，两个 route 不能共用同一个 reference：`
        + `那样一个 route 会带上另一个的密钥。换一个 reference。`,
        `The reference ${spec.keyEnv} is already resolved by ${others.join(', ')}; two routes may not share one reference, `
        + 'because one of them would then send the other\'s secret. Pick another reference.'));
    }
    profile.apiKeyEnv = spec.keyEnv;
  } else if (!existing && !text(profile.apiKeyEnv)) {
    profile.apiKeyEnv = allocator.claim(spec.route);
  }
  // A route that already names a reference another route resolves (hand-edited
  // documents, an older build) is not silently re-pointed — the write is an upsert —
  // but the sharing is said out loud instead of staying invisible.
  const sharedWith = allocator.holdersOf(text(profile.apiKeyEnv)).filter((holder) => holder !== spec.route);
  if (sharedWith.length) {
    notes.push(t(
      `${spec.route}：credential reference ${text(profile.apiKeyEnv)} 同时被 ${sharedWith.join('、')} 解析，两个 route 会用同一个密钥`,
      `${spec.route}: the reference ${text(profile.apiKeyEnv)} is also resolved by ${sharedWith.join(', ')}, so both routes use the same secret`));
  }
  if (spec.name !== null && !existing) profile.displayName = spec.name;

  const models = Array.isArray(profile.models) ? [...profile.models] : [];
  const index = models.findIndex((entry) => plainObject(entry) && entry.id === spec.model);
  const entry = index >= 0 && plainObject(models[index]) ? { ...models[index] } : { id: spec.model };
  entry.id = spec.model;
  if (spec.name !== null) entry.name = spec.name;
  if (spec.input !== null) entry.input = [...spec.input];
  if (spec.contextWindow !== null) entry.contextWindow = spec.contextWindow;
  if (spec.maxTokens !== null) entry.maxTokens = spec.maxTokens;
  if (spec.noReasoning) entry.reasoningEfforts = false;
  if (index >= 0) models[index] = entry;
  else models.push(entry);
  profile.models = models;
  return [{ op: 'set', path: ['providers', spec.route], value: profile }];
}

export function credentialRef(value) {
  const ref = text(value);
  if (!REF_PATTERN.test(ref)) {
    // `key set REF=secret` is the natural mistake, and it puts the secret in the
    // reference position. Quoting the whole token would print it to stderr and
    // into whatever captures stderr, so only the part before an `=` is shown --
    // and that part is what the operator meant to type.
    const shown = ref.includes('=') ? `${ref.slice(0, ref.indexOf('='))}=…` : ref;
    throw new UsageError(t(`credential reference ${shown || '(空)'} 不合法：只能用字母、数字、下划线，且不能以数字开头`,
      `Invalid credential reference ${shown || '(empty)'}: use letters, digits and underscores, not starting with a digit`));
  }
  return ref;
}
