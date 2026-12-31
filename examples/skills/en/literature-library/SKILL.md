---
name: literature-library
description: Organize papers, books, standards, and industry reports. If no library is specified, match the material to an existing subject library. If none fits, suggest a new library based on relevant interests and create it only after confirmation. Check for duplicates, add missing full text with ov add-resource, and record provenance.
metadata:
  version: 3.2.4
---

# Build and maintain a subject library

Collect material that addresses the same research question in the chosen library. To add an item, follow these four steps; no script is required. If the library already holds the full text of the same version, skip the upload. If it has only a bibliographic record, add the full text to that record rather than creating another.

## 1. Define the scope and find sources

**Set the library root (`LIB`) first. If the user specifies a resource URI, use it exactly as given; do not append a path.** Otherwise use the URI of the skill actually loaded to choose the default:

| Skill installation | Default library root |
|---|---|
| Shared: `viking://agent/skills/…` | `viking://resources/papers/` |
| Private: `viking://~/skills/…` or its canonical URI for the current user | `viking://~/resources/papers/` |

`papers/` is itself a library; it does not need a library subdirectory. If you do not know which installation was loaded, check its URI. If you still cannot identify it, or the destination is inaccessible, ask rather than switching between private and shared storage.

Run `ov ls "$LIB"` to check the root, then read its collection scope. For routine intake, use that root. If the user requests automatic selection or multiple candidates are configured, follow [Library selection](references/library-routing.md) and include the default library itself. If an explicit destination is a poor fit, explain why; do not silently switch. Propose a new library before creating it. A recommendation alone authorizes no writes, and a shared destination does not authorize sharing private material.

For a new library, write its `scope.md`; when resuming, read it first. Record **the research question, what to include and exclude, region or language, time window, which date determines eligibility, permitted sources, and the budget for this round**. For example, a public transit report *covering* a given year need not have been *published* that year. A missing day needs review only if the known month straddles a window boundary. Never treat a placeholder used for sorting as a factual date.

Choose sources suited to the question: academic indexes and publishers for papers; archives and edition catalogs for historical material; issuing bodies for standards and regulations; statistical agencies, disclosure platforms, or data producers for industry data. Log the query, source, time window, sort order, page or cursor, and coverage limits. Follow citations, revision notes, and related catalogs. If full-text storage is not permitted, keep only authorized metadata and note the omission. For **lists or multiple spreadsheets**, use [Batch intake](references/spreadsheet-intake.md) to distinguish bibliographic records, sources, and units of observation.

## 2. Check for duplicates in the target library

The root URI defines where to search, not which items belong to the library. If it contains independent libraries, examples, or old import trees, consult the collection inventory, scope, or candidate records. Count an item as already held only if it belongs to the target, is the same version, and has readable full text. Treat text held elsewhere as a cross-library reference. If ownership is unclear, flag it instead of uploading again. Do not infer ownership from a directory name or narrow the search by changing the user's root.

```bash
ov find "$TITLE" --uri "$LIB" --context-type resource
ov grep "$ID_PATTERN" --uri "$LIB" -i  # Only if there is an identifier; escape regex metacharacters.
```

Search each known title separately if the title has changed. Open candidates with `ov read`; for a directory, use `ov ls` first to locate the text. Check the title, author or institution, edition, and **what the identifier identifies**. A study may produce several papers; a report citing a standard's version is not itself that standard. For translations, guideline updates, superseded standards, and statistical revisions, see [Identity and versions](references/identity.md). A DOI is not required.

Neither the top result, a filename, nor zero hits settles identity or absence. `grep` may scan only some files. For a small library, list immediate children from the root, page through every level, and descend to the leaves. Open catalog records and likely full texts. A recursive listing with `has_more=false` does not prove it reached every depth. For a large library, start with a bibliography or import log known to cover it in full. Leave access, coverage, or identity questions open if evidence is missing.

| What the library holds | Action |
|---|---|
| No record of the item | Submit and register a new item only if the full text is ready and in scope. |
| A record but no full text for this version | Add the actual full-text URI to the existing record. Count a full-text addition, not a new item. |
| Readable full text of the same version | Return its URI. Add only new provenance; do not upload again. |
| A different edition or a related but independent work | Verify the relationship and retain what is in scope. Note revisions, translations, replacements, or citations. Do not overwrite older material or treat every related item as a duplicate. |
| Only a title match, or uncertainty about identity, legal status, version, or access | Do not upload. Say what evidence is missing and reuse any existing follow-up task. |

## 3. Import missing full text and verify it

If the target lacks the text, first check known candidates of the same version in other established libraries under the [cross-library reuse rules](references/library-routing.md). Choose a library by research scope; decide reuse by reading and verifying the version.

`SOURCE` must be an authorized local file or full-text URL for the specified version, not a search result, cover, abstract, or contents page. `DEST` must be `LIB` itself or an existing intake directory inside it. Verify containment using canonical URIs; reject lookalike prefixes, `..`, and unresolved variables. Submit items to the same library sequentially. For a dry run, do not execute:

```bash
ov add-resource "$SOURCE" --parent "$DEST" --wait
```

Use `--to "$NEW_URI"` instead only to give a new version a fixed, unused URI inside the library. Save `task_id` and `root_uri`. On timeout, check `ov task status "$TASK_ID"`; do not resubmit while the task is unfinished. If the ID is missing, use `ov task list --task-type add_resource -o json` to match the exact resource URI. Do not guess from a filename.

After completion, read the text or table under the returned directory. Verify the version and one detail you can locate again, such as a method, statutory provision, citation page, or a table's unit and footnote. A visible file is not verified full text; readable parsed text does not prove the original bytes were preserved. If **a batch write is interrupted or others may be editing the library**, follow [Commit and recovery](references/commit.md). Without a single-writer guarantee, perform a dry run only.

## 4. Record, classify, and resume

Record the title, responsible author or institution, identifier and version, source and exact location, actual full-text URI, and reason for inclusion. Distinguish source statements from your judgment. Record collection, publication, effective, or data coverage dates separately as appropriate. State the conditions under which comparisons across sections are valid. Do not infer legal status at a given date or revision history from a catalog year alone.

Link one item to as many subtopics as needed without uploading it again. For **classification changes, conflicting evidence, or follow-up tasks**, see [Topics and handoff](references/topics.md). To resume a search, save the query, sort order, window, and upstream cursor. Without a stable cursor, restart on the last date searched, inclusive, finish paging, then deduplicate. Report new items, full texts added to existing records, additional versions, skips, and pending or failed items. Give the next concrete action.

**Before releasing a skill version or accepting a batch**, follow the [acceptance checklist](references/checks.md). Its optional [read-only plan validator](scripts/check_plan.py) neither searches for literature nor uploads it. Before release, check the entry point, supporting files, and test cases; validate the whole package before installation.
