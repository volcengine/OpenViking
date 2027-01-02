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

2. The installer will ask which harnesses to install for (select **MiniMax Code**) and for OpenViking credentials. In the OpenViking credential step, choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Use the API key for the selected instance:

   ```text
   {{OPENVIKING_API_KEY}}
   ```

## Step 2: Verify

1. Start a new MiniMax Code session and confirm that the `openviking` MCP server is connected.
2. Run `node $HOME/.openviking/agent-integrations/mcode/scripts/ov-memory-doctor.mjs` and confirm that it reports no ✗.
3. Tell MiniMax Code a test preference. After memory extraction completes, start a new session in the same workspace and ask about it.

## Step 3: Start using

Start a new MiniMax Code session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshoot

| Problem | Fix |
|---|---|
| Hooks do not run | Check that `~/.minimax/hooks.json` contains `"enabled": true`; if not, re-run Install, then start a new session |
| MCP tools are missing | Check the `openviking` server in `~/.minimax/mcp.json`, then start a new session |
| MCP does not connect | Check the URL and API key in `~/.openviking/ovcli.conf`, then start a new session |
| Need logs | Set `"debug": true` under `plugin.mcode` in `~/.openviking/ovcli.conf`, run a turn, then check `~/.openviking/logs/mcode-hooks.log` |

## Reference

- Code: [examples/agent-hook-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/agent-hook-plugin)
- Full guide: [MiniMax Code](https://docs.openviking.net/en/agents/mcode)
