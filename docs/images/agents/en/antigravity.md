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

2. The installer will ask which harnesses to install for (select **Antigravity**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Restart the Antigravity app, or start a new `agy` session. One install covers both.
2. Run `node $HOME/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs` and confirm that it reports no ✗.
3. Tell Antigravity a test preference. After memory extraction completes, start a new session and ask about it.

## Step 3: Start using

Start a new Antigravity session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| The installer stops at the plugin directory | Move `~/.gemini/config/plugins/openviking-memory` away, then re-run Install |
| Every OpenViking tool appears twice | Re-run Install; it keeps the OpenViking server you configured and drops the plugin's copy |
| MCP does not connect | Check the URL and API key in `~/.openviking/ovcli.conf`, then start a new session |
| Need logs | Start `agy` with `OPENVIKING_DEBUG=1` and check `~/.openviking/logs/antigravity-hooks.log` |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [Antigravity](https://docs.openviking.net/en/agents/antigravity)
