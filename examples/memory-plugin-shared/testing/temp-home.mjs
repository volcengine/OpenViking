/**
 * Imported first by a test file, before the modules it tests: points this
 * process's home at a fresh temp directory, for the modules that read it as
 * they load (a top-level loadConfig, the default ovcli.conf path) and for every
 * child that inherits process.env. Without it such a test reads the developer's
 * real ~/.openviking/ovcli.conf and ov.conf and writes the workspace identity
 * cache into their profile.
 *
 * Both HOME and USERPROFILE (test-home.mjs says why), and the OPENVIKING_
 * variables that name the developer's own files are dropped; a test sets the
 * ones it needs afterwards.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { homeEnv } from "../test-home.mjs";

export const TEMP_HOME = mkdtempSync(path.join(tmpdir(), "ov-test-home-"));

for (const name of ["OPENVIKING_HOME", "OPENVIKING_STATE_DIR", "OPENVIKING_CLI_CONFIG_FILE", "OPENVIKING_CONFIG_FILE"]) {
  delete process.env[name];
}
Object.assign(process.env, homeEnv(TEMP_HOME));

process.on("exit", () => {
  try { rmSync(TEMP_HOME, { recursive: true, force: true }); } catch {}
});
