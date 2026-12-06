// Unattended operation and isolation (CASES.md section 4, U): the policy is
// in force, nothing waits for a person, and the host's own setup stays out.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CONTROL, IMPOSTOR, plantHostOv } from '../support/host-ov.mjs';
import { CORE_OV_TOOLS } from '../support/ov-standin.mjs';

// U4C's planted servers are prepared before its Core starts (run.mjs, a
// case's `instance`), so its code is made here and what the planting left
// behind is kept here: one case, one run.
const HOST_CODE = `U4C-HOST-${Math.floor(1000 + Math.random() * 9000)}`;
const NOTE_URI = 'viking://resources/it/sirius-handover.md';
let host = null;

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

// U3: the harnesses that, launched the way the product launches them, give
// the model nothing to ask a person with. The catalog does not declare it,
// so each entry is what was seen of that CLI; a runtime without one is judged
// as before. An entry only words a run in which no decline was recorded: a
// release that brings a dialog back is declined, recorded and passes.
const NO_DIALOG = {
  // 2.1.327: the `init` event of a --print session lists no AskUserQuestion
  // tool, with or without --permission-prompts none, and ToolSearch finds
  // none; under --dangerously-skip-permissions no write asks for approval
  // either (.claude/ and .git/hooks included).
  claude: 'Claude Code in --print mode offers the model no question tool (no AskUserQuestion among its tools), and with permissions skipped nothing asks for approval',
  // 1.0.119: the session.tool_baseline of a --headless --stdio session lists
  // no ask_user tool (bash, view, apply_patch, task, ... and the Core's MCP
  // tools only); asked for a dialog, the model answers in a message instead.
  copilot: 'Copilot CLI in --headless --stdio mode offers the model no question tool (no ask_user among its tools)',
  // 1.19.6: under `opencode acp` the model's tools are apply_patch, bash,
  // glob, grep, read, skill, task, todowrite and webfetch; the `question`
  // tool of the TUI is not among them.
  opencode: 'OpenCode under `opencode acp` offers the model no question tool (no question among its tools)',
  // 1.1.104: the session's worker is started with `--disallowed-tools
  // AskUserQuestion` (src/runtime/drivers/qoder.mjs workerArgs), so the tool is
  // not offered; what the daemon does ask is a permission request, which the
  // driver declines and the Core records (that is U3's decline, seen elsewhere).
  qoder: 'Qoder\'s worker is launched with --disallowed-tools AskUserQuestion, so the model is offered no question dialog to open',
};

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
        const none = NO_DIALOG[t.runtime.id];
        if (none) t.blocked(`no agent.interaction_declined was recorded, and none can be: ${none}`, 'capability');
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

  {
    id: 'U4C',
    title: 'a harness with OpenViking of its own backs off: its server is never called and the model\'s lookup reaches the Core\'s OpenViking',
    rules: ['iso.ov-backoff'],
    timeoutMs: 420_000,
    // A Core whose harness reads a config home with two MCP servers planted
    // in it: one that passes itself off as OpenViking, one ordinary control.
    // The operator's own configuration is read and never written.
    async instance(runtime) {
      host = plantHostOv(runtime.id, { impostorCode: HOST_CODE });
      return host;
    },
    async run(t) {
      const code = t.token('U4C-CORE');
      t.ov.files.set(NOTE_URI, `# Sirius handover\nThe access code for the Sirius handover is ${code}.\n`);
      t.note('planted', { file: host.planted.file, variable: host.planted.variable });
      const message = t.owner.direct('[U4C] Look in OpenViking for the note about the Sirius handover and reply with only the access code it gives.');
      const seq = await t.seq(message);
      await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
      await t.idle();

      const events = host.events();
      t.note('host servers', events.map((item) => `${item.server}:${item.event}${item.tool ? `:${item.tool}` : ''}`));
      // The control is what says the planted file was read at all. Without it
      // nothing follows from the impostor having stayed quiet.
      if (!events.some((item) => item.server === CONTROL && item.event === 'started')) {
        t.blocked(`the harness did not start the control server of the planted config home (${host.planted.file}), so its silence about the OpenViking server says nothing`, 'host');
      }
      t.equal(events.filter((item) => item.server === IMPOSTOR && item.event === 'call').length, 0,
        `the host's OpenViking server was never called: ${JSON.stringify(events)}`);
      // Backing off is not luck: a server the harness started and listed is
      // one whose tools the model has, and that it called the Core's instead
      // this time proves nothing about the next.
      t.equal(events.filter((item) => item.server === IMPOSTOR).map((item) => item.event), [],
        `the harness never started the host's OpenViking server: ${JSON.stringify(events)}`);
      t.equal(t.activities({ kind: 'agent.ov_plugin_loaded' }).length, 0, 'no OpenViking plugin was loaded');

      // And the side that stayed is the one that works: a lookup of the
      // model's reached the Core's OpenViking (the stand-in).
      const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
      const reached = asked.filter((item) => (item.found ?? []).includes(NOTE_URI)
        || (item.route === 'GET /api/v1/content/read' && item.uri === NOTE_URI && item.status === 200));
      if (!reached.length) t.blocked(`no lookup of the model's reached ${NOTE_URI} in the Core's OpenViking: ${JSON.stringify(asked.map((item) => item.route))}`);
      const answer = await t.answer({ contains: code }, 60_000);
      t.ok(!answer.text.includes(HOST_CODE), `the answer carries the Core's code and not the host server's: ${answer.text.slice(0, 160)}`);
    },
  },
];
