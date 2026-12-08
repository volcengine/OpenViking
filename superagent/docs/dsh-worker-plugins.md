# Local DSH plugin configuration

Router and Worker use one configuration mechanism in the shared SDK host. There is no DSH-specific `/plugin` IM command or card. Use the local CLI directly or optionally copy `skills/dsh-plugins` into an enabled skill directory for your agent. It is not installed or enabled automatically.

```
ovsa dsh plugin list router --instance my-agent
ovsa dsh plugin show worker --instance my-agent
ovsa dsh plugin set worker agent-teams worktree --instance my-agent --revision HASH
```

Targets: `router`, `worker` defaults, or `t123` for an independent task override. `set` replaces the entire selection, so preserve IDs you still want. No IDs disables everything. Use the revision returned by `show`; stale or concurrent writes fail. `--data-dir PATH` can select an explicit instance data directory instead of its deployment name. Results are JSON, usable by people and any agent runtime through the existing shell. Only DSH consumes this configuration.

The supported catalog is Auto review, Ralph, Git worktrees, badge, Agent Teams and the existing configured MCP entries. Optional plugins default off. Extra MCP defaults stay enabled for Workers and disabled for Router until explicitly selected. No arbitrary package install, upgrade or GUI-only plugin loading is provided. The Skill explains usage; validation and atomic revision-checked persistence belong to the CLI.

For compatibility, selections remain in `<dataDir>/dsh/worker-plugin-selection.json`: `scopes.defaults` is Worker defaults, `scopes.t123` a task snapshot, and `scopes.router` the independent Router selection. Existing selections need no migration. Both roles use native presets generated from the same selection logic; OVSA authority and the Router's work budget remain enforced. Custom MCP and optional work tools are counted by Router policy, and waiting is delegated to Workers. Shared process scope is not an OS security boundary.

Saving does not interrupt active work. Worker loads on its next execution/resume; Router uses its Engine's existing between-turn reload and native resume. Status reports the last loaded/failed selection separately from current saved values, never equates saving to activation. Errors do not silently fall back to a different selection. The task must actually execute again before a pending change loads.

The historical MCP catalog remains `<dataDir>/dsh/worker-mcp.json`. Changing its server connections requires reloading the host after active tasks finish; selecting existing entries does not. This is not generic HMR. Root selections propagate to native descendants with the same role authority; enabling Teams or Ralph is not permission to use it without the task requiring it. Router long work still belongs in Workers. Active tasks, worktrees and existing task-board records are not deleted by disabling a capability.
