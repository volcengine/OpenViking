// A model outage on the runtime under test and nowhere else: F1C (the
// runtime reports the status) and the rules case P18 (the Core falls back).
//
// The Core retries a turn that failed on a model or network outage once on
// `fallbackRuntime` (`src/notices.mjs` onTurnFailed, tryModelFallback). To see
// that from outside, the suite starts a local HTTP server that answers every
// model request with one status and one body, and points the runtime under
// test at it. Nothing else is touched: the fallback runtime keeps its own
// route, so it answers normally.
//
// Whether a runtime can be put in that state at all depends on its route:
// some runtimes take their model endpoint from the environment, some only
// from a configuration file of their own, and some have no such knob the
// suite could reach. A runtime with no recipe is blocked with the reason in
// its place, and so is one whose gateway is never called.
//
// The outage is an ordinary 429. Its body names the error type and says
// nothing a reader of words could take for an outage: a runtime has to hand
// the Core the status its CLI got (onTurnFailed's `failure`), and the Core
// has to decide on that.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// The outage every request gets: 429 with a body shaped like the error of an
// Anthropic and an OpenAI-compatible endpoint at once. The message holds no
// word the Core reads as recoverable ("rate limit", "too many requests",
// "overloaded") and none it reads as final ("unauthorized", "forbidden").
// Where a fault's configuration files go: /tmp where there is one (short
// socket paths), else the host's temp folder (Windows).
export const FAULT_DIR_PREFIX = path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'sa-it-fault-');

