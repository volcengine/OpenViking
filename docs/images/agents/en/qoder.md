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

   Requires Node.js 18+ (22+ on Windows), and `qodercli` or the CN build `qoderclicn` on `PATH`.

2. The installer will ask which harnesses to install for (select **Qoder CLI**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Start a new `qodercli` session (`qoderclicn` for the CN build).
2. Run `qodercli plugins list` and confirm that `openviking-memory@openviking` is enabled.
3. In the session, confirm that the `openviking` MCP server is connected.

## Step 3: Start using

Start a new Qoder session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| The plugin is not listed | Check that `qodercli` is on `PATH`, re-run Install, then start a new session |
| MCP does not connect | Check the URL and API key in `~/.openviking/ovcli.conf`, then start a new session |
| MCP tools ask for permission in `-p` runs | Add a permission rule for the `openviking` MCP server, or use a permissive permission mode |
| Hooks need Git Bash on Windows | Upgrade to Qoder CLI 1.1.88 or later, then re-run Install |
| Need logs | Start Qoder with `OPENVIKING_DEBUG=1` and check `~/.openviking/logs/qoder-hooks.log` |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [Qoder CLI](https://docs.openviking.net/en/agents/qoder)
