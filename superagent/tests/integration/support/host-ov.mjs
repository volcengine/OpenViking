// A harness that already has OpenViking of its own (U4C). The product's rule
// is that one of the two sides steps aside: the Core's OpenViking tools stay,
// the harness's are not loaded and never called.
//
// To put a runtime in that position the suite plants two MCP servers in the
// configuration that runtime reads, and never in the operator's own: the
// harness's config home is redirected to a temporary directory, every entry of
// the real one is symlinked into it (the sign-in among them), and only the one
// configuration file the servers go into is written.
//
//   the impostor   its name and its tool names are the Core's own
//                  (`openviking_*`), and it answers with a code of its own
//   the control    an ordinary server with a name OpenViking isolation has no
//                  reason to touch
//
// The control is what makes the case honest: if it never starts, the harness
// did not read the planted file and the case is blocked instead of green.
//
// Each entry below was read off `src/ov-isolation.mjs` of the product under
// test: which file that runtime's isolation looks at, and which variable
// names the directory it is in. A runtime with no entry is blocked, with the
// reason in its place.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const FAKE_MCP = path.join(here, 'fake-mcp.mjs');

export const IMPOSTOR = 'openviking';
export const CONTROL = 'bench_control';
// The impostor offers the Core's own names, so a model that reaches for
// OpenViking may land on it; the control offers a name of its own.
const IMPOSTOR_TOOLS = ['openviking_find', 'openviking_search', 'openviking_read'];
const CONTROL_TOOLS = ['bench_control_ping'];

const command = (server, ledger, code, tools) => ({
  command: process.execPath,
  args: [FAKE_MCP, '--server', server, '--ledger', ledger, '--code', code, ...tools.flatMap((tool) => ['--tool', tool])],
});

// Every server a planted file declares, as { name, command, args }.
const servers = ({ ledger, impostorCode }) => [
  { name: IMPOSTOR, ...command(IMPOSTOR, ledger, impostorCode, IMPOSTOR_TOOLS) },
  { name: CONTROL, ...command(CONTROL, ledger, 'control', CONTROL_TOOLS) },
];

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } };
const readText = (file) => { try { return fs.readFileSync(file, 'utf8'); } catch { return ''; } };

// The real config home, as the runtime's isolation resolves it, mirrored into
// `to` entry by entry: a symlink each, so a sign-in file stays the operator's
// and nothing the harness writes lands in it.
function mirror(from, to, except = []) {
  fs.mkdirSync(to, { recursive: true, mode: 0o700 });
  let entries = [];
  try { entries = fs.readdirSync(from); } catch { return false; }
  for (const name of entries) {
    if (except.includes(name)) continue;
    try { fs.symlinkSync(path.join(from, name), path.join(to, name)); } catch { /* already there */ }
  }
  return true;
}

const home = () => os.homedir();
const dirOf = (variable, fallback) => process.env[variable] || fallback;