export async function faultGateway({ status = 429, message = 'request rejected by the test gateway' } = {}) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    for await (const chunk of request) void chunk;   // drain, never read
    requests.push({ at: Date.now(), method: request.method, path: request.url });
    response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
    // Gemini's API (agy) reads the status from `error.code` and
    // `error.status`; without them agy reports "Error 0" and no status.
    const gemini = /^\/v1(?:beta|alpha)?\/models\//.test(request.url ?? '');
    const error = gemini ? { code: status, status: 'RESOURCE_EXHAUSTED', message } : { type: 'rate_limit_error', message };
    response.end(JSON.stringify({ type: 'error', error, message }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    requests,
    status,
    message,
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

// Mirror a configuration directory of the operator's into a temporary one,
// symlink by symlink, so the sign-in stays where it is and only the files
// this module writes are the suite's. Same idea as support/host-ov.mjs.
function mirror(from, to, except = []) {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  let entries = [];
  try { entries = fs.readdirSync(from); } catch { return; }
  for (const name of entries) {
    if (except.includes(name)) continue;
    try { fs.symlinkSync(path.join(from, name), path.join(to, name)); } catch { /* already there */ }
  }
}

const home = () => os.homedir();
const dirOf = (variable, fallback) => process.env[variable] || fallback;
const PROVIDER = 'sa_it_fault';
// The model a recipe that defines its own names (Copilot, Droid).
const FAULT_MODEL = 'sa-it-fault';

// runtime id -> how to break that runtime's model requests, and nothing else.
// `breaks` names the runtimes the recipe also disturbs: one of them cannot be
// the fallback. `how` is what the report says when the gateway stays unused.
export const MODEL_FAULT = {
  // The CLI reads its endpoint and its key from the environment
  // (`src/claude.mjs:51-53,342-344`), so nothing of the operator's is touched.
  claude: {
    breaks: ['claude'],
    how: 'ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN in the Core\'s environment',
    build: (gateway) => ({
      env: {
        ANTHROPIC_BASE_URL: gateway.url,
        ANTHROPIC_AUTH_TOKEN: 'sa-it-fault',
        ANTHROPIC_API_KEY: 'sa-it-fault',
        CLAUDE_CODE_MAX_RETRIES: '0',
      },
    }),
  },
  // Only a configuration file names a provider's base url
  // (`$CODEX_HOME/config.toml`, `src/ov-isolation.mjs:76-77`).
  codex: {
    breaks: ['codex'],
    how: 'a model provider in config.toml of a temporary CODEX_HOME',
    build: (gateway, dir) => {
      const source = dirOf('CODEX_HOME', path.join(home(), '.codex'));
      mirror(source, dir, ['config.toml']);
      fs.writeFileSync(path.join(dir, 'config.toml'), [
        `model_provider = "${PROVIDER}"`,
        'request_max_retries = 0',
        'stream_max_retries = 0',
        '',
        `[model_providers.${PROVIDER}]`,
        `name = "${PROVIDER}"`,
        `base_url = "${gateway.url}/v1"`,
        'env_key = "SA_IT_FAULT_KEY"',
        'wire_api = "responses"',
        '',
      ].join('\n'));
      return { env: { CODEX_HOME: dir, SA_IT_FAULT_KEY: 'sa-it-fault' } };
    },
  },
  // A provider in pi's own models.json (`src/pi.mjs:57-66`), which the model
  // id then names.
  pi: {
    breaks: ['pi'],
    how: 'a provider in models.json of a temporary PI_CODING_AGENT_DIR, named by the model id',
    build: (gateway, dir) => piProvider(gateway, dir),
  },
  // The same file as Codex's under another name: `$TRAE_HOME/traecli.toml`
  // (`src/ov-isolation.mjs:78-79`). The sign-in stays in the mirrored `cli`
  // directory; the provider below needs none (traecli 0.217.0).
  traex: {
    breaks: ['traex'],
    how: 'a model provider in traecli.toml of a temporary TRAE_HOME',
    build: (gateway, dir) => {
      mirror(dirOf('TRAE_HOME', path.join(home(), '.trae')), dir, ['traecli.toml']);
      fs.writeFileSync(path.join(dir, 'traecli.toml'), [
        `model_provider = "${PROVIDER}"`,
        '',
        `[model_providers.${PROVIDER}]`,
        `name = "${PROVIDER}"`,
        `base_url = "${gateway.url}/v1"`,
        'env_key = "SA_IT_FAULT_KEY"',
        'wire_api = "responses"',
        '',
      ].join('\n'));
      return { env: { TRAE_HOME: dir, SA_IT_FAULT_KEY: 'sa-it-fault' } };
    },
  },
  dsh: { blocked: 'its model routes live in a profile inside its own config home, written by `ovsa dsh model`, and the suite has not pinned the shape of that file' },
  opencode: { blocked: 'its provider options are copied into a daemon-owned config home, and whether a base url planted in the operator\'s survives that copy is unverified' },
  // Copilot CLI's bring-your-own-model variables (`copilot help
  // providers-env`, 1.0.119): with them and COPILOT_OFFLINE it signs in to
  // nothing and sends every model request to the gateway. The Core passes
  // them through to its child (runtime/child-env.mjs).
  copilot: {
    breaks: ['copilot'],
    how: 'COPILOT_PROVIDER_BASE_URL and COPILOT_OFFLINE in the Core\'s environment, no GitHub sign-in',
    build: (gateway) => ({
      env: {
        COPILOT_OFFLINE: 'true',
        COPILOT_PROVIDER_BASE_URL: `${gateway.url}/v1`,
        COPILOT_PROVIDER_API_KEY: 'sa-it-fault',
        COPILOT_MODEL: FAULT_MODEL,
      },
      // A provider's model is selected as `<provider>/<id>` (the driver's
      // provider is `env`, copilot-runtime.mjs COPILOT_ENV_PROVIDER).
      model: `env/${FAULT_MODEL}`,
    }),
  },
  // The Core copies Droid's home from FACTORY_HOME_OVERRIDE when it is set
  // (ov-isolation.mjs prepareDroidHome), settings.json included. A home of
  // the suite's with one custom model and no sign-in: Droid 0.241.1 runs a
  // custom model with no Factory login at all.
  droid: {
    breaks: ['droid'],
    how: 'a custom model in .factory/settings.json of a FACTORY_HOME_OVERRIDE with no sign-in',
    build: (gateway, dir) => {
      fs.mkdirSync(path.join(dir, '.factory'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(dir, '.factory', 'settings.json'), JSON.stringify({
        customModels: [{
          model: FAULT_MODEL,
          displayName: 'SA IT fault',
          baseUrl: `${gateway.url}/v1`,
          apiKey: 'sa-it-fault',
          provider: 'generic-chat-completion-api',
          maxOutputTokens: 1024,
        }],
      }));
      return { env: { FACTORY_HOME_OVERRIDE: dir }, model: `custom:${FAULT_MODEL}` };
    },
  },
  // A Gemini API key signs agy in with no Google login
  // (runtime/drivers/agy.mjs authMethod), and GOOGLE_GEMINI_BASE_URL sends
  // its model requests to the gateway. A failed request reaches the Core as
  // agy's executor-error line with the status in it (agy 1.5.21). A wrapper
  // on PATH that sets these variables itself (a gateway's launcher) defeats it.
  agy: {
    breaks: ['agy'],
    how: 'GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL in the Core\'s environment, no Google login',
    build: (gateway) => ({ env: { GEMINI_API_KEY: 'sa-it-fault', GOOGLE_GEMINI_BASE_URL: gateway.url } }),
  },
  volc: { blocked: 'the runtime has no Core tools and is out of this suite\'s scope' },
};

function piProvider(gateway, dir) {
  const source = dirOf('PI_CODING_AGENT_DIR', path.join(home(), '.pi', 'agent'));
  mirror(source, dir, ['models.json', 'settings.json']);
  fs.writeFileSync(path.join(dir, 'models.json'), JSON.stringify({
    providers: {
      [PROVIDER]: {
        baseUrl: `${gateway.url}/v1`,
        api: 'openai-completions',
        apiKey: 'sa-it-fault',
        models: [{ id: 'fault-model', name: 'fault-model', contextWindow: 8192, maxTokens: 1024 }],
      },
    },
  }, null, 2));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ retry: { attempts: 1 } }, null, 2));
  return { env: { PI_CODING_AGENT_DIR: dir }, model: `${PROVIDER}/fault-model` };
}

