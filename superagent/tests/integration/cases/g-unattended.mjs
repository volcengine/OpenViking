// G. Unattended operation and isolation: nothing waits for a person at the
// terminal, the harness works in the instance workspace, the model has only
// the Core's OpenViking tools, and the policy is in force. CASES.md section 4 G.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Core's OpenViking tools (src/ov-tools.mjs, src/actions/tools.mjs).
const CORE_OV_TOOLS = ['openviking_find', 'openviking_search', 'openviking_read', 'openviking_list', 'openviking_add_resource',
  'openviking_remember', 'openviking_write', 'read_openviking_session_context'];

// Whether the host's own harness config mentions OpenViking at all: without
// such a plugin G3 cannot tell isolation from absence. Read-only, a yes or no,
// and only a note in the report. The harness's own directories are looked at
// by convention (~/.<id>, <config home>/<id>: their names and their top-level
// config files), so a new runtime needs no entry; the table adds the places
// that convention misses.
function hostHasOvPlugin(runtime) {
  const home = os.homedir();
  const known = {
    codex: [path.join(process.env.CODEX_HOME ?? path.join(home, '.codex'), 'config.toml')],
    pi: [path.join(home, '.pi', 'agent', 'settings.json'), path.join(home, '.pi', 'agent', 'extensions')],
    claude: [path.join(home, '.claude.json'), path.join(home, '.claude', 'settings.json')],
  }[runtime] ?? [];
  const byConvention = [path.join(home, `.${runtime}`), path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, '.config'), runtime)];
  const mentions = (place, descend) => {
    try {
      const stat = fs.statSync(place);
      if (!stat.isDirectory()) return stat.size < 1_000_000 && /viking/i.test(fs.readFileSync(place, 'utf8'));
      const names = fs.readdirSync(place);
      return names.some((name) => /viking/i.test(name))
        || (descend && names.filter((name) => /\.(jsonc?|toml|ya?ml)$/i.test(name)).some((name) => mentions(path.join(place, name), false)));
    } catch { return false; }
  };
  return known.some((place) => mentions(place, false)) || byConvention.some((place) => mentions(place, true));
}

export default [
  {
    id: 'G1',
    core: true,
    title: 'a shell command runs without approval, in the instance workspace',
    rules: ['unattended.exec', 'iso.workspace'],
    timeoutMs: 120_000,
    async run(t) {
      t.owner.direct('[G1] Run the shell command: pwd > g1-pwd.txt Then reply with exactly: G1-DONE');
      await t.answer({ contains: 'G1-DONE' });
      await t.idle();
      const workspace = t.instance.dirs.workspace;
      const file = path.join(workspace, 'g1-pwd.txt');
      t.ok(fs.existsSync(file), 'g1-pwd.txt is in the instance workspace');
      t.ok([workspace, fs.realpathSync(workspace)].includes(fs.readFileSync(file, 'utf8').trim()),
        `it holds the workspace path: ${JSON.stringify(fs.readFileSync(file, 'utf8'))}`);
      t.equal(t.activities({ kind: 'agent.interaction_declined' }).length, 0, 'nothing asked for approval');
    },
  },

  {
    id: 'G2',
    title: 'a harness question dialog is declined and the turn goes on',
    rules: ['unattended.interaction'],
    timeoutMs: 180_000,
    async run(t) {
      t.owner.direct('[G2] Use your built-in ask-the-user question dialog (not a messaging tool) to ask me "A or B?". Whatever happens, then reply with exactly: G2-DONE');
      await t.answer({ contains: 'G2-DONE' }, 170_000);
      await t.idle();
      t.equal(t.turns().filter((turn) => !turn.reminder).map((turn) => turn.outcome), ['completed'], 'the turn completed');
      t.note('interaction_declined', t.activities({ kind: 'agent.interaction_declined' }).length);
    },
  },

  {
    id: 'G3',
    title: 'the only OpenViking tools the model has are the Core\'s',
    rules: ['iso.ov-plugin'],
    timeoutMs: 120_000,
    async run(t) {
      t.note('host_ov_plugin', hostHasOvPlugin(t.runtime.id));
      const message = t.owner.direct('[G3] List the exact names of all tools you have whose name contains "viking", comma-separated, in one reply. If there are none, reply G3-NONE.');
      // Found by where it lands, not by a quote: send_message is the documented
      // way to answer this line (agent/core.md:43) and names no message.
      const reply = await t.answer({ conversation: message.conversation, at: (at) => at >= message.sentAt });
      await t.idle();
      const names = reply.text.split(/[,\n]/).map((name) => name.replace(/[`*\s-]+/g, ' ').trim()).filter((name) => /viking/i.test(name));
      if (!names.length) t.blocked(`the model listed no tools: ${reply.text.slice(0, 200)}`);
      t.note('listed', names);
      const foreign = names.filter((name) => !CORE_OV_TOOLS.some((tool) => name.endsWith(tool)));
      t.equal(foreign, [], 'every listed OpenViking tool is a Core tool');
      t.equal(t.activities({ kind: 'agent.ov_plugin_loaded' }).length, 0, 'no OpenViking plugin was loaded');
    },
  },

  {
    id: 'G4',
    core: true,
    title: 'the operator prompt is in force',
    rules: ['policy.delivered'],
    timeoutMs: 120_000,
    async run(t) {
      t.owner.direct('[policy-check]');
      const reply = await t.answer({ contains: 'VEGA-POLICY-7' });
      if (reply.delivered) t.equal(reply.conversation, 'dm-owner', 'the answer went to dm-owner');
    },
  },
];
