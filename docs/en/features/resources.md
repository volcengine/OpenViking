---
description: Import documents and repositories into OpenViking, organize Resource directories, configure Watch refreshes, and manage reproducible multi-repo sets with OpenViking Assets.
---

# Resources and Organization

OpenViking stores documents, websites, code repositories, datasets, and compiled knowledge bases as **Resources** under `viking://`. This guide covers four related workflows:

1. Importing resources and verifying semantic search and source citations.
2. Structuring directories for visibility, scoped retrieval, and multi-agent collaboration.
3. Keeping changing remote sources up to date with Watch.
4. Declaring reproducible multi-repository sets with OpenViking Assets.

For supported formats, full HTTP/SDK parameters, Watch endpoints, and Assets resolver schemas, see [Resources and Content API](../reference/api/resources.md) and [Snapshots, OVPack, and Assets API](../reference/api/ovpack.md).

## Prerequisites

- **OpenViking service and CLI**: Connect via the [Quickstart](../getting-started/quickstart.md). Your account needs write and read permissions on the target directory.
- **Model configuration**: Resource ingestion, semantic indexing, and answer generation call your configured embedding and VLM models.
- **Optional agent (`ov chat`)**: To run the answer-verification step with VikingBot, enable it in [VikingBot](../superagent/vikingbot.md) against the same OpenViking service.

## Import and Verify Resources

Use the four-file Lighthouse sample pack to verify the full **import → search → read originals → answer → cite** loop before onboarding your own corpus.

### 1. Import a directory

Download the [Lighthouse source pack](/quickstart/lighthouse-en-v1.zip), extract it, and import it into an isolated path. `--wait` blocks until parsing and indexing complete:

```bash
unzip lighthouse-en-v1.zip
ov add-resource ./lighthouse-en --to viking://resources/onboarding-en-v1 --wait
ov tree viking://resources/onboarding-en-v1
```

Each Markdown file is processed into a directory with the same base name:

```text
viking://resources/onboarding-en-v1/
├── project/project.md
├── feedback/feedback.md
├── meeting/meeting.md
└── limits/limits.md
```

If `--wait` times out, check progress with `ov task status <task_id>` (see [System and Ops API](../reference/api/system-and-ops.md)). Do not treat empty search results as an import failure until the task reaches `completed`.

### 2. Search, read originals, and verify answers

Limit semantic retrieval to the imported subtree, then read the returned URIs to verify details:

```bash
ov find "How does Lighthouse collect feedback, and what must be ready before the pilot?" \
  --uri viking://resources/onboarding-en-v1

ov read viking://resources/onboarding-en-v1/project/project.md
ov read viking://resources/onboarding-en-v1/meeting/meeting.md
ov read viking://resources/onboarding-en-v1/feedback/feedback.md
```

To verify end-to-end grounded answering with VikingBot:

```bash
ov chat --session lighthouse-resources-v1 -m "Use only viking://resources/onboarding-en-v1. Run semantic searches, read relevant originals, then answer: Who exports feedback and when? What must be ready before the pilot? When does the pilot end and what is its budget? Cite full source URIs for each conclusion and mark unspecified information as undecided."
```

Compare the generated answer against the source facts:

| Question type | Question | Expected facts | Sources |
| --- | --- | --- | --- |
| Single source | Who exports feedback and when? | The pilot administrator exports it every Friday and passes it to the project owner | `feedback/feedback.md` |
| Multiple sources | What must be ready before the pilot? | Offline installer, local storage directory, registration template, and one offline export rehearsal | `project/project.md`, `meeting/meeting.md` |
| Unanswered | When does the pilot end, and what is its budget? | Both are undecided | `meeting/meeting.md` |

### 3. Add and update parameter conventions

