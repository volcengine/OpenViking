## Step 1: Install

1. Install the OpenViking plugin (requires OpenClaw 2026.8.1 or later):

   ```bash
   openclaw plugins install clawhub:@openviking/openclaw-plugin
   ```

2. Run the setup wizard. Enter `{{OPENVIKING_BASE_URL}}` as the service URL and the API key provided on this page:

   ```bash
   openclaw openviking setup
   ```

   Or configure it in one step, with the key in `OPENVIKING_API_KEY`:

   ```bash
   openclaw openviking setup --base-url {{OPENVIKING_BASE_URL}} --api-key "$OPENVIKING_API_KEY"
   ```

   In PowerShell, write `$env:OPENVIKING_API_KEY` instead of `"$OPENVIKING_API_KEY"`.

3. Configure `peer_role`: `peer_role` selects whose context a conversation is associated with. It is not a permission role. The default, `sender`, separates context by message sender; `assistant` separates it by agent; `none` does not separate it. To change it, run:

   ```bash
   openclaw openviking setup --reconfigure
   ```

4. Restart the Gateway to apply the configuration:

   ```bash
   openclaw gateway restart
   ```

## Step 2: Verify

1. Check the integration status in your terminal:

   ```bash
   openclaw openviking status
   ```

2. A result similar to the following means the integration is successful:

   ```text
   🦣 OpenViking Plugin Status

     Status: Configured
     mode:      remote
     baseUrl:   `https://api.vikingdb.cn-beijing.volces.com/openviking`
     apiKey:    set
     peer_role: sender
     accountId: not set
     userId:    not set
     slot:      active

     ✓ Server reachable (version: v0.x.xx.x)
   ```

## Troubleshoot

| Problem | Fix |
|---|---|
| Plugin not active | Re-run Install, then `openclaw gateway restart` |
| 401 / 403 | Refresh credentials |
| Old tools or commands such as `/ov-search` are missing after an upgrade | Use the `openviking__*` tools, such as `openviking__search` and `openviking__remember`. See the [upgrade notes](https://docs.openviking.net/en/agents/openclaw#upgrade-notes) |

## Reference

- Docs on Manual Settings: [OpenClaw](https://docs.openviking.net/en/agents/openclaw)
- Code: [examples/openclaw-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/openclaw-plugin)
