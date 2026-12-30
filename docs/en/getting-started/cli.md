---
description: Install and configure the ov CLI, manage multiple service connections, browse viking:// URIs, and run semantic retrieval from your terminal or agent.
---

# CLI Setup

`ov` is OpenViking's command-line client. It communicates with OpenViking over HTTP and requires no local Python runtime or local model credentials — source processing uses the server's models. For the full command syntax and scripted multi-profile setup, see the [`ov` CLI Reference](../reference/cli/ov.md) and [CLI Configuration and Profiles](../reference/cli/cli-config.md).

## Install and Set Language

Install an LTS release of [Node.js](https://nodejs.org/en/download) (includes `npm`), then install `@openviking/cli` globally (`ov lang` is a short alias for `ov language`):

```bash
npm install -g @openviking/cli
ov language en   # or: ov lang en
ov --version
```

On Linux RISC-V, install Node.js and npm from your distribution; official Node.js builds do not currently provide `linux-riscv64` binaries.

For scripts or CI agents, you can set `OPENVIKING_LANG=en` or `OPENVIKING_LANG=zh-CN` instead of saving a language file; an existing saved language still takes precedence.

## Connect to a Service

Run the interactive connection wizard to add and activate a named connection (for example `local` or `cloud`):

```bash
ov config
```

| Service | Connection Type | Settings |
| --- | --- | --- |
| Local server (default) | Custom | URL: `http://127.0.0.1:1933`; leave API key empty when auth is disabled |
| Remote self-hosted server | Custom | Service URL and User/Admin key from your administrator |
| Volcengine managed service | OpenViking Managed Service → Volcengine | Keep the wizard's URL and enter your console API key (see [Cloud Providers](../operate/deployment/cloud-providers.md)) |
| BytePlus managed service | OpenViking Managed Service → BytePlus | Enter your instance API key |

Using the wizard keeps keys out of shell history. With API-key authentication enabled, use a User or Admin key for normal data access and a Root key for administration (see [Authentication](../operate/security/authentication.md)).

Verify the active connection (keys are masked in `ov config show`):

```bash
ov config show
ov config validate
ov health
```

## Browse, Read, and Retrieve

List resources, inspect a directory tree, and read a source file:

```bash
ov ls viking://resources
ov tree viking://resources/lighthouse-demo
ov read "<file-uri>"
```

Search by meaning within a directory (if you have not imported the sample yet, see [Quickstart](quickstart.md)):

```bash
ov find "How should the first version of the Lighthouse project collect user feedback?" --uri viking://resources/lighthouse-demo
```

To chat with server-side **VikingBot**, use `ov chat` (requires a server started with `--with-bot`; see [VikingBot](../agents/vikingbot.md)). For managed services without VikingBot, have your local coding agent run `ov find` and `ov read` directly.

## Switch Connections and Config Files

When working with multiple environments, list and switch saved connections:

```bash
ov config list
ov config switch
ov config show
ov health
```

Sources stay on the service where they were imported; to copy data between instances, see [OVPack](../features/ovpack.md).

Two separate files store client vs. server settings (see [Client Configuration](../reference/config/client.md)):

| File | Purpose |
| --- | --- |
| `~/.openviking/ovcli.conf` | Active CLI connection, credentials, and command defaults |
| `~/.openviking/ov.conf` | Models, storage, and server settings for self-hosted deployments |

## Common CLI Commands

| Task | Command |
| --- | --- |
| Browse directories | `ov ls "<directory-uri>"`, `ov tree "<directory-uri>"` |
| Semantic search | `ov find "question" --uri "<directory-uri>"` |
| Read full file content | `ov read "<file-uri>"` |
| Read directory overview | `ov overview "<directory-uri>"` |
| Check background task | `ov task status <task_id>` |
| Inspect flags | `ov --help`, `ov <command> --help` |

For the complete command list and scripted profile management, see [`ov` CLI Reference](../reference/cli/ov.md) and [CLI Configuration and Profiles](../reference/cli/cli-config.md).

## Let an Agent Configure `ov`

Copy this prompt to have an agent install and configure `ov` for you. Supply the service type, connection name, and self-hosted URL; pass API keys via the interactive wizard or an existing environment variable.

<AgentPrompt>

```text
Help me install and configure the OpenViking CLI (ov) for the service I specify.

Check whether ov is installed; if needed, install it with npm install -g @openviking/cli.
If Node.js/npm is missing, explain how to install it. Set the CLI language to en.

Use my target details and ov config list -o json to reuse a matching named connection.
Before adding one, read ov config add ov-service --help or ov config add custom --help.
For a managed service, use ov config add ov-service with --provider volcengine or --provider byteplus;
a BytePlus API key requires --provider byteplus.
Save it with an explicit --name and activate the confirmed target.
Ask for any missing service type, URL, or credential source.
If the name already exists with different settings, explain the difference and ask before replacing it.

Read an API key from an existing environment variable with --api-key-env, or pass it via --api-key-stdin.
If no secure input method is available, guide me to run ov config in my terminal to enter the key.
Use ov config show to display settings without exposing credentials.

Run ov config validate and ov health, and inspect their actual results.
Report the active service address, check results, and any remaining issues.
This task covers installation and connection; source imports will be specified in a later task.
```

</AgentPrompt>

## Uninstall

Run:

::: code-group

```bash [macOS / Linux]
curl -fsSL https://openviking.ai/install | bash -s -- --uninstall --yes --harness cli
```

```powershell [Windows PowerShell (Beta)]
& ([scriptblock]::Create((irm https://openviking.ai/install.ps1))) --uninstall --yes --harness cli
```

:::

Uninstall removes the global `@openviking/cli` package; `~/.openviking/ovcli.conf` and the saved language are preserved.

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| `npm` or `ov` not found | Reopen your terminal; confirm npm's global bin directory is in `PATH`. |
| npm permission error (`EACCES`) | Fix global prefix permissions per the [npm permissions guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally). |
| Command prompts for a language | Run `ov language en` or `ov language zh-CN` (or set `OPENVIKING_LANG`). |
| Connection or auth error | Check `ov config show`, run `ov config validate`, and verify key type in [Authentication](../operate/security/authentication.md). |
| `ov chat` returns `404` | Target service does not expose VikingBot; start local server with `--with-bot` or use an external agent with `ov`. |

## Next Steps

- Look up all subcommands, flags, and scripted profiles: [`ov` CLI Reference](../reference/cli/ov.md) · [CLI Configuration and Profiles](../reference/cli/cli-config.md).
- Browse context, run queries, and monitor tasks visually in [Web Studio](studio.md).
- Connect your coding agent in one prompt: [Agent Onboarding](../agents/onboarding.md).
- Import and organize your own project corpus: [Resources](../features/resources.md).
