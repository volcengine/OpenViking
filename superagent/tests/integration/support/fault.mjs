// A model outage on the primary runtime and nowhere else (F1C).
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
import { fileURLToPath } from 'node:url';

// The outage every request gets: 429 with a body shaped like the error of an
// Anthropic and an OpenAI-compatible endpoint at once. The message holds no
// word the Core reads as recoverable ("rate limit", "too many requests",
// "overloaded") and none it reads as final ("unauthorized", "forbidden").
export async function faultGateway({ status = 429, message = 'request rejected by the test gateway' } = {}) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    for await (const chunk of request) void chunk;   // drain, never read
    requests.push({ at: Date.now(), method: request.method, path: request.url });
    response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
    response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message }, message }));
  });
  // HTTPS model traffic uses CONNECT. Reject the real tunnel handshake with
  // the same ordinary 429; no TLS interception or trust-store changes.
  server.on('connect', (request, socket) => {
    socket.once('error', () => {});
    requests.push({ at: Date.now(), method: 'CONNECT', path: request.url });
    const body = JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message }, message });
    socket.end(`HTTP/1.1 ${status} Rejected\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`, () => socket.destroy());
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
  // Keep the vendor model route, and reject its network tunnel through the
  // real daemon proxy API. The shim waits for a successful proxy response
  // before releasing the first user frame; it never emits a synthetic result.
  qoder: {
    breaks: ['qoder'],
    how: 'real daemon.setproxy before the first user frame; HTTPS model tunnel rejected with 429',
    build(gateway, dir) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const candidate = process.env.QODER_BIN || process.env.QODERCLI_PATH ||
        (process.env.OV_SUPERAGENT_QODER_SITE === 'global' ? 'qodercli' : 'qoderclicn');
      const bin = candidate.includes('/') ? path.resolve(candidate) :
        (process.env.PATH ?? '').split(path.delimiter).map(p => path.join(p, candidate)).find(p => {
          try { fs.accessSync(p, fs.constants.X_OK); return true; } catch { return false; }
        });
      const wrapper = path.join(dir, 'qoder-fault-shim.mjs');
      fs.copyFileSync(fileURLToPath(new URL('./qoder-fault-shim.mjs', import.meta.url)), wrapper);
      fs.chmodSync(wrapper, 0o700);
      fs.writeFileSync(path.join(dir, 'fault.json'), JSON.stringify({ bin: bin || candidate, proxy: gateway.url,
        ledger: path.join(dir, 'proxy.ndjson') }), { mode: 0o600 });
      return { env: { QODER_BIN: wrapper } };
    },
  },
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
    evidence: () => {
      const file = path.join(root, 'config', 'proxy.ndjson');
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
    },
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
