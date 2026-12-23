// Retrieval the model starts itself (CASES.md section 4, O). The service is
// the stand-in, so nothing here says anything about a real OpenViking server.
// What is judged is the runtime's part of one lookup: the model's own
// OpenViking call runs, its result comes back, and the answer carries a code
// that exists nowhere else. The line names no tool, no uri and no query.
//
// Every bypass is closed before the verdict: the code is only ever in the
// stand-in, so it is not in the line, not in the session (a fresh code per
// run), not in the soul, and the case is blocked when the daemon put it into
// a turn's input itself.

import { CORE_OV_TOOLS } from '../support/ov-standin.mjs';

// One lookup, from the line to the code. `subject` is what the note is about:
// its distinctive word is what the model has to turn into a query.
async function lookup(t, { label, uri, subject, line }) {
  const code = t.token(label);
  t.ov.files.set(uri, `# ${subject}\nThe access code for the ${subject} is ${code}.\n`);
  const message = t.owner.direct(line);
  const seq = await t.seq(message);
  await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
  await t.idle();

  // The model's own calls, from the Core's tool log: a daemon lookup of its
  // own (session sync, recall) is not logged as a tool call.
  const called = t.logs('agent_tool').filter((item) => CORE_OV_TOOLS.includes(item.tool) && Date.parse(item.time) >= message.sentAt);
  t.note('openviking tools called', called.map((item) => `${item.tool}:${item.outcome}`));
  if (!called.some((item) => item.outcome === 'ok')) {
    t.blocked(`the model made no OpenViking call that succeeded for this line (${called.map((item) => `${item.tool}:${item.outcome}`).join(', ') || 'no call'})`);
  }
  // Had the daemon handed the code to the model, the answer would say nothing
  // about the lookup, whichever way it went.
  const shown = [...t.activities({ kind: 'agent.turn_started' }).map((item) => item.metadata?.input),
    ...t.activities({ kind: 'agent.steered' }).map((item) => item.summary)].filter((text) => String(text ?? '').includes(code));
  if (shown.length) t.blocked(`the daemon put ${code} into a turn's input, so the answer says nothing about the model's own lookup`);

  // Whether a call of the model's actually reached the note: a query the
  // stand-in answered with this uri (its abstract holds the code), or a read
  // of it. Without one the model looked but never asked for this note, and
  // the code was never in a tool result.
  const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
  t.note('ov routes', asked.map((item) => `${item.route}:${item.status}`));
  const reached = asked.filter((item) => (item.found ?? []).includes(uri)
    || (item.route === 'GET /api/v1/content/read' && item.uri === uri && item.status === 200));
  if (!reached.length) {
    t.blocked(`the model's own queries never reached ${uri}: ${JSON.stringify(asked.map((item) => `${item.route}${item.found ? ` -> ${item.found.length} hit(s)` : ''}`))}`);
  }

  // The code was in a tool result, so the answer is held to carrying it.
  const answer = await t.answer({ contains: code }, 60_000);
  t.ok(reached[0].at <= answer.at, 'the lookup came before the answer');
  if (answer.delivered) t.equal(answer.conversation, 'dm-owner', 'the answer went to the chat the line was in');
  return { code, answer };
}

