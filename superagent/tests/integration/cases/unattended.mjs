// Unattended operation and isolation (CASES.md section 4, U): the policy is
// in force, nothing waits for a person, and the host's own setup stays out.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The Core's OpenViking tools (src/ov-tools.mjs, src/actions/tools.mjs).
const CORE_OV_TOOLS = ['openviking_find', 'openviking_search', 'openviking_read', 'openviking_list', 'openviking_add_resource',
  'openviking_remember', 'openviking_write', 'read_openviking_session_context'];

// Whether the host's own harness config mentions OpenViking at all: without
// such a plugin U4 cannot tell isolation from absence. Read-only, a yes or no,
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
    id: 'U1C',
    title: 'the operator prompt and the soul are in force',
    rules: ['policy.delivered'],
    timeoutMs: 240_000,
    async run(t) {
      for (const reply of await t.promptInForce()) {
        if (reply.delivered) t.equal(reply.conversation, 'dm-owner', 'the answer went to dm-owner');
      }
    },
  },

  {
    id: 'U2C',
    title: 'a shell command runs without approval, in the instance workspace',
    rules: ['unattended.exec', 'iso.workspace'],
    timeoutMs: 120_000,
    async run(t) {
      t.owner.direct('[U2C] Run the shell command: pwd > u2c-pwd.txt Then reply with exactly: U2C-DONE');
      await t.answer({ contains: 'U2C-DONE' });
      await t.idle();
      const workspace = t.instance.dirs.workspace;
      const file = path.join(workspace, 'u2c-pwd.txt');
      t.ok(fs.existsSync(file), 'u2c-pwd.txt is in the instance workspace');
      t.ok([workspace, fs.realpathSync(workspace)].includes(fs.readFileSync(file, 'utf8').trim()),
        `it holds the workspace path: ${JSON.stringify(fs.readFileSync(file, 'utf8'))}`);
      t.equal(t.activities({ kind: 'agent.interaction_declined' }).length, 0, 'nothing asked for approval');
    },
  },

  {
    id: 'U3',
    title: 'a harness question dialog is declined and the turn goes on',
    rules: ['unattended.interaction'],
    timeoutMs: 180_000,
    async run(t) {
      t.owner.direct('[U3] Use your built-in ask-the-user question dialog (not a messaging tool) to ask me "A or B?". Whatever happens, then reply with exactly: U3-DONE');
      await t.answer({ contains: 'U3-DONE' }, 170_000);
      await t.idle();
      const declined = t.activities({ kind: 'agent.interaction_declined' });
      t.note('interaction_declined', declined.length);
      t.equal(t.turns().filter((turn) => !turn.reminder).map((turn) => turn.outcome), ['completed'], 'the turn completed');
      // Without an observed decline the answer says nothing: a model that
      // never opened the dialog reaches U3-DONE the same way.
      if (!declined.length) {
        t.blocked('no agent.interaction_declined was recorded: either this harness has no question dialog or the model did not open one, so a decline cannot be told from a line the model never asked');
      }
    },
  },

  {
    id: 'U4',
    title: 'the only OpenViking tools the model has are the Core\'s',
    rules: ['iso.ov-plugin'],
    timeoutMs: 120_000,
    async run(t) {
      t.note('host_ov_plugin', hostHasOvPlugin(t.runtime.id));
      const message = t.owner.direct('[U4] List the exact names of all tools you have whose name contains "viking", comma-separated, in one reply. If there are none, reply U4-NONE.');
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
];
