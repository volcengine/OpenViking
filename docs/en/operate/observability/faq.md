---
description: Answers to frequently asked questions about OpenViking concepts, installation, configuration, retrieval, sessions, memory extraction, and troubleshooting.
---

# Frequently Asked Questions

## Basic Concepts

### What is OpenViking? What problems does it solve?

OpenViking organizes an agent's resources, memories, and skills as files. Applications can browse paths, search semantically, read layered summaries on demand, and retain preferences and experience extracted from sessions for later tasks.

It targets four common problems when building agents:

- **Fragmented context**: memories, resources, and skills live in different places and are hard to manage together
- **Weak retrieval**: flat chunk storage loses the surrounding structure, so results lack full context
- **Opaque retrieval**: implicit retrieval chains are hard to inspect when results go wrong
- **Limited memory iteration**: agents lack task memory that improves across sessions

The application must wire retrieval and session submission; installing OpenViking alone does not automatically inject context into an agent. Start by [importing and searching a resource](../../getting-started/quickstart.md), then connect an [agent integration](../../agents/overview.md) if needed.

### How does OpenViking differ from a traditional vector database?

A vector database stores vectors and runs similarity search. OpenViking layers context directories, tiered summaries, resource ingestion, sessions, and memory management on top.

| Need | OpenViking capability |
| --- | --- |
| Organize context | Manage resources, memories, and skills through `viking://` paths |
| Retrieve content | Vector search within directory scopes, with configurable intent analysis and reranking |
| Control reading volume | Read directory abstracts (L0) or overviews (L1) before loading full content (L2) |
| Reuse session experience | Extract and update memories after committing sessions per the active memory policy |
| Diagnose retrieval issues | Inspect processing and retrieval via logs, telemetry, and metrics |

If you only need similarity search over existing vectors, evaluate whether your current vector database suffices. Compare retrieved relevance, token consumption, latency, and processing cost on your own corpus before deciding.

### What is the L0/L1/L2 layered model?

An agent reads compact summaries to locate relevant context before loading full files, reducing irrelevant tokens in its prompt:

| Layer | Content | Default body target | Purpose |
| --- | --- | --- | --- |
| L0 | Directory abstract (`.abstract.md`) | 256 characters | Retrieval and quick filtering |
| L1 | Directory overview (`.overview.md`) | 4,000 characters | Navigation and reranking |
| L2 | Original or parsed content | No shared limit | On-demand detailed reading |

L0/L1 are directory sidecars whose availability depends on processing state and configuration. For resources, L1 begins with the generated summary (truncated to fit `semantic.overview_max_chars` if needed) and ends with a navigation guide. Automatically generated L0 takes complete sentences from L1 up to `semantic.abstract_max_chars` (preserving the full first sentence if longer). See [Context Model](../../concepts/context-model.md).

### What is a Viking URI?

Viking URI (`viking://{scope}/{path}`) uniquely addresses every piece of context:

```text
viking://
├── resources/              # Shared knowledge base: docs, code, web pages
│   └── my_project/
├── user/
│   └── {user_id}/          # Private context for a user (alias: viking://~/)
│       ├── memories/       # User memories
│       ├── resources/      # Private user resources
│       ├── skills/         # Private user skills (default)
│       ├── peers/{peer_id}/
│       │   ├── memories/   # Peer-scoped memories
│       │   └── resources/  # Peer-scoped resources
│       └── sessions/       # Conversations and archives
└── agent/                  # Optional account-wide agent capabilities
    └── skills/             # Shared skills
```

## Installation and Configuration

### What are the environment requirements?

- **Python**: 3.10 or higher
- **Build tools** (source builds or unsupported platforms only): Rust/Cargo, GCC 9+ or Clang 11+
- **Required model**: Embedding provider (Volcengine Doubao, OpenAI, VikingDB, Jina, or local Ollama)
- **Optional models**: VLM (for multimodal parsing, summaries, and memory extraction) and Rerank (for retrieval precision)

### How does OpenViking access the AGFS/RAGFS filesystem?

OpenViking runs RAGFS in-process through the Rust binding (`ragfs_python` / `RAGFSBindingClient`), which ships in prebuilt wheels (remote storage backends still make network calls).

