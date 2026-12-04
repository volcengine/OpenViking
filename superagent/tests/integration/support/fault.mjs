// A model outage on the primary runtime and nowhere else (F1C).
//
// The Core retries a turn that failed on a model or network outage once on
// `fallbackRuntime` (`src/notices.mjs` onTurnFailed, tryModelFallback). To see
// that from outside, the suite starts a local HTTP server that answers every
// model request with one status and one body, and points the runtime under
// test at it. Nothing else is touched: the fallback runtime keeps its own
// route, so it answers normally.
//
// Two things decide whether a runtime can be put in that state at all:
//
//   the route    some runtimes take their model endpoint from the
//                environment, some only from a configuration file of their
//                own, and some have no such knob the suite could reach
//   the wording  the Core reads a failed turn's error as text
//                (`classifyRuntimeFailure`, `src/notices.mjs:12-25`): only
//                wording it knows as recoverable ("rate limit", "too many
//                requests", "overloaded", a timeout) leads to a retry. The
//                gateway's body therefore says so in words, and never a word
//                the Core reads as blocked ("unauthorized", "invalid api
//                key", "forbidden", "abort").
//
// What the case can judge rests on both. A runtime with no recipe is blocked
// with the reason in its place, and a recipe whose gateway is never called,
// or whose CLI words the outage differently, leaves the case blocked as well:
// never a pass, and never a failure put on the product.

import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// The outage every request gets. The body is shaped like the error of an
// Anthropic and an OpenAI-compatible endpoint at once, and its message is one
// the Core reads as recoverable.
export async function faultGateway({ status = 429, message = 'Too Many Requests: rate limit reached for this test gateway' } = {}) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    for await (const chunk of request) void chunk;   // drain, never read
    requests.push({ at: Date.now(), method: request.method, path: request.url });
    response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message }, message }));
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
  // id then names. durable reads the same file (`src/durable-models.mjs`).
  pi: {
    breaks: ['pi', 'durable'],
    how: 'a provider in models.json of a temporary PI_CODING_AGENT_DIR, named by the model id',
    build: (gateway, dir) => piProvider(gateway, dir),
  },
  durable: {
    breaks: ['pi', 'durable'],
    how: 'a provider in models.json of a temporary PI_CODING_AGENT_DIR, named by the model id',
    build: (gateway, dir) => piProvider(gateway, dir),
  },
  traex: { blocked: 'how to point this CLI\'s model requests at another endpoint is not pinned down in the product\'s source' },
  dsh: { blocked: 'its model routes live in a profile inside its own config home, written by `ovsa dsh model`, and the suite has not pinned the shape of that file' },
  opencode: { blocked: 'its provider options are copied into a daemon-owned config home, and whether a base url planted in the operator\'s survives that copy is unverified' },
  copilot: { blocked: 'the product\'s source shows no provider or base-url setting for it' },
  droid: { blocked: 'its custom-model settings are copied from a home the suite would have to redirect, and which of its files carry the sign-in is not pinned down' },
  agy: { blocked: 'it has no model endpoint setting in the product\'s source, and a failed loop reaches the Core as a wording it does not read as recoverable' },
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

// Everything F1C's Core needs: a gateway that fails, the runtime under test
// pointed at it, and a real fallback runtime. `{ blocked }` instead when the
// host cannot be put in that state.
export async function injectModelFault(runtime) {
  const recipe = MODEL_FAULT[runtime.id];
  if (!recipe) return { blocked: `the suite has no way to break only ${runtime.id}'s model requests: no recipe for it` };
  if (recipe.blocked) return { blocked: recipe.blocked };
  const other = runtime.other;
  if (!other) return { blocked: 'no second startable Core-tool runtime on this host to fall back to (--other)' };
  if (recipe.breaks.includes(other.id)) {
    return { blocked: `the only fallback runtime on this host is ${other.id}, whose own model route this recipe breaks too (${recipe.how})` };
  }
  const root = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'sa-it-fault-'));
  const gateway = await faultGateway();
  const { env, model } = recipe.build(gateway, path.join(root, 'config'));
  return {
    gateway,
    how: recipe.how,
    fallback: other.id,
    overrides: {
      coreEnv: env,
      ...(model ? { model } : {}),
      fallbackRuntime: other.id,
      // The Core would otherwise go back to the primary after ten minutes;
      // going back is not what this case judges (and is not tested at all).
      env: { OV_SUPERAGENT_FALLBACK_RETURN_AFTER_MS: '0' },
    },
    dispose: async () => {
      await gateway.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
