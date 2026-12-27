import { join } from "node:path";

import { userOvDir } from "../../lib/home.mjs";

/** The directory the Codex plugin has always kept its own files in. */
export function getStateDir() {
  return process.env.OPENVIKING_CODEX_STATE_DIR || join(userOvDir(), "codex-plugin-state");
}
