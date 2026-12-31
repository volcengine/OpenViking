---
description: Browse, read, write, move, tag, and reindex the viking:// virtual filesystem with Unix-like operations, plus understand access visibility and managed path boundaries.
---

# Filesystem

OpenViking organizes resources, memories, skills, rules, and sessions inside a unified `viking://` virtual filesystem with Unix-like browsing, content editing, copy/move operations, explicit tags, and path matching.

For full HTTP/SDK parameters and optional WebDAV endpoints, see [Filesystem and WebDAV API](../reference/api/filesystem.md) and [Content API](../reference/api/content.md). For URI namespace rules, see [Viking URI](../concepts/viking-uri.md).

## Browsing and Progressive Reading

Users and agents typically inspect context progressively: **directory tree → abstract/overview (L0/L1) → full content (L2)**:

```bash
# List directory entries with sorting or tag filtering
ov ls viking://resources/ --sort-by name --include-tags

# Inspect nested directories (optionally with L0 abstracts or directories only)
ov tree viking://resources/docs --level-limit 3 --include-abstract

# View metadata, effective access level, and indexed vector counts
ov stat viking://resources/docs/api.md

# Read L0 abstract, L1 overview, or L2 file body
ov abstract viking://resources/docs/
ov overview viking://resources/docs/
ov read viking://resources/docs/api.md --offset 0 --limit 200
```

Use `ov glob` and `ov grep` for exact path pattern or text matching across one or more URIs:

```bash
ov glob "**/*.md" -u viking://resources/docs
ov grep "rate_limit" -u viking://resources/docs --tags team=backend
```

## Creating, Writing, Copying, and Moving

Filesystem mutations write to RAGFS under path locks and enqueue asynchronous semantic and vector refreshes as needed (see [Context Extraction](../concepts/extraction.md)):

```bash
# Create a directory (optionally with an initial L0 description or ACL)
ov mkdir viking://resources/project-x --description "Project X design and API specs"

# Write or append text directly, optionally tagging and waiting for indexing
ov write viking://resources/project-x/notes.md \
  --content "# Release Notes\n\nCompleted access-control rollout." \
  --tags team=core,env=prod --wait

# Copy, move/rename, and remove entries
ov cp viking://resources/project-x/notes.md viking://resources/archive/notes.md
ov mv viking://resources/project-x/notes.md viking://resources/project-x/release-notes.md
ov rm viking://resources/archive/notes.md --wait
```

Key mutation behaviors:
- **Editing existing L0/L1 sidecars**: Updating an existing `.abstract.md` or `.overview.md` body via `write` rebuilds only its vector without re-running semantic generation; editing L0 marks it `maintenance: manual` so automatic refreshes preserve your text (see [Context Model](../concepts/context-model.md)).
- **Copy semantics**: `cp` preserves existing vector records and refreshes destination parent summaries asynchronously. Copying a file overwrites an existing target; copying a directory merges while retaining target-only files.

## Tags and Reindexing

Attach explicit `k=v` tags to files or directories to filter `ls`, `tree`, `grep`, `glob`, `find`, and `search` queries:

```bash
# Set tags (replace / append / clear) and inspect attributes
ov attrs set-tags viking://resources/project-x --tags team=core,stage=beta --recursive
ov attrs get viking://resources/project-x

# Rebuild vectors only, or regenerate L0/L1 summaries plus vectors
ov reindex viking://resources/project-x --mode vectors_only --wait
ov reindex viking://resources/project-x --mode semantic_and_vectors --wait
```

## Access Visibility and Managed Paths

- **Effective `access` field**: `ls`, `tree`, and `stat` report the caller's effective permission (`denied`, `container`, `read`, `write`, `manage`). Under shared `viking://resources/`, unreadable direct children appear only as minimal placeholders (`access: "denied"`); `container` allows traversing to an authorized descendant without granting read access to the directory itself.
- **Managed namespaces**: `viking://system` is read-only for tenant users and account admins. Managed MCP tool directories (`viking://~/tools`, `viking://agent/tools`) and Skill directories reject ordinary `mkdir`, `rm`, `cp`, and `mv` mutations — manage them via `ov mcps` and `ov skills`.
- **Optional WebDAV access**: To mount `viking://resources` in a desktop file manager, see the WebDAV section of [Filesystem and WebDAV API](../reference/api/filesystem.md).

## Related Documentation

- [Viking URI](../concepts/viking-uri.md) — Scopes, `~` home alias, and canonical paths
- [Context Extraction](../concepts/extraction.md) — How filesystem writes trigger semantic and vector updates
- [Snapshots and Versioning](snapshots.md) — Commit, diff, and restore directory versions
- [Access Control and Knowledge Sharing](access-control.md) — Shared directory ACLs and publishing workflows
- [Filesystem and WebDAV API](../reference/api/filesystem.md) — Full HTTP and SDK contracts
