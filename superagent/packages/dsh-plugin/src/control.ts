// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// Models, model settings and credentials, over DSH's own services. Services are
// resolved per request, so a method called before one activates still answers
// once it does.

import { invalid, ProtocolError, requireService, trimmed } from './protocol.ts';
import type { DshAgent, ModelSelection } from './types.ts';

// The only settings namespace SuperAgent may write. DSH's models page owns the
// same one, so both edit one document.
const SETTINGS_NS = 'llm-pi-ai';

// A single provider query may hit the network when the route follows an
// endpoint listing (deepseek-official does by default). The list is best-effort
// per route, so one hung provider must not hold the whole answer.
const MODELS_ROUTE_TIMEOUT_MS = 10_000;
// One model's capability metadata is a local lookup in DSH, but the adapter
// behind it is not: a route whose endpoint never answers must not hold the
// caller, and no answer may be written after it gave up.
const MODEL_INFO_TIMEOUT_MS = 10_000;
// The efforts of a whole catalogue: a few lookups at a time, and those not
// answered by then are reported as unknown.
const EFFORTS_CONCURRENCY = 4;
const EFFORTS_BUDGET_MS = 30_000;

// Mirrors @deepseek-ai/dsh-credentials `REF_PATTERN` (credentialRef). Checked
// before writing because credentials-local's own set() does not, and an
// invalid reference would corrupt the document on its next read.
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/;

function credentialRef(params: Record<string, any>): string {
  const ref = trimmed(params.ref);
  if (!CREDENTIAL_REF.test(ref)) throw invalid('ref must be a POSIX shell identifier');
  return ref;
}

function settingsNamespace(params: Record<string, any>): string {
  const ns = trimmed(params.ns) || SETTINGS_NS;
  if (ns !== SETTINGS_NS) throw invalid(`unsupported settings namespace: ${ns}`);
  return ns;
}

export function modelSelection(params: Record<string, any>): ModelSelection {
  const provider = trimmed(params.provider);
  const model = trimmed(params.model);
  if (!provider || !model) throw invalid('provider and model must be non-empty strings');
  const effort = params.reasoningEffort;
  if (effort !== undefined && (typeof effort !== 'string' || effort.length === 0)) {
    throw invalid('reasoningEffort must be a non-empty string');
  }
  return { provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) };
}

// Race a lookup against a local bound. The underlying call accepts no signal,
// so it keeps running; the handled branch keeps its late rejection from
// surfacing as an unhandled one.
function withTimeout<T>(promise: Promise<T> | T, ms: number, label: string): Promise<T> {
  const guarded = Promise.resolve(promise);
  guarded.catch(() => {});
  let timer: NodeJS.Timeout;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(new Error(`${label} timed out after ${ms}ms`), { code: 'BRIDGE_TIMEOUT' }));
    }, ms);
    timer.unref();
  });
  return Promise.race([guarded, expired]).finally(() => clearTimeout(timer));
}

/**
 * Configured credential reference per provider route. Read from the same
 * settings document the models page writes, so this reports what the adapter
 * will actually resolve instead of guessing from environment names.
 */
function credentialRefs(settings: any): Map<string, string> {
  const refs = new Map<string, string>();
  if (!settings) return refs;
  try {
    const descriptor = settings.describe({ redactSecrets: true }).find((row: any) => row.ns === SETTINGS_NS);
    const providers = descriptor?.value?.providers;
    if (!providers || typeof providers !== 'object') return refs;
    for (const [route, profile] of Object.entries<any>(providers)) {
      const ref = profile?.apiKeyEnv;
      if (typeof ref === 'string' && ref) refs.set(route, ref);
    }
  } catch {
    // Credential enrichment is advisory; a settings failure must not blank the
    // model list.
  }
  return refs;
}

/**
 * Three-state credential state for one reference. A `null` presence alone could
 * not distinguish "the credentials service has not activated yet" from "this
 * route has no credential", and the catalogue is what explains a route whose
 * models are hidden; so the read never fails the list and says instead whether
 * the answer is known.
 */
async function credentialPresence(credentials: any, ref: string): Promise<{ present: boolean | null; known: boolean }> {
  if (!credentials) return { present: null, known: false };
  try {
    return { present: (await credentials.describe(ref))?.configured === true, known: true };
  } catch {
    return { present: null, known: false };
  }
}

export interface CatalogueModel { id: string; name: string; inputModalities: string[] | null; efforts: string[] | null }

export class ModelControl {
  private readonly ctx: any;
  private readonly modelsTimeoutMs: number;
  private readonly modelInfoTimeoutMs: number;
  private readonly effortsBudgetMs: number;

