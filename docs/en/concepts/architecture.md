---
description: Understand OpenViking's modular architecture, service layer, core data flows, and dual-layer storage engine.
---

# Architecture & Storage

OpenViking is a context database for AI agents that unifies resources, memories, skills, and rules into a virtual filesystem with semantic search and progressive loading. This page explains how its modules cooperate, how data flows across ingestion, retrieval, and sessions, and how the dual-layer storage engine separates content from vector indices.

If you have not run OpenViking yet, try the [Quickstart](../getting-started/quickstart.md) first, then return here to see how those results are produced.

## System Overview

<ArchitectureDiagram />

<details>
<summary>Text version</summary>

```text
CLI / SDK / HTTP client
          |
      HTTP Server
          |
      Service Layer
          |
   +------+------+----------------+
   |             |                |
Retrieval     Sessions       Resource / Skill import
   |             |                |
   |       Memory extraction  Parse / Semantic queues
   |             |                |
   +-------------+----------------+
                 |
             VikingFS
           /          \
      RAGFS         Vector index
```

</details>

Clients (`ov` CLI, Python/TypeScript/Go SDKs, agent plugins, Studio, and Gateway) connect to a standalone `openviking-server` process over HTTP. See [Self-Hosted Deployment](../operate/deployment/self-hosted.md) and [API Overview](../reference/api/overview.md) for deployment and client usage.

### Core Modules & Service Layer

The Service layer decouples business logic from HTTP transport:

| Service / Module | Responsibility | Key Capabilities |
| --- | --- | --- |
| **FSService** | Filesystem operations | `ls`, `mkdir`, `rm`, `mv`, `tree`, `stat`, `read`, `abstract`, `overview`, `grep`, `glob` |
| **SearchService / Retrieve** | Context retrieval | Intent analysis (`IntentAnalyzer`), directory-scoped global retrieval (`HierarchicalRetriever`), optional reranking |
| **SessionService / Memory** | Sessions & memory | Message recording, usage tracking, archiving, schema-driven memory extraction (`ExtractLoop`) and patch merge (`MemoryUpdater`) orchestrated by `SessionCompressorV3` |
| **ResourceService / Parse** | Context ingestion | Document parsing (PDF/Markdown/HTML/code), tree construction (`TreeBuilder`), async semantic L0/L1 generation |
| **PackService** | Transfer & backup | `export_ovpack`, `import_ovpack`, `backup_ovpack`, `restore_ovpack` |
| **DebugService** | Diagnostics | `ObserverService` inspection of queues, storage, and models |
| **Storage (VikingFS)** | Unified storage layer | Virtual URI filesystem over RAGFS content storage and the vector index |

## Core Data Flows

### 1. Context Ingestion

```text
Input → Parser → TreeBuilder → ResourceProcessor → RAGFS → SemanticQueue → Vector Index
```

Parsers convert sources into a directory tree (model usage depends on the parser), `TreeBuilder` resolves target URIs, `ResourceProcessor` writes files into RAGFS and enqueues semantic tasks, and `SemanticQueue` asynchronously generates bottom-up L0/L1 summaries and indexes vectors.

### 2. Context Retrieval

```text
Query → Intent Analysis → Global Retrieval → Optional Rerank → Ranked Results
```

`search` analyzes query intent to emit 0–5 typed queries (`find` runs a direct query), executes vector search within the permitted scope, optionally runs a single rerank pass over recalled candidates, and returns results ranked by relevance.

### 3. Session Commit

```text
Messages → Archive Boundary → Archive (L0/L1) → Memory Extraction → RAGFS + Vector Index
```

On commit, conversation history is split at the archive boundary (archiving all current messages by default), summarized into L0/L1 archives, processed into structured memories according to memory policies and `MemoryType` schemas, and persisted to both storage layers.

## Dual-Layer Storage

OpenViking separates full file content from semantic search indices so file reads and vector queries scale independently.

<StorageLayersDiagram />

| Layer | Responsibility | Stored Content |
| --- | --- | --- |
| **RAGFS** (Rust rewrite of AGFS) | Content storage | L0/L1/L2 files (`.abstract.md`, `.overview.md`, source files) and multimedia assets |
| **Vector Index** | Semantic & scalar index | URIs, parent URIs, dense/sparse vectors, metadata, and retrieval text (abstracts; memory bodies stored in `abstract` are capped at 50,000 bytes) |