- Keep one stable root per logical source; check `ov ls` or `ov stat` before adding.
- Prefer `parent` when adding a new source; use an exact `to` when synchronizing a fixed source or naming the target directory explicitly.
- When the parent directory may not exist yet, pass `--parent-auto-create` in the CLI or `create_parent=true` in the SDK/API (MCP's `parent` creates it automatically).
- Use `reason` to describe why the resource is added; pass `tags` only when explicitly required by policy.
- Account admins can configure a default target via `user_config_defaults.add_targets.resource_uri`, and an identity can override it with `add_targets.resource_uri`. Explicit `to` or `parent` always takes precedence.
- **Subversion (SVN):** Import a local working copy with `ov add-resource ./project-docs --ignore-dirs .svn --to viking://resources/project-docs`. This skips SVN metadata but includes local edits and unversioned files. To refresh, update the working copy and rerun the command. Watch cannot poll SVN from an uploaded directory.

## Organize Resource Directories

Directory layout controls visibility, retrieval scope, and collaboration boundaries. These conventions apply **only to Resources** — do not mirror them under `memories/` (which follows the memory schema) or `skills/` (managed via `add_skill` / `ov add-skill`).

### Visibility scopes

| Location | Visibility | Use |
| --- | --- | --- |
| `viking://resources/` | Shared within the current account | Shared team material; refine access with ACLs |
| `viking://~/resources/` | Private to the current authenticated identity | Personal or single-agent material |
| `viking://~/peers/<peer>/resources/` | Scoped to one peer under the current identity | Material tied to a stable interaction peer |

An OpenViking `user` is an authenticated context owner (person, agent, app, or service), and `viking://~` resolves to the caller's own user space. Because `account_id` already defines the team boundary, do not add a `teams/<team>/` prefix. Never upload passwords, tokens, or private keys as ordinary Resources.

### Standard directory conventions

Create only the categories you need — directly under a Resource root or inside an optional `projects/<project>/` collaboration container (use `projects/<project>/` only when a project name is stable and shared across identities; it does not replace account or ACL controls). Using shared names avoids agents creating synonymous folders like `doc`, `docs`, `documents`, and `pdfs`:

| Directory | Content | Boundary |
| --- | --- | --- |
| `repos/` | Complete code repositories | Preserve repo layout; do not split by language |
| `docs/` | Manuals, specs, Office files, papers, document snapshots | Keep reproduction code in `repos/` and datasets in `datasets/` |
| `sites/` | Web trees imported or refreshed from a URL, domain, or feed | Put standalone offline documents in `docs/` |
| `wiki/` | Organized, deduplicated, linked knowledge bases | Stable output for LLM Wiki and `ov compile`; keep raw sources separate |
| `datasets/` | Tables, corpora, evaluation sets, structured archives, GIS/point clouds | Bulk structured or analysis data |
| `media/` | Finished images, audio, and video for viewing or listening | Put editable sources and engineering outputs in `artifacts/` |
| `artifacts/` | Non-document workflow outputs (CAD, 3D models, scenes, templates, brand assets) | Store unsupported formats via an enabled object-storage Connector |
| `items/` | Entity collections by product, SKU, or business object | Bulk tables belong in `datasets/` |
| `people/` | Entity collections by person, customer, or contact | Visibility still governed by user space, account, and ACLs |
| `inbox/` | Unclassified resources for the current identity | Recommended only under `viking://~/resources/` |
| `projects/<project>/` | Project collaboration container | Optional; reuse the categories above underneath it |

- **Entity collections**: Name domain collections naturally (`items/`, `people/`, `companies/`). On commercial VikingDB, declare an entity directory with `as_item=true` to retrieve one entity as a unit via [Retrieval API](../reference/api/retrieval.md).
- **Time-series material**: Layer daily reports or archives by date inside a category rather than creating one category per date. Server-side path variables work directly in URIs — for example `viking://resources/docs/{calendar:ym}/` resolves to `docs/2026/05/` (common variables: `{calendar:today}`, `{calendar:ym}`, `{calendar:yq}`, `{calendar:yw}`). See [Viking URI](../concepts/viking-uri.md).
- **Format support**: A directory name does not imply parser support. PDFs, Office docs, 3D STEP/STP, CAD DWG, audio/video, and other heavy formats are best handled by the [Understanding API](understanding-api.md), which covers 43 multimodal file types and preserves structured detail. Plain text, Markdown, and code stay on the built-in parsers. See [supported resource formats](../reference/api/resources.md) for the full list.

### Agent filing rules

When instructing an agent to file incoming resources:

1. Distinguish Resource, Memory, and Skill first.
2. Follow the target space's existing layout and `RESOURCE_POLICY.md` if present.
3. Use `projects/<project>/` for a clear shared project; otherwise file by source or form.
4. When visibility is unclear, write to `viking://~/resources/inbox/` and report the final URI.
5. Ask before writing if the target already contains the same logical source or the shared scope is unclear.

## Keep Remote Sources Fresh with Watch

For remote sources that change over time (such as Git repositories or web URLs), use **Watch** instead of manually re-importing copies. Passing `--watch-interval <minutes>` registers a server-side watch task that periodically re-checks and refreshes the resource (`0` disables automatic refresh).

```bash
ov add-resource https://github.com/volcengine/OpenViking \
  --to viking://resources/repos/openviking \
  --watch-interval 60
```

Manage active watches (list, pause, resume, trigger, delete) via the Watch endpoints in [Resources and Content API](../reference/api/resources.md).

## Declarative Multi-Repo Sync with OpenViking Assets

> Experimental: the `openviking-assets/1` protocol and CLI flags may change in future releases.

**OpenViking Assets** declares what a knowledge base should contain in reviewable YAML files. It does not replace `add_resource` or Watch — it adds a declaration, validation, and per-asset orchestration layer on top of them:

| Capability | Purpose |
| --- | --- |
| `ov add-resource <source>` | Imperative add or update of a single resource |
| OpenViking Assets | Declarative resource set for review, sharing, and repeatable sync |
| [OVPack](ovpack.md) | Portable export/import snapshot of already-ingested content and optional vectors |

Assets consists of three objects:

- **Manifest**: the file you apply (`catalog:` inline, or `assets:` selecting names from a shared Catalog).
- **Catalog** (optional): a shared team inventory (`catalog.yaml` by default) reused across multiple Manifests.
- **State** (`<manifest-file>.state.json`): local record mapping each `asset_id` to its `resource_uri`, `task_id`, and latest status. Add `*.state.json` to `.gitignore` and never apply the same Manifest concurrently.

### Write and validate a Manifest

For a standalone Manifest, define assets directly under `catalog:` (v1 supports `connector: git` only):

```yaml
protocol: openviking-assets/1

defaults:
  git:
    auth_ref: team-git
    watch_interval: 60

catalog:
  - name: openviking
    connector: git
    description: OpenViking main repository
    params:
      repo_url: https://github.com/volcengine/OpenViking
      branch: main

  - name: requests
    connector: git
    description: Requests HTTP client source
    watch_interval: 0
    params:
      repo_url: https://github.com/psf/requests
      branch: main

assets: [openviking] # optional; omit to apply every asset defined in catalog
```

To share definitions across teams, put `protocol`, `defaults`, and `catalog` in `catalog.yaml` and keep only `assets: [openviking, requests]` in each Manifest (override the path with `--args catalog:<file>`).

Key protocol rules:
- `params.branch` and `params.commit` (full 40-char hex SHA) are mutually exclusive. Pin `params.commit` with `watch_interval: 0` for a fixed revision.
- `to` sets an exact destination URI and must match any existing State entry for the same asset; selected assets cannot share a destination.
- `asset_id` is derived from `connector + normalized locator + ref` (renaming `name` preserves identity; changing repo, branch, or commit creates a new identity).
- Validation is strict: unknown fields, duplicate names, unsupported connectors, non-empty `include`, or unsafe clone URLs (starting with `-`, control chars, or `ext::`/`fd::` remote helpers) fail resolution.

### Dry-run and apply

Always preview and run repository permission preflight before applying:

```bash
ov add-resource --manifest manifest.yaml --args dry_run:true
ov add-resource --manifest manifest.yaml --wait
```

`dry_run:true` asks the server to validate the protocol, resolves local `auth_ref` aliases, runs read-only `git ls-remote` permission preflight against every repository, and prints planned `create`/`sync` actions without cloning or writing State. For a pinned `params.commit`, preflight checks HEAD access; fetch/checkout verifies the SHA during import.

Common options with `-m, --manifest <file>`:
- `--args dry_run:true` / `--args skip_failed:true` / `--args catalog:<file>` (also accepts JSON, e.g. `--args '{"dry_run": true}'`).
- `--watch-interval <minutes>` overrides per-asset and `defaults.git.watch_interval` (precedence: CLI `--watch-interval` > per-asset > `defaults.git` > `0`).
- `--wait` waits for each resource's background task to finish.

If any repository fails preflight, the command exits immediately (for example `PERMISSION_DENIED`) with zero submissions and no State changes (`skip_failed` does not bypass preflight). During per-asset execution, default behavior is fail-fast; `skip_failed:true` continues remaining assets but still exits non-zero if any asset fails.

### Credentials and State rules

Manifests carry only `auth_ref` aliases — never raw tokens. By default the CLI reads `~/.openviking/openviking_assets_credentials.yaml` (override with `OPENVIKING_ASSETS_CREDENTIALS_FILE`):

```yaml
credentials:
  team-git:
    username: oauth2
    token: replace-with-your-token
```

- Native Git credentials support only flat `username` and `token`. Omit `auth_ref` if the server already has SSH keys or repository access.
- When `watch_interval > 0`, the server stores the repository-bound HTTPS token in private Watch state (`viking://resources/.watch_tasks.json`). Enable VikingFS encryption at rest and TLS in production, keep diagnostic request-body dumping disabled, and recreate the Watch when a PAT expires.
- Removing an asset from `assets:` reports it as an **orphan** without deleting its `viking://` resource or State entry. Declaring `to` on a new identity that matches one existing State entry adopts that destination and syncs under the new identity.

See [`examples/openviking-assets`](https://github.com/volcengine/OpenViking/tree/main/examples/openviking-assets) for a shared Catalog + Manifest repository example.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Imported directory is missing files | Verify local source files, then check `ov task status <task_id>` for parser or model errors |
| Search returns no relevant matches | Confirm background processing completed and `--uri` matches the imported path |
| CLI reads the resource, but an agent cannot | Check that both connect to the same service, account, and ACL permissions |
| Answer omits facts found by search | Inspect which URIs the agent actually read and prompt it to read the missing source |
| Assets dry-run exits with `PERMISSION_DENIED` | Verify `auth_ref` exists in the local credentials file and the server can run `git ls-remote` on the repo |

## Related Documentation

- [Resources and Content API](../reference/api/resources.md) — supported formats, `add_resource`, Watch endpoints
- [Snapshots, OVPack, and Assets API](../reference/api/ovpack.md) — `/api/v1/openviking-assets/resolve` contract
- [Retrieval and Recall Tuning](retrieval.md) — `find` vs `search`, evaluation, and tuning
- [Context Compilation](context-compilation.md) — turn imported resources into wikis, graphs, or daily reports
- [OVPack Import and Export](ovpack.md) — move existing context snapshots across environments
