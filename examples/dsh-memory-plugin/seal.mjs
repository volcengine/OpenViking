/**
 * DSH adapter for plugin-side secret sealing (`sealSecrets`, `enrollToolSecrets`).
 *
 * The shared core (`shared/seal-core.mjs`) talks to the OpenViking server's seal
 * endpoint and checks its answers. This module decides only where DeepSeek
 * Harness calls it and what the model sees when sealing fails:
 *
 * - Tool results: string leaves are sealed into `{{ov_privacy:...}}` references
 *   (enrolling new tool secrets only when `enrollToolSecrets` is on). On failure
 *   the model gets the withheld text instead of the output, never the original.
 * - Injected recall context: the context string is sealed before `host.emit`
 *   builds the message. On failure the context is omitted (`null`), so an
 *   unsealed string is never injected into the conversation.
 *
 * Tool arguments are left as the model wrote them: OpenViking tools understand
 * references themselves, and other tools are guided to `ov privacy run`.
 *
 * Nothing here logs a text, a value or a server response.
 */

import {
  createSealPolicy,
  sealTexts,
  sealValue,
  withheld,
  whyNotSealed,
} from "./shared/seal-core.mjs";
import { createOvHttp } from "./shared/ov-http.mjs";
import { featureStatus, healthVersion } from "./shared/server-features.mjs";

const SEAL_TIMEOUT_MS = 30000;

/**
 * Build one `post` for `seal-core` over the shared OpenViking HTTP client.
 * `fetchJSON` resolves `{ ok, status, result, error }` without throwing; status 0
 * means no answer arrived, which `seal-core` expects as a rejection.
 */
function createSealPost(fetchJSON, { timeoutMs = SEAL_TIMEOUT_MS } = {}) {
  return async (path, body) => {
    const res = await fetchJSON(path, { method: "POST", body: JSON.stringify(body) }, { timeoutMs });
    if (!res || !res.status) {
      const error = new Error(res?.error?.message || "no answer");
      if (res?.error?.aborted || res?.error?.name === "AbortError") {
        error.name = "AbortError";
        error.aborted = true;
      }
      throw error;
    }
    const json = res.ok ? { status: "ok", result: res.result } : { status: "error", error: res.error };
    return { status: res.status, json };
  };
}

/**
 * `configFor(cwd)` is the plugin's per-directory resolved config. Clients are
 * keyed by the resolved config object so no credential string is held in a map
 * key; `createSealPolicy` asks the server again until it can seal.
 */
export function createDshSealing({ configFor }) {
  const clients = new WeakMap();
  const clientFor = cwd => {
    const cfg = configFor(cwd);
    let client = clients.get(cfg);
    if (!client) {
      const fetchJSON = createOvHttp(cfg, { defaultTimeoutMs: SEAL_TIMEOUT_MS });
      const send = createSealPolicy({
        check: async () => featureStatus("privacy_seal", await healthVersion(fetchJSON)),
      }).guard(createSealPost(fetchJSON));
      client = { cfg, send };
      clients.set(cfg, client);
    }
    return client;
  };

  /** Seal one recall context string, or return `null` to omit it on failure. */
  async function sealText(text, session) {
    const { cfg, send } = clientFor(session?.header?.cwd || process.cwd());
    if (!cfg.sealSecrets) return text;
    try {
      const { texts } = await sealTexts(send, [{ text, enroll: false }]);
      return texts[0].text;
    } catch {
      return null;
    }
  }

  /** Seal a tool result for the model, or return a withheld error result. */
  async function sealToolResult(result, session, { allowed = true } = {}) {
    const { cfg, send } = clientFor(session?.header?.cwd || process.cwd());
    if (!cfg.sealSecrets || !allowed) return result;
    try {
      const { value } = await sealValue(send, result, { enroll: cfg.enrollToolSecrets === true });
      return value;
    } catch (error) {
      const text = withheld(whyNotSealed(error));
      return { isError: true, value: { withheld: true }, content: [{ type: "text", text }] };
    }
  }

  return { sealText, sealToolResult };
}