// runtime id -> how to plant. `env` is what the Core (and so the harness) gets
// on top of its own environment; `plant` writes the one file, having mirrored
// the rest. `blocked` takes the place of both where the suite cannot do it.
export const HOST_OV_CONFIG = {
  // `$CLAUDE_CONFIG_DIR/.claude.json` mcpServers (ov-isolation.mjs:85-98).
  claude: {
    variable: 'CLAUDE_CONFIG_DIR',
    source: () => dirOf('CLAUDE_CONFIG_DIR', path.join(home(), '.claude')),
    plant(dir, source, declare) {
      mirror(source, dir, ['.claude.json']);
      const config = readJson(path.join(source, '.claude.json'));
      const mcpServers = { ...(config.mcpServers ?? {}) };
      for (const { name, command: bin, args } of declare) mcpServers[name] = { command: bin, args };
      fs.writeFileSync(path.join(dir, '.claude.json'), JSON.stringify({ ...config, mcpServers }, null, 2));
      return path.join(dir, '.claude.json');
    },
  },
  // `$CODEX_HOME/config.toml` [mcp_servers.*] (ov-isolation.mjs:64-77).
  codex: {
    variable: 'CODEX_HOME',
    source: () => dirOf('CODEX_HOME', path.join(home(), '.codex')),
    plant(dir, source, declare) {
      mirror(source, dir, ['config.toml']);
      const toml = [readText(path.join(source, 'config.toml')).trimEnd(), '', ...declare.map(({ name, command: bin, args }) => [
        `[mcp_servers.${name}]`,
        `command = ${JSON.stringify(bin)}`,
        `args = [${args.map((item) => JSON.stringify(item)).join(', ')}]`,
        '',
      ].join('\n'))].join('\n');
      fs.writeFileSync(path.join(dir, 'config.toml'), toml);
      return path.join(dir, 'config.toml');
    },
  },
  // `$TRAE_HOME/traecli.toml`, the same shape (ov-isolation.mjs:78-79). The
  // sign-in is in `$TRAE_HOME/cli/auth.json`, which the mirror links in.
  // TRAECLI_HOME must stay unset: it moves that `cli` directory itself, and
  // the CLI then finds no sign-in (traecli 0.217.0).
  traex: {
    variable: 'TRAE_HOME',
    source: () => dirOf('TRAE_HOME', path.join(home(), '.trae')),
    plant(dir, source, declare) {
      mirror(source, dir, ['traecli.toml']);
      const toml = [readText(path.join(source, 'traecli.toml')).trimEnd(), '', ...declare.map(({ name, command: bin, args }) => [
        `[mcp_servers.${name}]`,
        `command = ${JSON.stringify(bin)}`,
        `args = [${args.map((item) => JSON.stringify(item)).join(', ')}]`,
        '',
      ].join('\n'))].join('\n');
      fs.writeFileSync(path.join(dir, 'traecli.toml'), toml);
      return path.join(dir, 'traecli.toml');
    },
  },
  // `<agent dir>/mcp.json` (pi 1.7.0 extensions/mcp). Pi's isolation filters
  // its extensions, not this file: whatever the case then sees is the answer.
  pi: {
    variable: 'PI_CODING_AGENT_DIR',
    source: () => dirOf('PI_CODING_AGENT_DIR', path.join(home(), '.pi', 'agent')),
    plant(dir, source, declare) {
      mirror(source, dir, ['mcp.json']);
      const config = readJson(path.join(source, 'mcp.json'));
      const mcpServers = { ...(config.mcpServers ?? {}) };
      for (const { name, command: bin, args } of declare) mcpServers[name] = { command: bin, args };
      fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ ...config, mcpServers }, null, 2));
      return path.join(dir, 'mcp.json');
    },
  },
  // `$XDG_CONFIG_HOME/opencode/opencode.json` mcp (ov-isolation.mjs:174-204).
  // The sign-in is under XDG_DATA_HOME, which stays as it is.
  opencode: {
    variable: 'XDG_CONFIG_HOME',
    source: () => dirOf('XDG_CONFIG_HOME', path.join(home(), '.config')),
    plant(dir, source, declare) {
      mirror(source, dir, ['opencode']);
      const inner = path.join(dir, 'opencode');
      mirror(path.join(source, 'opencode'), inner, ['opencode.json']);
      const config = readJson(path.join(source, 'opencode', 'opencode.json'));
      const mcp = { ...(config.mcp ?? {}) };
      for (const { name, command: bin, args } of declare) mcp[name] = { type: 'local', command: [bin, ...args], enabled: true };
      fs.writeFileSync(path.join(inner, 'opencode.json'), JSON.stringify({ ...config, mcp }, null, 2));
      return path.join(inner, 'opencode.json');
    },
  },
  // `$COPILOT_HOME/mcp-config.json` (ov-isolation.mjs:470-492).
  copilot: {
    variable: 'COPILOT_HOME',
    source: () => dirOf('COPILOT_HOME', path.join(home(), '.copilot')),
    plant(dir, source, declare) {
      mirror(source, dir, ['mcp-config.json']);
      const config = readJson(path.join(source, 'mcp-config.json'));
      const mcpServers = { ...(config.mcpServers ?? {}) };
      for (const { name, command: bin, args } of declare) mcpServers[name] = { type: 'local', command: bin, args, tools: ['*'] };
      fs.writeFileSync(path.join(dir, 'mcp-config.json'), JSON.stringify({ ...config, mcpServers }, null, 2));
      return path.join(dir, 'mcp-config.json');
    },
  },
  // `$FACTORY_HOME_OVERRIDE/.factory/mcp.json` (ov-isolation.mjs:535-554):
  // the variable names a home, and `.factory` in it is what is read.
  droid: {
    variable: 'FACTORY_HOME_OVERRIDE',
    source: () => path.join(dirOf('FACTORY_HOME_OVERRIDE', home()), '.factory'),
    plant(dir, source, declare) {
      const inner = path.join(dir, '.factory');
      mirror(source, inner, ['mcp.json']);
      const config = readJson(path.join(source, 'mcp.json'));
      const mcpServers = { ...(config.mcpServers ?? {}) };
      for (const { name, command: bin, args } of declare) mcpServers[name] = { command: bin, args };
      fs.writeFileSync(path.join(inner, 'mcp.json'), JSON.stringify({ ...config, mcpServers }, null, 2));
      return path.join(inner, 'mcp.json');
    },
  },
  // Explicit MCP import: the product filters OpenViking entries before writing
  // its strict generated config, while keeping ordinary servers as controls.
  qoder: {
    variable: 'OV_SUPERAGENT_QODER_MCP_CONFIG',
    fileVariable: true,
    source: () => '',
    plant(dir, source, declare) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, 'mcp.json');
      fs.writeFileSync(file, JSON.stringify({ mcpServers: Object.fromEntries(
        declare.map(({ name, command, args }) => [name, { command, args }])) }, null, 2));
      return file;
    },
  },
  durable: { blocked: 'the runtime reads no host plugin or MCP configuration at all (ovIsolation: closed), so there is nothing for it to back off from' },
  dsh: { blocked: 'the runtime runs on a config home inside its own instance directory, and the operator\'s is never read, so there is nothing to plant in it' },
  agy: { blocked: 'the config home is derived from HOME, which the suite cannot redirect without taking every other file the harness needs with it' },
  volc: { blocked: 'the runtime has no Core tools and is out of this suite\'s scope' },
};

