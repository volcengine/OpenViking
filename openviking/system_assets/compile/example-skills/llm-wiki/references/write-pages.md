# Write pages from a shard

You own the sources of one shard. Read all of them, then write the pages a reader can look things up in.

## Plan the pages

The assignment's `topics` groups related source documents in this shard when present. Read all assigned sources and aggregate them into cohesive pages: a page usually gathers several source documents about the same product, system, feature area, or reusable concept. Name each page after its subject, not after one source document's task, using `<type>/<name>.md` with a short lowercase hyphenated file name (for example `entity/editor-x.md` or `concept/data-retention.md`), unless the Skill specifies a different directory layout. A topic whose documents span several shards is written from this shard's sources here; the pipeline merges drafts about the same subject.

- **Aggregate by subject, not per article**: Documents about different tasks, settings, limitations, or feature requests of the same product or feature area share one `entity` page organized into sections (for example, "Editor X: Adding an Accordion" and "Editor X: Changing a Section Background" both belong on `entity/editor-x.md`, not on separate `method/` pages).
- **Avoid splitting one subject into parallel `entity` and `method` pages**: When a product or feature area already has an `entity` page, fold its core workflows, prerequisites, limits, and troubleshooting into sections of that `entity` page instead of duplicating them in a separate `method/` page.
- **Reserve `method` and `concept` for standalone subjects**: Create a `method` page only for a transferable cross-product procedure or end-to-end workflow that readers look up independently of a single product. Create a `concept` page only for a reusable idea or mechanism that stands on its own (not product-specific feature requests or isolated UI settings).
- A mention that only supports another page stays within that page. When the assignment says `target_has_content` is true, `index.md` of the target lists the existing pages; a listed page is updated on that page, at its existing path.

| Type | A reader finds |
| --- | --- |
| `entity` | role, capabilities, constraints, rules, relationships of a named system, product, service or organization |
| `concept` | definition, scope, how it works, constraints of a reusable idea or mechanism |
| `method` | when to use it, prerequisites, ordered steps, verification, failure modes of a transferable procedure |
| `comparison` | scope, tradeoffs, decision guidance for subjects compared on the same dimensions |
| `analysis` | evidence, assumptions, counterevidence, conclusion for a question answered across sources |

Keep each page to one type, and give the pages of one subject different titles. The first H1 and the link text use the page title. Keep identifiers that belong to the topic, such as `API` or `v2`.

## Write each page

A page is a summary a reader can act on. Keep what the reader needs to understand the topic and decide: rules, limits, defaults, prerequisites, options, decisions, and the conditions each applies under. Leave procedures, click paths, examples and background to the sources; a citation leads to them.

```markdown
---
type: concept
title: "Data retention"
description: "One sentence naming the subject and one concrete detail of this page."
tags: [storage, retention]
---
# Data retention

One or two opening sentences: what the page covers and why a reader opens it.

## Retention windows

- **Default window**: The claim, with its citation [[s3]].

## Conflict handling

- **Legal hold**: The claim [[s3]] [[s4]].
```

- Keep exactly the four frontmatter keys. Quote `title` and `description`.
- Open with what the topic is and its scope. Organize the body by the questions a reader has about it. Prefer a compact bullet: a bold label, then one or two sentences.
- The bundle gives each source a number. Cite a source with its marker, such as `[[s3]]`. One marker at the end of a paragraph or bullet list covers the claims before it that come from that source. Do not write a Sources list.
- A finished page is saved through `scripts/write_wiki.py` with the sources file, which turns its markers into links and writes its Sources list from the citations. Write neither the links nor the list yourself. A worker that hands its pages to a coordinator leaves saving to it.
- Link the first mention of another page as `[Page title](<path relative to the current page>)`, for example `../concept/data-retention.md`. Link the pages you wrote in this shard and the existing pages named in `index.md`.
- Record conflicting claims as the conflict rules describe.

## Report

Write `result.json` at the top of your output directory:

```json
{
  "skipped": [{"source": "s7", "reason": "<why it could not be used>"}]
}
```

`skipped` names by number a source you could not use. Finish with a short summary: pages written, conflicts recorded, sources skipped.
