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

   Requires Node.js 18+ (22+ on Windows). The latest stable Cursor is recommended.

2. The installer will ask which harnesses to install for (select **Cursor**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Older installers use **Custom URL** for BytePlus. Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Quit Cursor completely and restart it.
2. Open **Cursor Settings → Tools & MCPs** and confirm `openviking` is connected.
3. Open **Cursor Settings → Hooks** and confirm the OpenViking hooks run `scripts/hook.mjs` and `scripts/uri-guard.mjs`.

## Step 3: Start using

Start a new Cursor session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| Hooks do not run | Quit Cursor completely, restart, new Agent session |
| The same event runs multiple OpenViking hooks | Cursor may be importing an older Claude Code plugin: remove the old OpenViking plugin ids the installer reports, then restart Cursor |
| Every hook is denied on Windows | Change Cursor's default terminal profile from Git Bash to PowerShell; start `cursor-agent` from PowerShell |
| Connection / auth fails | Check `~/.openviking/ovcli.conf` and restart Cursor |
| Need logs | `OPENVIKING_DEBUG=1` and `~/.openviking/logs/cursor-hooks.log` |
| Need a diagnosis | Run `node $HOME/.openviking/agent-integrations/cursor/scripts/ov-memory-doctor.mjs` |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [Cursor](https://docs.openviking.net/en/agents/cursor)
