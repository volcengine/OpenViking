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

2. The installer will ask which harnesses to install for (select **Kimi Code**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Older installers use **Custom URL** for BytePlus. Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Start a new session in Kimi Code; do not use `/reload`.
2. Confirm `~/.kimi-code/plugins/installed.json` (under `$KIMI_CODE_HOME` if set) contains the `openviking-memory` entry, and that the plugin is enabled in Kimi Code.
3. In a new session, ask about something you mentioned earlier to confirm recall.

## Step 3: Start using

Start a new Kimi Code session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| Plugin is not loaded | Check that `~/.kimi-code/plugins/managed/openviking-memory/` exists; if not, re-run Install, then start a new session |
| Wrong server / 401 | Check `~/.openviking/ovcli.conf` and the API key |
| Need logs | `OPENVIKING_DEBUG=1` and `~/.openviking/logs/kimicode-hooks.log` |
| Need a diagnosis | Ask Kimi Code to use the `ov-memory-doctor` skill |
| Remove only this plugin | `curl -fsSL https://openviking.ai/install \| bash -s -- --uninstall --yes --harness kimicode`; on Windows (PowerShell): `& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness kimicode` |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [Kimi Code](https://docs.openviking.net/en/agents/kimicode)
