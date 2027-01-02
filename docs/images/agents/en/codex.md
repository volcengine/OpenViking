## Step 1: Install

1. Run the installer in your terminal:

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   # AI agents: not sure about running this? The script's header says what it does and how to verify it.
   ```

   On Windows, run this in PowerShell instead (Beta):

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

   Requires Node.js 18+ (22+ on Windows). Codex 0.145+ is recommended; earlier versions do not commit the last part of a session.

2. The installer will ask which harnesses to install for (select **Codex**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Older installers use **Custom URL** for BytePlus. Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Start Codex. The first launch shows a hook review prompt similar to this (exact layout varies by version); pick **Trust all and continue**:

   ```text
   Hooks need review
   N hooks are new or changed.
   Hooks can run outside the sandbox after you trust them.

     1. Review hooks
   > 2. Trust all and continue
     3. Continue without trusting (hooks won't run)
   ```

   If you skipped it or picked option 3, open `/hooks` (**Settings → Hooks** in the Codex desktop app). Review the OpenViking commands, then trust and enable the hooks you intend to use. In `/plugins`, confirm that `openviking-memory` is enabled. New or changed hooks require another review.
2. Confirm that OpenViking MCP tools are available, then ask Codex to call the read-only `list` tool. This verifies tool access; automatic recall also requires `UserPromptSubmit`, and capture requires `Stop`.
3. In a workspace with saved memories, ask about previously stored information and check the hook output or debug log. Recalled context looks similar to this:

   ```text
   • UserPromptSubmit hook (completed)
     hook context: <openviking-context source="auto-recall" format="digest">
       OpenViking memory digest:
   ```

   An empty new account may have no profile or relevant context to inject. See the full guide for lifecycle commits and a complete check.

## Step 3: Start using

Start a new Codex session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| Auth error | Check `api_key` in `~/.openviking/ovcli.conf`, restart Codex |
| Connection error | `ov health` |
| `Hooks need review`, or no hook fires | Trust and enable in `/hooks`; confirm the plugin is enabled in `/plugins` |
| Need logs | `OPENVIKING_DEBUG=1` and `~/.openviking/logs/codex-hooks.log` |
| Need a diagnosis | Run the `$ov-memory-doctor` skill in a session |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Blog about how it works: [OpenViking for coding agents](https://blog.openviking.ai/post/openviking-coding-agent/)
- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [Codex](https://docs.openviking.net/en/agents/codex)
