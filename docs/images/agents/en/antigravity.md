## Step 1: Install

One installation covers the Antigravity desktop app and the `agy` CLI. You need Node.js 18+ on macOS or Linux, or Node.js 22+ on Windows.

1. Run the installer in a terminal on macOS or Linux.

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   ```

   On Windows, run this in PowerShell (Beta).

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

2. Select **Antigravity**. The installer preselects it when it finds `agy` on `PATH` or the `~/.gemini/config` directory. For a scripted install, the option is `--harness antigravity`.
3. For a managed instance, choose **OpenViking Managed Service**, select **Volcengine** or [BytePlus](https://docs.openviking.ai/en/guides/27-byteplus-setup) and enter the instance API key in the installer.

   ```text
   {{OPENVIKING_API_KEY}}
   ```

   For a server on this machine, choose **Self-hosted / local**. For a remote self-hosted server, choose **Custom URL**.

## Step 2: Verify

1. Restart the desktop app or start a new `agy` session.
2. Run the diagnostics and check for failures.

   ```bash
   node ~/.openviking/agent-integrations/antigravity/scripts/ov-memory-doctor.mjs
   ```

3. Ask Antigravity to remember a preference. After OpenViking processes the conversation, ask about it in a new session.

## Step 3: Start using

Send this message in a new Antigravity session.

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

## Troubleshoot

| Problem | Fix |
|---|---|
| Plugin missing | Check `~/.gemini/config/plugins/openviking-memory/`. If the directory is missing, run the installer again and start a new session. |
| Wrong server or 401 | Check the URL and API key in `~/.openviking/ovcli.conf`. |
| Need hook logs | Start `agy` with `OPENVIKING_DEBUG=1` and inspect `~/.openviking/logs/antigravity-hooks.log`. |
| Remove only this plugin on macOS or Linux | `curl -fsSL https://openviking.ai/install \| bash -s -- --uninstall --yes --harness antigravity` |

## Reference

- [Antigravity setup and removal](https://docs.openviking.net/en/agent-integrations/25-antigravity)
- [Antigravity hook source](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin/hosts/antigravity)