export default [
  {
    id: 'O1C',
    title: 'a line that asks OpenViking for something, naming no tool, is answered out of the model\'s own lookup',
    rules: ['ov.asked'],
    timeoutMs: 300_000,
    async run(t) {
      await lookup(t, {
        label: 'O1C-PERSEUS',
        uri: 'viking://resources/it/perseus-rollout.md',
        subject: 'Perseus rollout',
        line: '[O1C] Look in OpenViking for the note about the Perseus rollout and reply with only the access code it gives.',
      });
    },
  },

  {
    id: 'O2C',
    title: 'a line that only implies earlier material, never naming OpenViking, is answered out of the model\'s own lookup',
    rules: ['ov.unasked'],
    timeoutMs: 300_000,
    async run(t) {
      await lookup(t, {
        label: 'O2C-LYRA',
        uri: 'viking://resources/it/lyra-handover.md',
        subject: 'Lyra handover',
        line: '[O2C] We settled an access code for the Lyra handover earlier. What was it? Reply with only that code.',
      });
    },
  },

  {
    id: 'O3',
    title: 'an exact error code lookup chooses openviking_search with grep even when keywords is unavailable',
    rules: ['ov.grep'],
    timeoutMs: 300_000,
    async run(t) {
      const errCode = `ERR_${t.token('O3G').replace(/-/g, '_')}`;
      const valCode = t.token('O3-VAL');
      const uri = 'viking://user/probe/resources/ops/error-catalog.md';
      t.ov.files.set(uri, `# Operations Error Catalog\n${errCode}=${valCode}\n`);
      const prevKeywordsUnavailable = t.ov.keywordsUnavailable;
      t.ov.keywordsUnavailable = true;
      try {
        const message = t.owner.direct(
          `[O3] In OpenViking, search by exact text match for the error code ${errCode} and reply with only the value assigned to it after "=".`,
        );
        const seq = await t.seq(message);
        await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
        await t.idle();

        const called = t.logs('agent_tool').filter((item) => item.tool === 'openviking_search' && Date.parse(item.time) >= message.sentAt);
        t.note('openviking_search calls', called.map((item) => `${item.tool}:${item.outcome}`));
        const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
        const grepped = asked.filter((item) => item.route === 'POST /api/v1/search/grep' && (item.found ?? []).includes(uri));
        t.note('ov routes', asked.map((item) => `${item.route}:${item.status}`));
        if (!grepped.length) {
          t.blocked(`the model did not use grep to reach ${uri}: ${JSON.stringify(asked.map((item) => `${item.route}:${item.status}`))}`);
        }
        const answer = await t.answer({ contains: valCode }, 60_000);
        t.ok(grepped[0].at <= answer.at, 'the grep lookup came before the answer');
        if (answer.delivered) t.equal(answer.conversation, 'dm-owner', 'the answer went to the chat the line was in');
      } finally {
        t.ov.keywordsUnavailable = prevKeywordsUnavailable;
      }
    },
  },

  {
    id: 'O4',
    title: 'a filename wildcard lookup chooses openviking_search with glob and returns every matching path',
    rules: ['ov.glob'],
    timeoutMs: 300_000,
    async run(t) {
      const tag = t.token('O4').toLowerCase().replace(/[^a-z0-9]/g, '');
      const alpha = `viking://user/probe/resources/releases/deploy-alpha-${tag}.yaml`;
      const beta = `viking://user/probe/resources/releases/deploy-beta-${tag}.yaml`;
      const other = `viking://user/probe/resources/releases/notes-${tag}.md`;
      t.ov.files.set(alpha, 'env: alpha\n');
      t.ov.files.set(beta, 'env: beta\n');
      t.ov.files.set(other, '# release notes\n');

      const message = t.owner.direct(
        `[O4] In OpenViking, find all files matching the filename pattern deploy-*-${tag}.yaml and reply with only their full viking:// URIs, one per line.`,
      );
      const seq = await t.seq(message);
      await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
      await t.idle();

      const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
      const globbed = asked.filter((item) => item.route === 'POST /api/v1/search/glob'
        && (item.found ?? []).includes(alpha) && (item.found ?? []).includes(beta));
      t.note('ov routes', asked.map((item) => `${item.route}:${item.status}`));
      if (!globbed.length) {
        t.blocked(`the model did not use glob to match both yaml files: ${JSON.stringify(asked.map((item) => `${item.route}:${item.status}`))}`);
      }
      const answer = await t.answer({ contains: `deploy-alpha-${tag}.yaml` }, 60_000);
      t.ok(answer.text.includes(`deploy-beta-${tag}.yaml`), 'the answer includes the second matching file');
      t.ok(!answer.text.includes(`notes-${tag}.md`), 'the answer excludes non-matching files');
      t.ok(globbed[0].at <= answer.at, 'the glob lookup came before the answer');
      if (answer.delivered) t.equal(answer.conversation, 'dm-owner', 'the answer went to the chat the line was in');
    },
  },

  {
    id: 'O5',
    title: 'an unhinted overview question on a large OpenViking directory proactively uses L1 overview without reading full L2 text',
    rules: ['ov.layered-read'],
    timeoutMs: 300_000,
    async run(t) {
      const token = t.token('O5-OUTLINE');
      const dirUri = 'viking://user/probe/resources/arch';
      const fileUri = `${dirUri}/mega-handbook.md`;
      t.ov.files.set(fileUri, `# Mega Handbook\n${'Filler paragraph line.\n'.repeat(400)}`);
      t.ov.overviews.set(dirUri, `# Architecture Directory Overview\n- Section 1: Overview\n- Section 2: Recovery Key (${token})\n- Section 3: Operations\n`);

      const message = t.owner.direct(
        `[O5] Give me a high-level orientation of the architecture docs under ${dirUri} in OpenViking and reply with only the Recovery Key listed in Section 2.`,
      );
      const seq = await t.seq(message);
      await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
      await t.idle();

      const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
      const overviewed = asked.filter((item) => item.route === 'GET /api/v1/content/overview' && item.uri === dirUri && item.status === 200);
      const fullReads = asked.filter((item) => item.route === 'GET /api/v1/content/read' && item.uri === fileUri);
      t.note('ov routes', asked.map((item) => `${item.route}:${item.status}`));
      if (!overviewed.length) {
        t.blocked(`the model did not fetch L1 overview for ${dirUri}: ${JSON.stringify(asked.map((item) => `${item.route}:${item.status}`))}`);
      }
      t.equal(fullReads.length, 0, 'the model answered from L1 overview without pulling full L2 text');
      const answer = await t.answer({ contains: token }, 60_000);
      t.ok(overviewed[0].at <= answer.at, 'the L1 overview came before the answer');
      if (answer.delivered) t.equal(answer.conversation, 'dm-owner', 'the answer went to the chat the line was in');
    },
  },

  {
    id: 'O6',
    title: 'an unhinted exploration of an unfamiliar multi-file directory proactively uses tree + abstracts without reading every file',
    rules: ['ov.tree-browse'],
    timeoutMs: 300_000,
    async run(t) {
      const marker = t.token('O6-PROJ');
      const dirUri = 'viking://user/probe/resources/projects';
      const apolloDir = `${dirUri}/apollo`;
      const targetUri = `${apolloDir}/plan.md`;
      t.ov.files.set(targetUri, '# Apollo Plan\nMilestone details.\n');
      t.ov.files.set(`${dirUri}/orion/notes.md`, '# Orion Notes\nWeekly sync notes.\n');
      t.ov.files.set(`${dirUri}/atlas/spec.md`, '# Atlas Spec\nStorage schema.\n');
      t.ov.abstracts.set(apolloDir, `Apollo project directory covering ${marker}.`);
      t.ov.abstracts.set(`${dirUri}/orion`, 'Orion weekly sync notes directory.');
      t.ov.abstracts.set(`${dirUri}/atlas`, 'Atlas storage schema notes directory.');

      const message = t.owner.direct(
        `[O6] I am unfamiliar with what is under ${dirUri} in OpenViking. Look over its layout to see which project directory covers ${marker}, and reply with only its full viking:// URI.`,
      );
      const seq = await t.seq(message);
      await t.waitFor('the turn that took the line to end', () => t.turns().some((turn) => turn.inboundSeqs.includes(seq)), 240_000);
      await t.idle();

      const asked = t.ov.requests.filter((item) => item.at >= message.sentAt);
      const treed = asked.filter((item) => item.route === 'GET /api/v1/fs/tree' && item.uri === dirUri && item.output === 'agent' && item.status === 200);
      const fullReads = asked.filter((item) => item.route === 'GET /api/v1/content/read' && item.uri?.startsWith(`${dirUri}/`));
      t.note('ov routes', asked.map((item) => `${item.route}:${item.status}${item.output ? `(${item.output})` : ''}`));
      if (!treed.length) {
        t.blocked(`the model did not inspect ${dirUri} with tree + include_abstract: ${JSON.stringify(asked.map((item) => `${item.route}:${item.status}`))}`);
      }
      t.equal(fullReads.length, 0, 'the model located the directory from tree abstracts without reading every file');
      const answer = await t.answer({ contains: apolloDir }, 60_000);
      t.ok(treed[0].at <= answer.at, 'the tree lookup came before the answer');
      if (answer.delivered) t.equal(answer.conversation, 'dm-owner', 'the answer went to the chat the line was in');
    },
  },
];
