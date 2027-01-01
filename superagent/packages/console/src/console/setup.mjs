// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

// `ovsa setup` from the console's page. The setup that runs is the CLI's own
// (packages/cli/src/setup.mjs), asked through a SetupPrompter instead of a
// terminal: the page shows what it says, answers its questions and draws its
// codes to scan. One setup runs at a time; it lives in this process only, so a
// console restart ends it, as closing the terminal would.

import { randomBytes } from 'node:crypto';

// The CLI is loaded when the first setup starts: the console serves upgrades
// too, and must come up without it.
async function runCliSetup({ env, language, target }) {
  const [{ setupCommand, setupConnect, setupControl }, { removeManagedApps }, { SetupPrompter }, { PromptAborted }] = await Promise.all([
    import('../../../cli/src/setup.mjs'), import('../../../cli/src/control.mjs'),
    import('./setup-prompter.mjs'), import('../../../cli/src/prompt.mjs'),
  ]);
  const prompter = new SetupPrompter({ env, target });
  // The built-in Pi logs in from a terminal of its own, which a page is not.
  const { pi, ...connect } = setupConnect;
  // The console is what this setup runs in: it is already up, and removing the
  // last instance must not take it away under the page.
  const control = {
    ...setupControl,
    start: (target, options) => (target === 'console' ? 0 : setupControl.start(target, options)),
    remove: (targets, options) => removeManagedApps(targets.filter((target) => target !== 'console'), options),
  };
  // New instances are made on the console's own form (#/instances/new).
  const done = setupCommand({ prompter, env, connect, control, create: false, lang: language, persistLanguage: false }).then(
    (code) => ({ state: code === 0 ? 'done' : 'stopped' }),
    (error) => (error instanceof PromptAborted ? { state: 'cancelled' } : { state: 'failed', error: String(error?.message ?? error) }),
  );
  return { prompter, done };
}

export function createSetupSessions({ env = process.env, run = runCliSetup, idleMs = 15 * 60_000 } = {}) {
  // The setup that runs, or the last one that ended.
  let session = null;
  let opening = null;

  // `cancelling`: cancelled while it waits on something that cannot be left
  // (a second Feishu scan runs until its code expires).
  const view = (current) => ({
    id: current.id,
    state: current.state === 'running' && current.prompter.aborted ? 'cancelling' : current.state,
    ...(current.error ? { error: current.error } : {}),
    ...current.prompter.view(),
  });

  async function open(language, target) {
    const current = { id: randomBytes(8).toString('hex'), state: 'running', seenAt: Date.now() };
    const { prompter, done } = await run({ env, language, target });
    current.prompter = prompter;
    // A page nobody has open any more cannot answer: the setup is cancelled,
    // which also removes what it had only prepared.
    const idle = setInterval(() => {
      if (Date.now() - current.seenAt > idleMs) prompter.abort();
    }, Math.min(idleMs, 60_000));
    idle.unref();
    done.then((end) => {
      clearInterval(idle);
      Object.assign(current, end);
      prompter.changed();
    });
    session = current;
    return current;
  }

  const running = (id) => (session?.id === id && session.state === 'running' ? session : null);

  return {
    // The running setup, or a new one: on `target`, `{ change: id }` or `{ remove: id }`.
    async start(language, target = null) {
      if (session?.state !== 'running') {
        opening ??= open(language, target).finally(() => { opening = null; });
        await opening;
      }
      session.seenAt = Date.now();
      return view(session);
    },
    latest() {
      return session ? view(session) : null;
    },
    // `version`: the one the page already has; unchanged, only that is said.
    read(id, version = null) {
      if (session?.id !== id) return null;
      session.seenAt = Date.now();
      const current = view(session);
      return current.version === version ? { id, state: current.state, version, unchanged: true } : current;
    },
    // { question, value } or { question, back } answers the open question;
    // { key } or { back } presses a button of the open wait. False when it
    // no longer applies.
    answer(id, body) {
      const current = running(id);
      if (!current) return null;
      current.seenAt = Date.now();
      return typeof body.question === 'string' ? current.prompter.answer(body) : current.prompter.press(body);
    },
    cancel(id) {
      const current = running(id);
      if (!current) return null;
      current.prompter.abort();
      return view(current);
    },
  };
}
