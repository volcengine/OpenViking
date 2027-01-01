#!/usr/bin/env node
/** The hook entry: `hook.mjs <event> <host>`. */
import { runHookProcess } from "../lib/flow/entry.mjs";
import { loadHost } from "../hosts/index.mjs";

const hostId = process.argv[3] || process.env.OPENVIKING_HOOK_SOURCE || "";
const host = await loadHost(hostId);
if (host) await runHookProcess(host);
else process.stderr.write(`openviking: no hook adapter for ${hostId || "?"}\n`);
