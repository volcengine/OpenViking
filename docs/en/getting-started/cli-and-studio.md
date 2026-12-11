---
description: Install and configure the ov CLI, manage connections, and explore OpenViking Studio in your browser.
---

# CLI & Studio

OpenViking provides two built-in interfaces to the same context service:

- **`ov` CLI**: Manage connections, ingest sources, browse URIs, and run retrieval from a terminal or an agent shell.
- **OpenViking Studio**: Web UI served by OpenViking at `/studio/` to inspect files, run queries, monitor background tasks, and verify what agents actually read.

## CLI Setup (`ov`)

### Install and Set Language

The CLI talks to OpenViking over HTTP and does not require a local Python runtime or local model credentials. Install an LTS release of [Node.js](https://nodejs.org/en/download) (includes `npm`), then install `@openviking/cli`:

```bash
npm install -g @openviking/cli
ov language en
ov --version
```

For scripts or CI agents, you can set `OPENVIKING_LANG=en` or `OPENVIKING_LANG=zh-CN` instead of saving a language file; an existing saved language still takes precedence.

### Connect to a Service

Run the interactive connection wizard to add and activate a named connection (for example `local` or `cloud`):

```bash
ov config
```

| Service | Connection Type | Settings |
| --- | --- | --- |
| Local server (default) | Custom | URL: `http://127.0.0.1:1933`; leave API key empty when auth is disabled |
| Remote self-hosted server | Custom | Service URL and User/Admin key from your administrator |
| BytePlus managed service | OpenViking Managed Service → BytePlus | Enter your API key (see [Cloud Providers](../operate/deployment/cloud-providers.md)) |
| Volcengine managed service | OpenViking Managed Service → Volcengine | Keep the wizard's URL and enter your console API key |

Using the wizard keeps keys out of shell history. With API-key authentication enabled, use a User or Admin key for normal data access and a Root key for administration (see [Authentication](../operate/security/authentication.md)).

Verify the active connection (keys are masked in `ov config show`):

```bash
ov config show
ov config validate
ov health
```

### Browse, Read, and Retrieve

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

To chat with server-side **VikingBot**, use `ov chat` (requires a server started with `--with-bot`; see [VikingBot](../guides/vikingbot.md)). For managed services without VikingBot, have your local coding agent run `ov find` and `ov read` directly.

### Switch Connections and Config Files

When working with multiple environments, list and switch saved connections:

```bash
ov config list
ov config switch
ov config show
ov health
```

Sources stay on the service where they were imported; to copy data between instances, see [OVPack](../guides/features/ovpack.md).

Two separate files store client vs. server settings (see [Client Configuration](../reference/config/client.md)):

| File | Purpose |
| --- | --- |
| `~/.openviking/ovcli.conf` | Active CLI connection, credentials, and command defaults |
| `~/.openviking/ov.conf` | Models, storage, and server settings for self-hosted deployments |

### Common CLI Commands

| Task | Command |
| --- | --- |
| Browse directories | `ov ls "<directory-uri>"`, `ov tree "<directory-uri>"` |
| Semantic search | `ov find "question" --uri "<directory-uri>"` |
| Read full file content | `ov read "<file-uri>"` |
| Read directory overview | `ov overview "<directory-uri>"` |
| Check background task | `ov task status <task_id>` |
| Inspect flags | `ov --help`, `ov <command> --help` |

### Let an Agent Configure `ov`

Copy this prompt to have an agent install and configure `ov` for you. Supply the service type, connection name, and self-hosted URL; pass API keys via the interactive wizard or an existing environment variable.

<AgentPrompt>

```text
Help me install and configure the OpenViking CLI (ov) for the service I specify.

Check whether ov is installed; if needed, install it with npm install -g @openviking/cli.
If Node.js/npm is missing, explain how to install it. Set the CLI language to en.

Use my target details and ov config list -o json to reuse a matching named connection.
Before adding one, read ov config add ov-service --help or ov config add custom --help.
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

## Web Studio

OpenViking Studio is served directly by `openviking-server` at `/studio/` (default local URL: `http://127.0.0.1:1933/studio/`).

### Open and Connect

1. Ensure your OpenViking server is running (`openviking-server` locally, or your remote service URL).
2. Open `<server-url>/studio/` in a browser.
3. Select **Open source**, enter the server address (for example `http://127.0.0.1:1933`), and choose your language.
4. On the identity step, enter a User or Admin API key (leave empty if local authentication is disabled) and click **Verify connection**. Confirm the displayed Account and User, then enter Studio.

Root/Admin keys are optional management credentials; everyday browsing and retrieval run under your user identity scope. Switch or edit connections anytime from the top-left connection menu or **Connection Settings**.

### Dashboard and Filesystem

**Home** displays context volume, daily token usage, retrieval calls, and submission trends:

![Home: context data volume, token usage, and retrieval calls](/quickstart/studio/home-en.jpg)

Open **Filesystem** to expand `resources` (shared/project documents), `user` (user memories), and `agent` (shared skills and tools). Select any file to preview or inspect raw source, copy its `viking://` URI, upload new files via **Add resource**, or access [Snapshots](../guides/features/snapshots.md) and [OVPack](../guides/features/ovpack.md) from the toolbar:

![Filesystem: reading the Lighthouse project resource](/quickstart/studio/files-en.jpg)

### Retrieval and Task Center

Open **Retrieval** to test queries against a chosen scope (such as `viking://resources/lighthouse-demo`):

![Retrieval: results scoped to the Lighthouse directory](/quickstart/studio/retrieval-en.jpg)

| Method | When to Use |
| --- | --- |
| `find` | Semantic search for a standalone query |
| `search` | Session-aware retrieval incorporating conversation intent |
| `grep` | Exact text or regular-expression matching inside files |
| `glob` | Path-pattern matching across URIs |

Each result shows its URI, description, context layer, and score; click through to verify claims against source text.

Open **Task Center** to monitor asynchronous resource imports, session commits, and index rebuilds—including pipeline stage progress, duration, and execution logs:

![Task details: completed resource processing and its pipeline steps](/quickstart/studio/task-en.jpg)

### Other Studio Pages

| Page | Purpose | Learn More |
| --- | --- | --- |
| **Sessions** | Browse conversation records and memory changes from commits | [Memory and Sessions](../guides/features/memory-and-sessions.md) |
| **VikingBot** | Chat with the built-in agent (requires `--with-bot`) | [VikingBot](../guides/vikingbot.md) |
| **Skills** | Browse and manage reusable Agent Skills | [Skills](../guides/features/skills.md) |
| **Compile** | Compile sources into Wikis or other outputs (requires Compile Runtime) | [Context Compilation](../guides/features/context-compilation.md) |
| **Scheduled Sync** | Manage periodic resource watch jobs | [Resources & Content API](../reference/api/resources-and-content.md) |
| **Request Logs / Monitoring** | Inspect requests, queue health, models, and storage status | [Monitoring](../operate/observability/monitoring.md) |
| **Gateway** | Manage model upstreams, context profiles, and gateway keys | [Gateway Overview](../guides/gateway/overview.md) |

Visible pages and data scopes depend on server configuration and permissions (see [Access Control](../operate/security/access-control.md)).

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| `npm` or `ov` not found | Reopen your terminal; confirm npm's global bin directory is in `PATH`. |
| npm permission error (`EACCES`) | Fix global prefix permissions per the [npm permissions guide](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally). |
| Command prompts for a language | Run `ov language en` or `ov language zh-CN` (or set `OPENVIKING_LANG`). |
| Connection or auth error | Check `ov config show`, run `ov config validate`, and verify key type in [Authentication](../operate/security/authentication.md). |
| `ov chat` returns `404` | Target service does not expose VikingBot; start local server with `--with-bot` or use an external agent with `ov`. |
| Directory overview missing | Check task status in Task Center; overview generation depends on processing mode (see [Context Model](../concepts/context-model.md)). |

## Next Steps

- Connect your coding agent in one prompt: [Agent Onboarding](agent-onboarding.md).
- Import and organize your own project corpus: [Resources](../guides/features/resources.md).
- Tune and evaluate retrieval quality: [Retrieval Guide](../guides/features/retrieval.md).
