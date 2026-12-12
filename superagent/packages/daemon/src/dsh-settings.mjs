// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// The one settings surface (SPEC §10 D7). DSH's `llm-pi-ai` document is the
// only source of truth, and only DSH's settings service may write it: the
// daemon endpoint, the short-lived control process and the 0.2.x migration all
// send the same bridge calls, so their method names and namespace live here.

export const DSH_SETTINGS_NS = 'llm-pi-ai';

/** A settings operation refused by DSH, or a caller's malformed request. */
export class DshSettingsFailure extends Error {
  constructor(message, { code = null, data = undefined, stderr = '', cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = new.target.name;
    if (code !== null) this.code = code;
    if (data !== undefined) this.data = data;
    this.stderr = stderr;
  }
}

// One bridge request per operation. A caller supplies only what varies — the
// operations, a credential, a namespace — and never spells the method itself.
const CALLS = Object.freeze({
  hello: ['superagent/hello', () => ({})],
  describe: ['superagent/settings/describe', ({ ns = DSH_SETTINGS_NS } = {}) => ({ ns })],
  mutate: ['superagent/settings/mutate', ({ ns = DSH_SETTINGS_NS, ops, expectedRevision } = {}) => ({
    ns, ops,
    ...(Number.isSafeInteger(expectedRevision) ? { expectedRevision } : {}),
  })],
  credentialsSet: ['superagent/credentials/set', ({ ref, value }) => ({ ref, value })],
  credentialsUnset: ['superagent/credentials/unset', ({ ref }) => ({ ref })],
  models: ['superagent/llm/models', () => ({})],
});

/** The `{ method, params }` of one settings operation; an unknown name is a caller bug. */
export function dshSettingsRequest(name, args = {}) {
  const call = CALLS[name];
  if (!call) throw new TypeError(`unknown DSH settings operation: ${String(name)}`);
  return { method: call[0], params: call[1](args) };
}

/** The settings commands both transports answer; each maps one to its wire. */
export class DshSettingsSession {
  describeSettings() { return this._settings('describe'); }

  mutateSettings(ops, expectedRevision) {
    if (!Array.isArray(ops) || ops.length === 0) throw this._settingsError('no settings operations were generated');
    return this._settings('mutate', { ops, expectedRevision });
  }

  setCredential(ref, value) { return this._settings('credentialsSet', { ref, value }); }

  unsetCredential(ref) { return this._settings('credentialsUnset', { ref }); }

  listModels() { return this._settings('models'); }
}