// Everything a model-outage Core needs: a gateway that fails and the runtime
// under test pointed at it. With `fallback` (P18) also a real fallback
// runtime; without it (F1C) automatic fallback stays off, as on the shared
// instance, so the turn simply fails. `{ blocked }` instead when the host
// cannot be put in that state.
export async function injectModelFault(runtime, { fallback = false } = {}) {
  const recipe = MODEL_FAULT[runtime.id];
  if (!recipe) return { blocked: `the suite has no way to break only ${runtime.id}'s model requests: no recipe for it` };
  if (recipe.blocked) return { blocked: recipe.blocked };
  const other = fallback ? runtime.other : null;
  if (fallback && !other) return { blocked: 'no second startable Core-tool runtime on this host to fall back to (--other)' };
  if (other && recipe.breaks.includes(other.id)) {
    return { blocked: `the only fallback runtime on this host is ${other.id}, whose own model route this recipe breaks too (${recipe.how})` };
  }
  const root = fs.mkdtempSync(FAULT_DIR_PREFIX);
  const gateway = await faultGateway();
  const { env, model } = recipe.build(gateway, path.join(root, 'config'));
  return {
    gateway,
    how: recipe.how,
    fallback: other?.id ?? null,
    overrides: {
      coreEnv: env,
      ...(model ? { model } : {}),
      ...(other ? {
        fallbackRuntime: other.id,
        // The Core would otherwise go back to the primary after ten minutes;
        // going back is not what P18 judges (and is not tested at all).
        env: {
          OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS: '0',
          // The model --other names, else the Core's default for the fallback
          // runtime, which the host's catalogue may not have.
          ...(other.model ? { FALLBACK_MODEL: other.model } : {}),
        },
      } : {}),
    },
    dispose: async () => {
      await gateway.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
