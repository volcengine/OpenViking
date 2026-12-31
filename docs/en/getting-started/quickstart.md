---
description: Import a sample project document, retrieve sources, and verify an agent answer locally or on a managed service.
---

# Quickstart

In this walkthrough, you import sample Lighthouse project notes into OpenViking, retrieve relevant sections, ask an agent about feedback collection, and verify every claim against its cited source. You can use a managed service on Volcengine or BytePlus, or run OpenViking locally with VikingBot.

## Prerequisites

Choose how you want to run OpenViking and prepare the required tools:

| Path | When to Choose | Requirements |
| --- | --- | --- |
| **Volcengine Managed Service** | Managed service in China with an existing agent | Node.js/npm, Volcengine account, and an agent that can run terminal commands |
| **BytePlus Managed Service** | Managed service in Asia Pacific (Johor) | Node.js/npm, BytePlus OpenViking API key, and an agent that can run terminal commands |
| **Local Service** | Run OpenViking locally with built-in VikingBot | Node.js/npm, `uv`, Python 3.13, and model credentials |

### Install Node.js

All paths use the `ov` CLI. Install an **LTS** release from the [Node.js download page](https://nodejs.org/en/download) (includes `npm`), reopen your terminal, and verify:

```bash
node --version
npm --version
```

If you are using a managed cloud service, skip ahead to [Set Up the Service](#set-up-the-service).

### Prepare the Local Runtime

For a local server on macOS or Linux, install `uv` and Python 3.13 (for Windows or Docker, see [Self-Hosted Deployment](../operate/deployment/self-hosted.md)):

```bash
curl -LsSf https://astral.sh/uv/install.sh | sh
```

Reopen your terminal, verify `uv`, and install Python 3.13:

```bash
uv --version
uv python install 3.13
```

Prepare credentials (model name, endpoint, and API key) for two models:

- **Embedding model**: for indexing and semantic retrieval.
- **VLM with tool-calling support**: for content understanding and VikingBot answers.

Activate models in the [Volcano Ark Model Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) and create a key in [API Key Management](https://console.volcengine.com/ark/region:ark+cn-beijing/apiKey); see the [Cloud Providers Guide](../operate/deployment/cloud-providers.md) for full steps. Model invocations are billed by your model provider.

## Set Up the Service

Complete one path below, then continue to [Connect the CLI](#connect-the-cli).

### Volcengine Managed Service

1. Open the [Volcengine OpenViking console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing), sign in, and activate the service. See the [Volcengine service docs](https://docs.volcengine.com/docs/84313/2374478) for plans and quotas.
2. Copy an **OpenViking API key** from the console.
3. Have an agent that can run terminal commands ready to invoke `ov` during the verification step.

### BytePlus Managed Service

Create an instance and get its API key in the [BytePlus OpenViking console](https://console.byteplus.com/vikingdb/openviking/region:openviking+ap-southeast-1) (see the [Cloud Providers Guide](../operate/deployment/cloud-providers.md#byteplus)), and have an agent that can run terminal commands ready.

### Local Service

Install OpenViking with VikingBot:

```bash
uv tool install --python 3.13 "openviking[bot]" --upgrade
```

Initialize configuration, choose local access, and enter your embedding and VLM settings:

```bash
openviking-server init
```

Validate your model and server settings (fix any reported errors and re-run until clean):

```bash
openviking-server doctor
```

Start the server with VikingBot enabled. Keep this terminal open and run subsequent commands in a second terminal:

```bash
openviking-server --with-bot
```

Verify both the data service and VikingBot in the second terminal:

```bash
curl -f http://127.0.0.1:1933/health
curl -f http://127.0.0.1:1933/bot/v1/health
```

Wait until `/health` reports `"healthy": true` and `/bot/v1/health` reports `"status": "healthy"`.

## Connect the CLI

Install `@openviking/cli` (skip if `ov` is already installed):

```bash
npm install -g @openviking/cli
```

Set the CLI language and run the connection wizard:

```bash
ov language en
ov config
```

Add, save, and activate a connection matching your setup:

| Path | Connection Type | Settings |
| --- | --- | --- |
| Volcengine Managed Service | OpenViking Managed Service → Volcengine | Keep the wizard's service URL and enter your console API key |
| BytePlus Managed Service | OpenViking Managed Service → BytePlus | Enter your API key |
| Local Service | **Custom** | URL: `http://127.0.0.1:1933`; leave API key empty in default local mode |

If authentication is enabled on your local server, provide a User or Admin key (see [Authentication](../operate/security/authentication.md)). Verify the active connection:

```bash
ov health
```

## Import the Sample

<a href="/quickstart/lighthouse.en.txt" download="lighthouse.en.md">Download the Lighthouse notes</a>, save them as `lighthouse.en.md`, and `cd` into that directory.

Import the file into a dedicated demo directory (`--wait` blocks until processing finishes; use a new directory name if re-running):

```bash
ov add-resource ./lighthouse.en.md --to viking://resources/lighthouse-demo --wait
```

Inspect the imported tree:

```bash
ov tree viking://resources/lighthouse-demo
```

If `--wait` times out, poll the returned task ID with `ov task status <task_id>` until completed (see [System and Ops API](../reference/api/system-and-ops.md)).

## Retrieve, Ask, and Verify

### 1. Retrieve and Read Source Files

Search for material about feedback collection:

```bash
ov find "How does the first version of Lighthouse collect feedback?" --uri viking://resources/lighthouse-demo
```

Copy a matching source file URI from the output and read the original text:

```bash
ov read "<source-file-uri>"
```

Confirm that you can read sections such as "Pilot environment" and "Feedback collection".

### 2. Generate a Source-Backed Answer

**Managed service**: Send this prompt to any agent that can execute local terminal commands (if the agent runs in a separate container or host, configure `ov` there first):

```text
Use the locally configured ov CLI to answer a question from project sources in OpenViking.
Run ov health to check the connection, then run:
ov find "How does the first version of Lighthouse collect feedback?" --uri viking://resources/lighthouse-demo
Use ov read to open the relevant original text from the results, then answer:
How should the first version of Lighthouse collect user feedback, and what must be prepared?
Use only sources in that directory. Cite the full source file viking:// URI for each
key conclusion, and identify anything the sources do not specify.
```

**Local service**: Ask VikingBot the same question via `ov chat`:

```bash
ov chat -m "Use only the sources under viking://resources/lighthouse-demo. Run a semantic search for the question, then read the relevant original text and answer: How should the first version of Lighthouse collect user feedback, and what must be prepared? Cite the full source file viking:// URI for each key conclusion. Explicitly identify anything the sources do not specify."
```

### 3. Verify Citations

Open each cited URI with `ov read` (or in [Web Studio](studio.md)) and confirm that the answer matches the source text:

| Expected Conclusion | Supporting Section |
| --- | --- |
| Feedback is saved locally and exported weekly by the pilot administrator to the project owner | Feedback collection |
| Prepare an offline installation package and a local storage directory | Pilot environment |
| No cloud synchronization in v1; future support is undecided | Feedback collection |

As a boundary check, ask when the pilot ends and confirm that the agent states the end date is undecided rather than guessing.

## Troubleshooting

| Symptom | Resolution |
| --- | --- |
| `uv`, `node`, or `ov` not found | Reopen your terminal and verify the tool's directory is on `PATH`. |
| `ov health` cannot connect | Inspect URL and credentials via `ov config`; for local services, confirm `openviking-server` is running. |
| Bot health returns `503` | Confirm the server was started with `--with-bot` and inspect [VikingBot](../agents/vikingbot.md) logs. |
| Import fails or `ov find` returns empty | Check `ov task status <task_id>`, verify model connectivity, and confirm the target URI matches the import path. |
| Model returns `UnsupportedModel` | Verify model name, endpoint, and plan in `ov.conf`; see [Cloud Providers Guide](../operate/deployment/cloud-providers.md). |
| Agent cannot invoke `ov` | Run `ov --version` and `ov health` inside the agent's shell environment and configure `ov` there if needed. |

## Next Steps

- Manage CLI connections in [CLI Setup](cli.md) and inspect data visually in [Web Studio](studio.md).
- Connect Claude Code, Codex, Cursor, and other tools in [Agent Onboarding](../agents/onboarding.md).
- Explore multi-document ingestion and retrieval evaluation in [Resources](../features/resources.md).