Separating the two stores allows file APIs to read exact source bytes from RAGFS while retrieval returns indexed abstracts without re-reading every source file. Backups and access controls must cover both stores.

### VikingFS Virtual Filesystem

VikingFS maps `viking://` URIs onto tenant-scoped paths in RAGFS and coordinates index updates:

```text
viking://resources/docs/auth  →  /local/{account_id}/resources/docs/auth
viking://~/memories           →  /local/{account_id}/user/{user_id}/memories
viking://~/skills             →  /local/{account_id}/user/{user_id}/skills
```

After semantic processing, a directory typically holds:

```text
viking://resources/docs/auth/
├── .abstract.md   # L0 abstract (absent before semantic processing)
├── .overview.md   # L1 overview (may be absent when only L0 is created)
└── *.md           # L2 full source content
```

Filesystem mutations coordinate both layers: `rm` deletes matching URI prefixes from the vector index, and `mv` updates `uri` and `parent_uri` fields in the index. Directory summary refreshes may continue asynchronously, and partial failures can leave transient drift (see [Filesystem API](../reference/api/filesystem.md) and [Reliability & Recovery](reliability.md)).

### Content Storage Backends (RAGFS / AGFS)

RAGFS exposes POSIX-style operations across pluggable backends:

- `localfs`: Local filesystem directory (`path`)
- `s3fs`: S3-compatible object storage (`bucket`, `endpoint`)
- `memory`: In-memory store for testing

By default RAGFS uses a single backend. Configuring `storage.agfs.backups` enables **multi-write mode**, where `storage.agfs.backend` remains the primary backend (sole direct read source and sole host of partitioned V2 metadata) while `storage.agfs.backups.items[]` receive asynchronous backup writes without changing client APIs. See [Storage & Cache](../operate/storage/storage-and-cache.md).

### Vector Index Backends & Record Format

Supported vector backends include `local` (local persistence), `http` (remote vector service), `volcengine` (Volcengine VikingDB for Mainland China and BytePlus VikingDB for Global; set `console_host` and `data_host` for BytePlus), and PostgreSQL `pgvector` (see [Vector Backends](../operate/storage/vector-backends.md)). Each context record stores `id`, `uri`, `parent_uri`, `context_type`, `is_leaf`, `vector`, `sparse_vector`, `abstract`, `name`, `description`, `created_at`, and `active_count`.

**Local record format compatibility**: The local vector backend packs non-vector fields into a JSON payload stored as a 32-bit length-prefixed `text` field in current records and delta logs, lifting the legacy 65,535-byte JSON limit without truncating payloads. Existing unversioned records remain readable and upgrade lazily on write—no full rewrite or re-embedding is required. However, compatibility is **one-way**: older OpenViking releases cannot read the new versioned record format, so downgrading requires restoring a backup taken prior to the first write under the new format.

## Design Principles & Boundaries

- **Pure storage layer**: Storage performs RAGFS I/O and vector/scalar filtering only; intent analysis and reranking live in the retrieval layer.
- **Progressive loading**: L0/L1/L2 layers let agents screen directories before loading full L2 sources.
- **Content-index consistency**: Because summaries and multi-write backups run asynchronously, check task completion states before assuming a newly ingested tree is fully indexed.

## Concept Map

| Topic | What It Covers |
| --- | --- |
| [Context Model](context-model.md) | Five context forms (Resource, Memory, Skill, Rule, Live Context) and L0/L1/L2 layers |
| [Viking URI](viking-uri.md) | URI addressing, scopes (`resources`, `user`, `agent`, and internal scopes), and resolution |
| [Context Extraction](extraction.md) | Unified write & extraction paths (resources, sessions/memory, skills, FS writes, compilation) and async semantic queue |
| [Retrieval Mechanism](retrieval.md) | `find` vs. `search`, intent analysis, global vector search, and reranking |
| [Reliability & Recovery](reliability.md) | Path locks, crash recovery, queue states, and task completion semantics |
| [Multi-Tenant & Access](multi-tenant-and-access.md) | Accounts, users, peers, and hierarchical resource ACLs |
| [Security & Privacy](security-and-privacy.md) | At-rest envelope encryption, key hierarchy, and privacy masking/restoration |
| [Monitoring](../operate/observability/monitoring.md) | Prometheus `/metrics`, telemetry, and queue/storage observability |
| [Rules (Beta)](../features/rules.md) & [VikingBot](../superagent/vikingbot.md) | Compiled policy rules and built-in multi-channel agent |
