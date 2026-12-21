/**
 * Every host module exports:
 *   ids        catalog ids it serves
 *   detect     optional, sync and read-only; default detect.mjs detectHarness
 *   prepare    optional, before the plan: version probes and questions asked before Review (read-only CLIs only)
 *   plan       read-only: ctx.plan(...) entries for the Review screen
 *   install    after the confirmation; returns {status: "done"|"skipped"|"failed", fatal?}
 *   uninstall  only for spec.uninstall === "installer"; runs with no bundle and no credentials
 *   validate   returns {level: "ok"|"warn"|"fail", agentFatal, problems}; agentFatal exits 1
 *   nextSteps, registrations (optional: what validation smoke-runs through host-shell.mjs)
 * Imports are static so the installer.zip build can follow them.
 */

import antigravity from "./antigravity.mjs";
import claude from "./claude.mjs";
import cli from "./cli.mjs";
import codebuddy from "./codebuddy.mjs";
import codex from "./codex.mjs";
import copilot from "./copilot.mjs";
import cursor from "./cursor.mjs";
import dsh from "./dsh.mjs";
import kilo from "./kilo.mjs";
import kimicode from "./kimicode.mjs";
import mcode from "./mcode.mjs";
import opencode from "./opencode.mjs";
import pi from "./pi.mjs";
import qoder from "./qoder.mjs";
import trae from "./trae.mjs";
import zcode from "./zcode.mjs";

export const HOST_MODULES = Object.freeze({
  antigravity, claude, cli, codebuddy, codex, copilot, cursor, dsh, kilo, kimicode, mcode, opencode, pi, qoder, trae, zcode,
});

export function hostModule(spec) {
  const module = HOST_MODULES[spec.module];
  if (!module) throw new Error(`No host module for ${spec.id}`);
  return module;
}
