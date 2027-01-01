---
description: Explore OpenViking Studio in your browser to inspect files and memories, test retrieval, monitor background tasks, and manage the Context API or Skills.
---

# Web Studio

OpenViking Studio is a browser-based workspace served directly by `openviking-server` at `/studio/` (default local URL: `http://127.0.0.1:1933/studio/`). Use it to browse `viking://` files, test queries against your corpus, monitor background processing tasks, and verify what agents actually read.

## Open and Connect

1. Ensure your OpenViking server is running (`openviking-server` locally, or your remote service URL).
2. Open `<server-url>/studio/` in a browser.
3. Select **Open source**, enter the server address (for example `http://127.0.0.1:1933`), and choose your language.
4. On the identity step, enter a User or Admin API key (leave empty if local authentication is disabled) and click **Verify connection**. Confirm the displayed Account and User, then enter Studio.

Root/Admin keys are optional management credentials; everyday browsing and retrieval run under your user identity scope. You can switch or edit connections anytime from the top-left connection menu or **Connection Settings**.

## Dashboard and Filesystem

**Home** displays context volume, daily token usage, retrieval calls, and submission trends:

![Home: context data volume, token usage, and retrieval calls](/quickstart/studio/home-en.jpg)

Open **Filesystem** to expand `resources` (shared/project documents), `user` (user memories), and `agent` (shared skills and tools). Select any file to switch between **Preview** and **Source**, copy its full `viking://` URI from the toolbar, upload new files via **Add resource**, or open [Snapshots](../features/snapshots.md) and [OVPack](../features/ovpack.md) from the toolbar:

![Filesystem: reading the Lighthouse project resource](/quickstart/studio/files-en.jpg)

## Retrieve and Verify Content

Open **Retrieval**, choose a method, and scope your query to a target URI (such as `viking://resources/lighthouse-demo` from [Quickstart](quickstart.md)):

![Retrieval: results scoped to the Lighthouse directory](/quickstart/studio/retrieval-en.jpg)

| Method | When to Use |
| --- | --- |
| `find` | Semantic search for a standalone query |
| `search` | Session-aware retrieval incorporating conversation intent |
| `grep` | Exact text or regular-expression matching inside files |
| `glob` | Path-pattern matching across URIs |

Each result displays its URI, description, context layer, and score; click through to inspect the original source text and verify factual claims.

## Track Tasks and Sessions

Resource imports, session commits, and index rebuilds execute asynchronously. Open **Task Center** to filter by task type or status and inspect pipeline stage progress, duration, and execution logs:

![Task details: completed resource processing and its pipeline steps](/quickstart/studio/task-en.jpg)

Once a task shows **Completed**, return to **Filesystem** and **Retrieval** to verify the output. For failed tasks, check the error details and stage logs to locate the affected step.

## Other Studio Pages

| Page | Purpose | Learn More |
| --- | --- | --- |
| **Sessions** | Browse conversation records and memory changes from commits | [Memory and Sessions](../features/memory-and-sessions.md) |
| **VikingBot** | Chat with the built-in agent (requires `--with-bot`) | [VikingBot](../superagent/vikingbot.md) |
| **Skills** | Browse and manage reusable Agent Skills | [Skills](../features/skills.md) |
| **Compile** | Compile sources into Wikis or other outputs (requires Compile Runtime) | [Context Compilation](../features/context-compilation.md) |
| **Scheduled Sync** | Manage periodic resource watch jobs | [Resources & Watches API](../reference/api/resources.md) |
| **Request Logs / Monitoring** | Inspect requests, queue health, models, and storage status | [Monitoring](../operate/observability/monitoring.md) |
| **Context API** | Manage model upstreams, context profiles, and gateway keys | [Studio Management](../agents/gateway/studio-management.md) |

Visible pages and data scopes depend on server configuration and your identity permissions (see [Access Control](../features/access-control.md)).

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| Unsupported authentication mode (OIDC or LDAP) | Web Studio supports `api_key`, `trusted`, and `dev`. For OIDC or LDAP, use the `ov` CLI and set `auth_mode` and the corresponding credentials in [`ovcli.conf`](../reference/config/client.md). |
| Cannot connect or authentication fails | Confirm the server URL and verify that your API key matches the configured auth mode in [Authentication](../operate/security/authentication.md). |
| Directory overview missing | Check processing status in **Task Center**; overview generation depends on processing mode (see [Context Model](../concepts/context-model.md)). |
| Context API or VikingBot tab unavailable | Set `gateway.enabled: true` in `ov.conf` for Context API, or start `openviking-server --with-bot` for VikingBot. |

## Next Steps

- Operate OpenViking from your terminal or agent shell: [CLI Setup](cli.md).
- Connect your coding agent in one prompt: [Agent Onboarding](../agents/onboarding.md).
- Tune and evaluate retrieval quality on your own corpus: [Retrieval Guide](../features/retrieval.md).
