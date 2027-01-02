#!/usr/bin/env node
import { runHookProcess } from "./shared/flow/entry.mjs";
import host from "./host.mjs";
import { readHookStdin } from "./shared/async-writer.mjs";
import { resolveWorkspaceIdentity } from "./shared/workspace-identity.mjs";

if (process.argv[2] === "gitPeer") {
  const { cwd } = JSON.parse(await readHookStdin());
  process.stdout.write(
    resolveWorkspaceIdentity({ cwd, cache: false }).vars.git_remote,
  );
} else {
  await runHookProcess(host);
}
