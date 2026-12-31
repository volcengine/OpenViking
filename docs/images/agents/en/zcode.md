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

   Requires Node.js 18+ (22+ on Windows).

2. The installer will ask which harnesses to install for (select **ZCode**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Older installers use **Custom URL** for BytePlus. Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Restart ZCode.
2. Confirm `~/.zcode/cli/config.json` contains `hooks.enabled: true`, OpenViking entries under `hooks.events`, and `mcp.servers.openviking`.
3. Run `node $HOME/.openviking/agent-integrations/zcode/scripts/ov-memory-doctor.mjs` to check the installation and the server connection.

## Step 3: Start using

Start a new ZCode session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| Hooks do not run | Re-run Install and restart ZCode |
| MCP tools are missing | Check the absolute command path of `mcp.servers.openviking` in `~/.zcode/cli/config.json` |
| Duplicate captures | Run `curl -fsSL https://openviking.ai/install \| bash -s -- --uninstall --yes --harness zcode`; on Windows (PowerShell): `& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness zcode`, then reinstall |
| Need logs | `OPENVIKING_DEBUG=1` and `~/.openviking/logs/zcode-hooks.log` |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [ZCode](https://docs.openviking.net/en/agents/zcode)
