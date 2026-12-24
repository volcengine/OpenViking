# OpenViking Managed Service for Hermes

Connect Hermes to managed OpenViking on Volcengine or BytePlus. You do not need
to install a server or configure local models.

For [Volcengine](https://www.volcengine.com/product/openviking-service), activate the service and create an API key in the
[OpenViking console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing).
Open **User Management**, then **API Key**.

For BytePlus, have your OpenViking API key ready.
See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

## Set up

Run these commands in the Hermes profile you want to use:

```bash
hermes plugins install openviking --enable
hermes memory setup openviking
```

Accept the dependency prompts during installation; automatic recall and capture
need the Node.js bridge they install. Skip the install command if your Hermes
release already includes OpenViking; the built-in copy does not provide Quick Local.

In the wizard:

1. Choose **Personal Agent** to recall shared context and the current sender's
   context while keeping history settings. Choose **Shared Agent** to share
   history within each group or thread and recall all senders' context under
   the same OpenViking user. Shared Agent asks for confirmation.
2. If an OpenViking MCP server already exists, choose **Replace OpenViking MCP
   server**; keeping the existing configuration cancels setup. If prompted for
   a config source, choose **Create new OpenViking profile**. You can also reuse
   a saved `ovcli.conf`.
3. Choose **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.
4. For BytePlus, as for Volcengine, enter only your API key; the wizard supplies
   the service URL.
5. Choose where to save the connection. **Keep in Hermes only** saves it in
   the Hermes `.env`. **Mirror to OpenViking store** saves a local
   `ovcli.conf.<name>` and links Hermes to it. Both save credentials on this
   computer.
6. For a saved OpenViking profile, enter a name such as `hermes`. This is a
   local config name. It does not create a user or change access rights.

Older plugin versions use **OpenViking Service (VolcEngine Cloud)** for
Volcengine and **Custom** for BytePlus.

Then start a new Hermes session:

```bash
hermes
```

For a local server, the external plugin also offers **Quick Local**. It reuses
a supported Hermes language model and installs a local server and embedding model.
See the [plugin guide](https://hermes-agent.nousresearch.com/docs/plugins/openviking)
for requirements and known issues.

## Check status

```bash
hermes memory status
```

Confirm that the provider is `openviking` and its status is `available`.
This confirms saved configuration, not server health or successful extraction.

## Upgrade

```bash
hermes plugins update openviking
hermes memory setup openviking
```

After upgrading to 3.x, run setup once more to install the bridge and connect the
server's tools, then restart Hermes. Replace `viking_*` tool names in prompts and
skills with `mcp__openviking__*`, such as `mcp__openviking__search`.

## Troubleshoot

| Problem | What to do |
|---------|------------|
| Plugin is missing | Run `hermes plugins install openviking --enable` in this profile. |
| Another provider is selected | Run `hermes memory setup openviking` again. |
| Status is not available | Check the saved connection settings and any linked `ovcli.conf`. |
| No `mcp__openviking__*` tools | Run `hermes memory setup openviking` again, then restart Hermes or run `/reload-mcp`. |
| No automatic recall or capture | Node.js or the bridge is missing or outdated. Run `hermes memory setup openviking` again to install it. |

## More information

- [Hermes integration](https://docs.openviking.net/en/agents/hermes)
- [Plugin guide](https://hermes-agent.nousresearch.com/docs/plugins/openviking)