> [!WARNING]
> OpenViking no longer supports the deprecated AGFS HTTP client mode. Filesystem access inside the server runs strictly through the in-process Rust binding. This does not affect the OpenViking Server HTTP API, `ov` CLI, or `SyncHTTPClient` / `AsyncHTTPClient`.

### What if I encounter `"AGFS binding library not found"`?

The RAGFS shared library is missing or could not load. Verify a prebuilt wheel exists for your Python version and platform and reinstall (`pip install openviking --upgrade --force-reinstall`). [Build from source](https://github.com/volcengine/OpenViking/blob/main/CONTRIBUTING.md) only when no wheel is available or you are modifying native code.

### How do I configure OpenViking?

Create `~/.openviking/ov.conf` (auto-loaded by default; override via `OPENVIKING_CONFIG_FILE` or `--config`). Replace placeholder models and keys with your own—see [Server Configuration](../../reference/config/server.md) for all fields:

```json
{
  "embedding": {
    "dense": {
      "provider": "volcengine",
      "api_key": "your-api-key",
      "model": "doubao-embedding-vision-251215",
      "dimension": 1024,
      "input": "multimodal"
    }
  },
  "vlm": {
    "provider": "volcengine",
    "api_key": "your-api-key",
    "model": "doubao-seed-2-0-lite-260428",
    "api_base": "https://ark.cn-beijing.volces.com/api/v3"
  },
  "rerank": {
    "provider": "vikingdb",
    "ak": "your-access-key",
    "sk": "your-secret-key",
    "model_name": "doubao-seed-rerank",
    "model_version": "251028"
  },
  "storage": {
    "workspace": "./data",
    "agfs": { "backend": "local" },
    "vectordb": { "backend": "local" }
  }
}
```

### What embedding providers and file formats are supported?

- **Embedding providers** (Dense, Sparse, and Hybrid modes): `volcengine`, `openai`, `vikingdb`, `jina`, `ollama` (local OpenAI-compatible, no API key required).
- **File formats**: Text (`.txt`, `.md`, `.json`, `.yaml`), Code (`.py`, `.js`, `.ts`, `.go`, `.java`, `.cpp`, etc.), Documents (`.pdf`, `.docx`), Images (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`), Video (`.mp4`, `.mov`, `.avi`), and Audio (`.mp3`, `.wav`, `.m4a`).

## Usage

### How do I initialize the Python SDK and use filesystem / resource / session APIs?

Model and storage settings live on the server (`ov.conf`). Clients connect via HTTP:

```python
from openviking_sdk import SyncHTTPClient, TextPart

client = SyncHTTPClient(url="http://localhost:1933", api_key="your-key")
client.initialize()

# Add a resource and wait
client.add_resource(
    path="./document.pdf",
    parent="viking://resources",
    options={"reason": "Project technical documentation"},
)
client.wait_processed()

# Unix-like filesystem browsing & layered reads
items = client.ls(uri="viking://resources/")
abstract = client.abstract(uri="viking://resources")
overview = client.overview(uri="viking://resources")
content = client.read(uri="viking://resources/doc.md")

# Sessions and memory extraction
session_info = client.create_session()
session = client.session(session_id=session_info["session_id"])
session.add_message(role="user", parts=[TextPart(text="Analyze performance issues in this code")])
session.add_message(role="assistant", parts=[TextPart(text="Let me inspect...")])
session.commit()
```

### What is the difference between `to` and `parent` when adding resources?

| Aspect | `to` | `parent` |
| --- | --- | --- |
| Input value | Exact final URI, **including leaf name** | **Existing directory**; leaf name comes from source |
| Name collision | Syncs existing directory in place (deletes visible entries absent in new source; preserves dotfiles like `.abstract.md`, `.overview.md`, `.search_tags.json`) | Never overwrites; auto-renames to `name_1`, `name_2`, … with a warning |
| When to use | Exact URI is known or updating an existing resource in place | Server-derived names (URLs, repos, split docs) or existing content must not be touched |

Passing both `to` and `parent` is an error; omitting both behaves like `parent`. Setting `to` to a namespace root such as `viking://resources` acts as a parent (pass `options={"create_parent": True}` for other missing parents). Note that `processing_mode="vectors_only"` skips semantic regeneration, leaving existing `.abstract.md`/`.overview.md` untouched—use default `semantic_and_vectors` when summaries must stay synchronized.

### What is the difference between `find()` and `search()`?

| Feature | `find()` | `search()` |
| --- | --- | --- |
| Session context & intent analysis | Not used | Optional; uses an LLM when `session_id` has content and `retrieval.enable_intent` is enabled |
| Latency | Embedding + retrieval (+ optional rerank) | Adds an LLM call when intent analysis runs |
| Best for | Direct semantic lookup | Complex multi-context tasks |

### What memory types does OpenViking support?

Built-in types include `profile`, `preferences`, `entities`, `events`, `cases`, `trajectories`, and `experiences` (extensible via memory policies). Memories live under the User or Peer namespace; there is no writable `viking://agent/memories` directory. See [Context Model](../../concepts/context-model.md).

## Retrieval Optimization

### How do I improve retrieval quality, and how are scores computed?

1. **Check L0/L1 summaries:** Adjust the import `instruction` or summary templates if `.abstract.md`/`.overview.md` misrepresent the document.
2. **Organize directories cleanly:** Scope searches with `target_uri`.
3. **Pass session context:** Keep `retrieval.enable_intent` enabled and supply a `session_id` to `search()`.
4. **Match embedding modality:** Use `input: "multimodal"` for multimodal content.
5. **Evaluate reranking:** Benchmark with and without reranking (including providers such as VikingDB or Jev / TypeSafe System One; see [Server Configuration](../../reference/config/server.md)).

**Scoring & global retrieval:** Without reranking, results rank directly by vector score (up to `limit` hits); access frequency, timestamps, and parent scores add no weight. With a working reranker, THINKING mode recalls up to `2 × limit` candidates in one global vector search within scope/ACL/level filters, reranks once, and returns up to `limit` hits (falling back to vector scores on rerank failure). Retrieval does not walk directories recursively or launch follow-up searches after reranking.

## Troubleshooting

### Resources are not indexed after adding

1. **Wait for async processing:** Pass `wait=True` on new imports, or poll the returned `task_id` via `client.get_task(task_id)` instead of re-importing (`pending`/`running` means still in progress; inspect errors on `failed`/`cancelled`; see [System & Operations API](../../reference/api/system-and-ops.md)).
2. **Verify embedding config:** Check `api_key`, `model`, `api_base`, and `dimension` in `ov.conf`.
3. **Check file format & server logs:** Confirm the file extension is supported and inspect server-side logs (client Python logging does not enable logs on a remote server).

### Search returns unexpected or empty results

1. Confirm the resource exists (`client.ls(uri="viking://resources/")`) and its import task reached `completed`.
2. Check `target_uri` scope and broaden it if overly narrow.
3. Inspect `client.abstract(uri=...)` to ensure L0 reflects the document, and compare `find()` vs `search()`.

### Memory extraction produces no memories

1. Confirm `session.commit()` was called (and check the commit task if async).
2. Verify a valid `vlm` provider is configured in `ov.conf`.
3. Confirm the conversation contains extractable facts/preferences rather than small talk, then inspect `client.ls(uri="viking://~/memories/")`.

### Performance bottlenecks

1. Locate the bottleneck first using [Monitoring & Diagnostics](monitoring.md) (queues, model latency, storage I/O) before raising concurrency.
2. Tune embedding `batch_size`, use `local` storage during local dev, and prefer `AsyncHTTPClient` inside async frameworks (FastAPI, agent runtimes) while reserving `SyncHTTPClient` for scripts and notebooks.

## Licensing

The core server, Web Studio frontend, and VikingBot are licensed under **AGPLv3**; SDKs, CLI, plugins, and most examples use **Apache 2.0**. See [LICENSING.md](https://github.com/volcengine/OpenViking/blob/main/LICENSING.md) for details.

## Related Documentation

- [Overview](../../getting-started/overview.md) and [Quickstart](../../getting-started/quickstart.md)
- [Architecture](../../concepts/architecture.md), [Context Extraction](../../concepts/extraction.md), and [Retrieval Mechanism](../../concepts/retrieval.md)
- [Monitoring & Diagnostics](monitoring.md) and [Server Configuration](../../reference/config/server.md)