  constructor(ctx: any, {
    modelsTimeoutMs = MODELS_ROUTE_TIMEOUT_MS, modelInfoTimeoutMs = MODEL_INFO_TIMEOUT_MS, effortsBudgetMs = EFFORTS_BUDGET_MS,
  } = {}) {
    this.ctx = ctx;
    this.modelsTimeoutMs = modelsTimeoutMs;
    this.modelInfoTimeoutMs = modelInfoTimeoutMs;
    this.effortsBudgetMs = effortsBudgetMs;
  }

  /** Every route with its models, and with `efforts: true` what each model offers (null: not known). */
  async models({ efforts = false }: Record<string, any> = {}): Promise<{ providers: any[] }> {
    const llm = requireService(this.ctx, 'llm');
    const settings = this.ctx.get('settings') ?? null;
    const credentials = this.ctx.get('credentials') ?? null;
    const refs = credentialRefs(settings);
    // Routes are queried together: each carries its own bound, so N routes
    // cannot multiply into a wait longer than the caller's request timeout.
    const providers = await Promise.all(llm.listProviders().map(async (route: any) => {
      const entry: any = { provider: route.id, name: route.name ?? route.id, models: [], error: null, credential: null };
      const ref = refs.get(route.id);
      if (ref) entry.credential = { ref, ...(await credentialPresence(credentials, ref)) };
      try {
        const models: any[] = await withTimeout(llm.listModels(route.id), this.modelsTimeoutMs, `listModels(${route.id})`);
        entry.models = models.map((model): CatalogueModel => ({
          id: model.id,
          name: model.name,
          inputModalities: model.inputModalities === undefined ? null : [...model.inputModalities],
          efforts: null,
        }));
      } catch (error: any) {
        entry.error = {
          code: error?.code === undefined ? 'BRIDGE_ERROR' : String(error.code),
          message: error instanceof Error ? error.message : String(error),
        };
      }
      return entry;
    }));
    if (efforts === true) await this.addEfforts(providers);
    return { providers };
  }

  private async addEfforts(providers: any[]): Promise<void> {
    const queue = providers.flatMap((route) => route.models.map((model: CatalogueModel) => ({ provider: route.provider, model })));
    const deadline = Date.now() + this.effortsBudgetMs;
    await Promise.all(Array.from({ length: Math.min(EFFORTS_CONCURRENCY, queue.length) }, async () => {
      for (let next = queue.shift(); next && Date.now() < deadline; next = queue.shift()) {
        try {
          const info = await this.modelInfo({ provider: next.provider, model: next.model.id });
          next.model.efforts = (info?.reasoning?.efforts ?? []).map((effort: any) => effort.id);
        } catch { /* stays unknown */ }
      }
    }));
  }

  async modelInfo(params: Record<string, any>): Promise<any> {
    const { provider, model } = modelSelection({ provider: params.provider, model: params.model });
    const llm = requireService(this.ctx, 'llm');
    return withTimeout(llm.resolveModelInfo(provider, model), this.modelInfoTimeoutMs, `resolveModelInfo(${provider}/${model})`);
  }

  async selectModel(agent: DshAgent, params: Record<string, any>) {
    const selection = modelSelection(params);
    if (typeof agent.model?.select !== 'function') throw new ProtocolError(-32603, 'session does not expose model selection');
    // Validation and recording are separate: resolveCallConfig materializes
    // adapter defaults (an effort, maxTokens), and recording those would pin a
    // default as the caller's choice. What DSH stores is the request.
    await requireService(this.ctx, 'llm').resolveCallConfig(selection);
    agent.model.select(selection);
    return { provider: selection.provider, model: selection.model, reasoningEffort: selection.reasoningEffort ?? null };
  }

  describeSettings(params: Record<string, any>) {
    const ns = settingsNamespace(params);
    const descriptor = requireService(this.ctx, 'settings').describe({ redactSecrets: true }).find((row: any) => row.ns === ns);
    return { ns, descriptor: descriptor ?? null };
  }

  async mutateSettings(params: Record<string, any>) {
    const ns = settingsNamespace(params);
    if (!Array.isArray(params.ops) || params.ops.length === 0) throw invalid('ops must be a non-empty array');
    await requireService(this.ctx, 'settings').mutate(ns, params.ops, params.expectedRevision);
    return { ok: true };
  }

  async setCredential(params: Record<string, any>) {
    const ref = credentialRef(params);
    if (typeof params.value !== 'string' || params.value.length === 0) {
      throw invalid('value must be a non-empty string; use unset to remove one');
    }
    // Never echo the value: this error surface reaches logs and chat.
    await requireService(this.ctx, 'credentials').set(ref, params.value);
    return { ok: true };
  }

  async unsetCredential(params: Record<string, any>) {
    await requireService(this.ctx, 'credentials').unset(credentialRef(params));
    return { ok: true };
  }
}
