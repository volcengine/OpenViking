/**
 * Every host module exports:
 *   ids        catalog ids it serves
 *   detect     optional, sync and read-only; default detect.mjs detectHarness
 *   prepare    optional, before the plan of an install: version probes and questions asked before Review (read-only CLIs only)
 *   plan       read-only: ctx.plan(...) entries for the Review screen
 *   install    after the confirmation; returns {status: "done"|"skipped"|"failed", fatal?}
 *   installed  async, read-only (read-only CLIs only): whether OpenViking is in this harness, for a perBin one in this
 *              bin. Asked of every harness by any uninstall, so it answers without `prepare`; true also when only
 *              leftovers uninstall() can remove are there
 *   installedElsewhere  optional, read-only: OpenViking is also where this run does not look (another dsh profile), so
 *              an uninstall keeps the shared files
 *   planUninstall  read-only: ctx.plan(...) entries of what uninstall removes and runs (planRemoval in steps/uninstall.mjs)
 *   uninstall  only where installed() said true, after the confirmation, with no prepare, bundle or credentials; returns
 *              {status: "done"|"skipped"|"failed", fatal?, manual?}. "skipped": nothing was installed. "failed" does
 *              not stop the other harnesses and exits 1; `manual` is printed at the end as what the user does instead,
 *              by default running the uninstall again. A throw counts as failed. fatal stops the run
 *   validate   returns {level: "ok"|"warn"|"fail", agentFatal, problems}; agentFatal exits 1
 *   nextSteps  the summary's entry, whose Uninstall line install.mjs adds
 *   registrations  (optional: what validation smoke-runs through host-shell.mjs)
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
import kimicode from "./kimicode.mjs";
import mcode from "./mcode.mjs";
import opencode from "./opencode.mjs";
import pi from "./pi.mjs";
import qoder from "./qoder.mjs";
import trae from "./trae.mjs";
import zcode from "./zcode.mjs";

export const HOST_MODULES = Object.freeze({
  antigravity, claude, cli, codebuddy, codex, copilot, cursor, dsh, kimicode, mcode, opencode, pi, qoder, trae, zcode,
});

export function hostModule(spec) {
  const module = HOST_MODULES[spec.module];
  if (!module) throw new Error(`No host module for ${spec.id}`);
  return module;
}
