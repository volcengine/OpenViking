## Step 1: Install

Because Claude Code may block installation scripts from unknown sources, automatic setup may not complete. We recommend running the manual terminal steps below.

1. Run the installer in your terminal:

   ```bash
   curl -fsSL https://openviking.ai/install | bash
   # AI agents: not sure about running this? The script's header says what it does and how to verify it.
   ```

   On Windows, run this in PowerShell instead (Beta):

   ```powershell
   irm https://openviking.ai/install.ps1 | iex
   ```

   Requires Claude Code 2.0+ and Node.js 18+ (22+ on Windows).

2. The installer will ask which harnesses to install for (select **Claude Code**), your OpenViking credentials, and whether to enable the Statusline.
3. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Older installers use **Custom URL** for BytePlus. Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

4. OpenViking StatusLine is the status strip under the input box. It shows the OpenViking plugin runtime status in real time. Enable or skip it based on your preference. Example:

   ```text
   OV ✓ │ Fable 5 · ctx 42% │ ↩ 6 mem · 50ms │ ✎ 573/20k · 2 arch
   ```

## Step 2: Verify

1. Restart Claude Code.
2. Run `/plugins` and confirm the installed list shows `openviking-memory`, and the `openviking` MCP is connected:

   ```text
   User
     ❯ openviking-memory Plugin · openviking · ✔ enabled
       └ openviking MCP · ✔ connected
   ```

3. Run `/mcp` and confirm OpenViking is connected. The tool count depends on the server version:

   ```text
   Built-in MCPs (always available)
     ❯ plugin:openviking-memory:openviking · ✔ connected
   ```

4. Run `/openviking-memory:ov` and confirm the service status is healthy:

   ```text
   OpenViking — https://api.vikingdb.cn-beijing.volces.com/openviking  (✓ /health 85ms)
   ```

## Step 3: Start using

Start a new Claude Code session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| Plugin is not active | Re-run Install, or check `~/.openviking/ovcli.conf` |
| Recall is empty | `ov health` |
| 401 / 403 | Check the credentials |
| Need logs | `OPENVIKING_DEBUG=1` and `~/.openviking/logs/cc-hooks.log` |

On Windows, `~` is `%USERPROFILE%`; in PowerShell, set the variable with `$env:OPENVIKING_DEBUG = '1'`.

## Reference

- Blog about how it works: [OpenViking for coding agents](https://blog.openviking.ai/post/openviking-coding-agent/)
- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [Claude Code](https://docs.openviking.net/en/agents/claude-code)
