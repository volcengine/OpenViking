---
description: Connect to BytePlus or Volcengine managed OpenViking services, or configure Volcengine Ark models for a self-hosted OpenViking server.
---

# Cloud Providers

OpenViking integrates with cloud platforms in two ways: connecting clients directly to a **managed OpenViking service** (no local server required), or configuring **Volcengine Ark** as the VLM and embedding provider for a self-hosted server.

## Managed OpenViking Services

### BytePlus Managed OpenViking

[BytePlus](https://openviking.ai/byteplus?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_27-byteplus-setup) hosts OpenViking in Asia Pacific (Johor). You only need a BytePlus OpenViking instance and its API key (do not use a Volcengine key).

- **Default endpoint:** `https://api.vikingdb.ap-southeast-1.bytepluses.com/openviking` (populated automatically when choosing BytePlus in `ov config`; enter manually under **Custom** on older clients).

**Connect the `ov` CLI:**

1. Install `ov` following [CLI & Studio](../../getting-started/cli-and-studio.md).
2. Run `ov config`, add a connection, choose **OpenViking Managed Service** → **BytePlus**, enter your API key, and set it as active.
3. Verify connectivity with `ov health`, then follow [Quickstart](../../getting-started/quickstart.md) to import and search sample data.

**Connect a coding agent:**

For Hermes, follow [Agent Frameworks](../../guides/agents/frameworks.md). For supported agents (Claude Code, Codex, Cursor, and others on macOS/Linux with Node.js 18+ and `curl`), run:

```bash
curl -fsSL https://openviking.ai/install | bash
```

Select your agent (or **Reconfigure** to switch connections), choose **OpenViking Managed Service** → **BytePlus**, and enter your API key. The installer updates `~/.openviking/ovcli.conf`, which is shared by `ov` and hooks—run `ov config show` before restarting your agent.

### Volcengine Managed OpenViking

[Volcengine Managed OpenViking](https://www.volcengine.com/product/openviking-service?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_03-deployment) provides a fully hosted instance with no local server or model setup required:

1. Provision an instance and obtain an API key in the [Volcengine OpenViking Console](https://console.volcengine.com/vikingdb/openviking/region:openviking+cn-beijing?utm_source=opensource_docs&utm_medium=referral&utm_campaign=guides_03-deployment).
2. Run `ov config` to save the endpoint and API key, then run `ov health`.

See the [Volcengine OpenViking Service Documentation](https://docs.volcengine.com/docs/84313/2374478) for regions, plans, and quotas.

## Volcengine Ark Models (Self-Hosted)

Self-hosted OpenViking requires a VLM (content understanding, summarization, memory extraction) and an embedding model (vector indexing and semantic search). Create an Ark API key and activate your models in the [Volcano Ark Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model) before configuring OpenViking (see [Volcano Ark API Docs](https://www.volcengine.com/docs/82379) and [Ark Pricing](https://www.volcengine.com/product/ark)).

### Option 1: Browser Authorization via `openviking-server init`

For Beijing-region personal accounts, configure VLM and embedding without manually copying keys:

```bash
openviking-server init
# Or test against an isolated config file first:
openviking-server init --config /tmp/openviking-volcengine-test/ov.conf
```

Select **VolcEngine account setup** and choose your billing/access mode. The wizard opens the official Volcengine device-code authorization page, fetches matching API keys from your project (default `default`), and lets you select models and optionally run a live verification call.

| Access mode | Key source | API path | Default embedding model | Default VLM model |
| --- | --- | --- | --- | --- |
| Personal Agent Plan | Dedicated personal plan key | `/api/plan/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| Personal Coding Plan | Ordinary Ark key | `/api/coding/v3` | `doubao-embedding-vision` | `doubao-seed-2.1-lite` |
| Pay-as-you-go | Ordinary Ark key | `/api/v3` | `doubao-embedding-vision-251215` | `doubao-seed-2-1-lite-260915` |

Notes on browser authorization:

- Agent Plan queries `ListAgentPlanVirtualModelID` for your active subscription tier; Coding Plan and pay-as-you-go query the endpoint's `/models` catalog. Catalog visibility does not guarantee model activation.
- Temporary OAuth/STS credentials remain strictly in the wizard process and do not read or modify `ArkCLI` or `ve CLI` state. The selected API key is saved into `ov.conf` with `0600` permissions.
- For enterprise team seats or other regions, use the manual configuration below.

### Option 2: Manual `ov.conf` Configuration

Merge the `vlm` and `embedding` blocks into `~/.openviking/ov.conf` (preserving your `server` and `storage` settings). This Ark API key is for upstream model calls and is separate from your OpenViking server user/admin API keys.

```json
{
  "vlm": {
    "provider": "volcengine",
    "api_key": "your-ark-api-key",
    "model": "doubao-seed-2-1-lite-260915",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3",
    "temperature": 0.1,
    "max_retries": 3
  },
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "your-ark-api-key",
      "model": "doubao-embedding-vision-251215",
      "api_base": "https://ark.cn-beijing.volces.com/api/v3",
      "dimension": 1024,
      "input": "multimodal"
    }
  }
}
```

Key fields (see [Server Configuration](../../reference/config/server.md) for all model options):

- `provider`: `"volcengine"`
- `api_base`: Beijing default is `https://ark.cn-beijing.volces.com/api/v3`. For other regions, copy the exact endpoint from the Ark console instead of guessing hostnames.
- `model`: Example IDs above (`doubao-seed-2-1-lite-260915` and `doubao-embedding-vision-251215`) are pay-as-you-go reference versions (subscription plans use the undated names in the table above); check [Ark Model Releases](https://docs.volcengine.com/docs/ark/model-release-announcement?lang=zh) for current availability.
- `embedding.dense.dimension` and `input`: Must match the model's output dimension and modality (`"multimodal"` or `"text"`; see [Ark Vectorization Docs](https://docs.volcengine.com/docs/ark/vectorization?lang=zh)). Changing embedding models on existing data requires re-indexing.

### Verify Configuration

```bash
openviking-server doctor
openviking-server
```

In another terminal, test an end-to-end import and semantic query (acceptance alone does not prove model config works—wait for task completion):

```bash
ov add-resource ./quickstart.md --to viking://resources/model-check --wait
ov find "Who owns the backup process?" --uri viking://resources/model-check
```

### Common Model Errors

| Error | What to check |
| --- | --- |
| `Invalid API Key` | Extra whitespace, revoked/expired key, or using a server key instead of an Ark key |
| `Model not activated` | Model activation status in the [Ark Console](https://console.volcengine.com/ark/region:ark+cn-beijing/model), plan entitlements, and account balance |
| `Connection timeout` | Outbound connectivity to `api_base` (especially outside mainland China) and timeout settings in [Server Configuration](../../reference/config/server.md) |

For BytePlus VikingDB as a vector storage backend, see [Vector Backends](../storage/vector-backends.md).