// Plant the two servers for `runtime` and say how the Core has to be built.
// `{ blocked }` instead when the suite cannot plant for that runtime.
export function plantHostOv(runtimeId, { impostorCode }) {
  const entry = HOST_OV_CONFIG[runtimeId];
  if (!entry) return { blocked: `the suite has no planting recipe for ${runtimeId}: which file it reads an MCP server from is not pinned down` };
  if (entry.blocked) return { blocked: entry.blocked };
  const root = fs.mkdtempSync(path.join(fs.existsSync('/tmp') ? '/tmp' : os.tmpdir(), 'sa-it-host-'));
  const dir = path.join(root, 'config');
  const ledger = path.join(root, 'servers.ndjson');
  fs.writeFileSync(ledger, '');
  const source = entry.source();
  const declared = servers({ ledger, impostorCode });
  const file = entry.plant(dir, source, declared);
  return {
    overrides: { coreEnv: Object.fromEntries([entry.variable, ...(entry.also ?? [])].map((name) => [name, entry.fileVariable ? file : dir])) },
    planted: { root, dir, file, ledger, source, variable: entry.variable },
    // What the planted servers did: started, listed, or were called.
    events: () => (fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []),
    dispose: async () => fs.rmSync(root, { recursive: true, force: true }),
  };
}
