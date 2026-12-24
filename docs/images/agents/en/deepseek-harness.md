## Step 1: Install

Run the installer:

```bash
curl -fsSL https://openviking.ai/install | bash
# AI agents: not sure about running this? The script's header says what it does and how to verify it.
```

On Windows, run this in PowerShell instead (Beta):

```powershell
irm https://openviking.ai/install.ps1 | iex
```

Requires DSH 0.1.7-rc.2+. The installer needs Node.js 18+ (22+ on Windows); the `dsh` CLI also needs pnpm (`npm install -g pnpm`).

The installer asks for the harness and OpenViking credentials:

1. Select **DeepSeek Harness**. The plugin goes into the `web` profile; for another profile, run the command with `bash -s -- --dsh-profile <name>` in place of `bash`, or on Windows run `& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --dsh-profile <name>`.
   With the DeepSeek Harness Desktop app on macOS or Windows, also select **DeepSeek Harness Desktop** (selected by default when Desktop is found). Before running the installer, open Desktop once and quit it (⌘Q on macOS, the tray icon on Windows); reopen it afterwards. You can also [install by hand](https://docs.openviking.net/en/agents/dsh#desktop-plugins-page) from Desktop's **Plugins** page.
2. Select **OpenViking Managed Service**, then **Volcengine** or **BytePlus**.

   - **Volcengine:** enter your service API key. The installer supplies the URL.
   - **BytePlus:** enter your API key. See [BytePlus setup](https://docs.openviking.ai/en/operate/deployment/cloud-providers).

   Older installers use **Custom URL** for BytePlus. Use the API key for the selected instance:

{{OPENVIKING_API_KEY_BLOCK}}

## Step 2: Verify

1. Run `dsh --profile web` and open a new conversation. Confirm that “context injection · openviking-memory” appears at the top.
2. Confirm that the model has `mcp__openviking__*` tools and can call them.
3. For Desktop, open a new conversation in the app and check the same two points. `--dump-config` does not work for Desktop's `desktop` profile; check that `~/.dsh/profiles/desktop/package.json` lists the plugin under `dsh.profile.bundles` instead.

## Step 3: Start using

Start a new DeepSeek Harness session and send:

```text
Follow https://docs.openviking.net/agents/en/onboarding.md to walk me through my first use of OpenViking.
```

The agent checks the connection and walks you through the first use.

## Troubleshooting

| Issue | What to check |
|---|---|
| No context injection or OpenViking tools | Run `dsh --profile web --dump-config` and confirm it contains `openviking-memory`; otherwise rerun the installer or run `dsh plugin --profile web add @openviking/dsh-memory-plugin` |
| Desktop shows nothing after installing | Quit Desktop (⌘Q on macOS, the tray icon on Windows; closing the window only hides it) and reopen it; in **Plugins**, check that the plugin is enabled |
| `profile "desktop" is managed exclusively by the Electron application` | Only Desktop's own `dsh` command can change the `desktop` profile, and nothing can start it; see the full guide's [Desktop section](https://docs.openviking.net/en/agents/dsh#deepseek-harness-desktop) |
| Installed into the wrong profile | The installer uses `web`; rerun it with `--dsh-profile <name>` as shown in step 1 |
| DSH reports the plugin is incompatible with this dsh version | The plugin accepts every DSH 0.x release from `0.1.7-rc.2` on; on an older DSH, upgrade it or install `@openviking/dsh-memory-plugin@0`; on DSH 1.0 or later, update the plugin or run `dsh plugin allow-version` |
| Plugin fails to start after a DSH upgrade | Newer 0.x releases are admitted without prior verification; pin DSH to a verified release such as `0.2.0-rc.2` and open an issue |
| Package reported missing from npm | pnpm rejects releases younger than 24 hours by default; wait and retry, or add the exact version to `minimumReleaseAgeExclude` in `pnpm-workspace.yaml` |
| Recall returns no history | Run `curl "$(jq -r '.url' ~/.openviking/ovcli.conf)/health"` to confirm the server is healthy, then check the endpoint and make sure the prompt is at least 3 characters long |
| OpenViking returns 401 / 403 | Check the API key; trusted-mode deployments must also check `OPENVIKING_ACCOUNT` and `OPENVIKING_USER` |
| Memories from other projects appear | Set `OPENVIKING_RECALL_PEER_SCOPE=actor` to limit peer memories to the active peer; user-level memories remain shared |
| Nothing committed after a crash | Commits run at the token threshold, compaction, and session teardown; queued writes replay at the next session start |
| Need a diagnosis | Run `node $HOME/.dsh/profiles/web/node_modules/@openviking/dsh-memory-plugin/scripts/ov-memory-doctor.mjs` (replace `web` with your profile) |

## References

- Source: [examples/dsh-memory-plugin](https://github.com/volcengine/OpenViking/tree/main/examples/dsh-memory-plugin)
- Full guide: [DeepSeek Harness](https://docs.openviking.net/en/agents/dsh)
