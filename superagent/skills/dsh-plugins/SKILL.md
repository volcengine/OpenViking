---
name: dsh-plugins
description: Configure the supported local OVSA DSH plugins for Router, Worker defaults or one task with ovsa dsh plugin. Use when asked to enable, disable or inspect these capabilities; this does not install arbitrary packages or change runtime source code.
---

Use the existing shell tool, not an IM command. The local CLI uses the same configuration regardless of which runtime invokes it; only DSH sessions load these selections.

- Select the intended instance explicitly with `--instance ID`, or its known data directory with `--data-dir PATH`. Do not guess another instance. If `ovsa` is not on PATH, use the installed release's `node packages/cli/bin/ov-superagent.mjs` entrypoint with its bundled Node.
- `ovsa dsh plugin list router --instance ID` lists the supported catalog. Targets are `router`, `worker` (defaults), or a task ID such as `t123`. Each target has its own selection; task overrides do not track later default edits.
- `ovsa dsh plugin show t123 --instance ID` returns selected IDs, a revision and the last load record. Inspect them before changing anything.
- `ovsa dsh plugin set t123 agent-teams worktree --instance ID --revision HASH` replaces the entire selection. Preserve other selected IDs unless the user asked to disable them. No IDs means disable all, including extra MCP. Use only a revision from the latest read; if stale/busy, read again and reconcile rather than overwrite.

Modify only the target and capabilities the user requested. Shared filesystem access is not permission to grant yourself new capabilities, edit unrelated tasks or alter role authority. Router and Worker defaults begin with optional plugins off; previously configured Worker MCP defaults stay on, Router MCP requires explicit opt-in. The historical catalog file is `dsh/worker-mcp.json`; credentials/connection parameters are not printed by this CLI.

A successful save is pending, not loaded. Worker changes take effect on its next execution/resume. Router changes reload its logical session on the next turn using the existing Engine lifecycle; active work is not interrupted. Check `show` again after that turn and compare `lastLoad.plugins` and its timestamp with the selected values. A failed load is not activation. Do not restart an instance implicitly.

New MCP connections still require the shared host to reload after active tasks finish; this CLI switches only already-configured entries. Unsupported packages and GUI-only plugins are outside the catalog. Installing local programs such as FFmpeg is a separate requested operation, not a plugin switch. Router extensions retain its execution policy; long-running workflows belong in Workers. Neither selections nor the Skill bypass OVSA permissions.
