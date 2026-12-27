import type { Host } from "./host.d.mts";

/** Event in argv[2], JSON payload on stdin; detached workers use the saved environment. */
export function runHookProcess(host: Host): Promise<void>;
