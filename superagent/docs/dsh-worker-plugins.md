# DSH Worker plugin selection

When the Worker runtime is DSH, the authenticated owner can send `/plugin` in a
Lark direct chat. The card offers Auto review, Ralph, Git worktrees, the DSH badge
skill, and Agent Teams together. Configured extra Worker MCP servers appear in
the same form. Changing a selector does nothing until **Confirm apply** is
pressed. **Cancel** leaves the saved settings alone.

`/plugin` edits Worker defaults. `/plugin t123` edits only that task and its
native descendants. Explicit task selections are complete snapshots and no
longer follow later default edits. All five optional capabilities start off;
configured MCP servers start on. This does not change Router settings or grant
the model profile/package administration.

Selections load at the next Worker turn, including a resumed session. A running
turn and its descendants retain their current composition until they finish.
There is no automatic restart, cancellation, or new conversation. The card
reports **saved, pending next turn**, not **enabled**, after confirmation.
Reopening `/plugin t123` compares the saved selection with the last successful
load; startup failures remain explicit failures. A task which never runs again
never applies its pending selection.

## Optional capabilities

- Auto review uses the calling agent's model for an extra review before tool
  execution. Approval policy is `never`: denials and invalid reviewer responses
  do not execute the tool and cannot leave an unanswered GUI approval prompt.
  Auto review is not an OS sandbox. Confirming its switch selects Auto for that
  Worker session; Router remains Full access as before.
- Ralph is available only on explicit request, with a deployment ceiling of 64
  rounds. Each round creates a fresh native child. Enabling it does not start a
  loop by itself.
- Git worktrees require a Git repository. `create_worktree` creates and enters
  a checkout; `working_directory` can leave it. Turning the switch off does not
  delete branches/checkouts. Checkouts are retained on session archive.
- The badge provider exposes `dsh-badge` through the ordinary skill tool.
- Team mode uses the root session's durable task board; native descendants
  inherit the root. Turning it off does not erase the board or kill children.

These packages ship with DSH 0.2.2-rc.5. The card does not install or upgrade
packages. The shared-host plugin inventory is included as a read-only table:
shared services and UI-only plugins cannot safely be toggled as if they were
isolated Worker plugins. This is not arbitrary third-party plugin HMR.

## Storage and boundaries

Selections are stored atomically in `<dataDir>/dsh/worker-plugin-selection.json`.
The trusted daemon supplies task identities; the card cannot choose a host role,
authority token, plugin module, or package path. Callback tokens are private to
the authenticated owner/chat, expire after ten minutes, and are single-use.
Stale settings, changed catalogs, missing fields, and non-owner/group actions
are rejected before writes. The application retains the existing owner-only
private-chat policy for Worker configuration.

Preset declarations are task-specific. A new native turn loads a fresh revision
under the same task preset identity; child spawn uses that identity as well.
Logical channel release unregisters its preset after descendants drain. Root
session policy and Core authority checks still apply, including to resumed tasks.
MCP selection controls enablement only; changing MCP connection configuration
still follows [the Worker MCP configuration lifecycle](dsh-worker-mcp.md).

The card requires Lark callback delivery. Other connectors return an explicit
unsupported message. No profile `cordis.patch.yml` or package manifest is edited.
