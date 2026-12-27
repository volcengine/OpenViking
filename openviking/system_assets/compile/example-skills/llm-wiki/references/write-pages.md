# Write pages from a shard

You own the sources of one shard. Read all of them, then write the pages a reader can look things up in.

## Plan the pages

The assignment's `topics` groups related source documents in this shard when present. Read all assigned sources and aggregate them into cohesive pages: a page gathers the source documents about one subject, organized into sections rather than split into one page per source article. Name each page after its subject using `<type>/<name>.md` with a short lowercase hyphenated file name (for example `entity/billing-service.md` or `concept/data-retention.md`), unless the Skill specifies a different directory layout. A topic whose documents span several shards is written from this shard's sources here; the pipeline merges drafts about the same subject.

- **One page per subject**: Documents about different settings, tasks, or limits of the same named product or system share its `entity` page organized into sections, rather than separate per-task `method` pages.
- **Choose the type that fits the subject**: Use `entity` for a named product, app, service, or organization. Use `concept` for a shared mechanism, policy, or capability domain (such as authentication, domains, payments, or indexing) even when it applies within one platform. Use `method`, `comparison`, or `analysis` when the sources' main subject is a standalone procedure, a side-by-side comparison, or a cross-source question.
- A mention that only supports another page stays within that page. When the assignment says `target_has_content` is true, `index.md` of the target lists the existing pages; a listed page is updated on that page, at its existing path.

| Type | A reader finds |
| --- | --- |
| `entity` | role, capabilities, constraints, rules, relationships of a named system, product, service or organization |
| `concept` | definition, scope, how it works, constraints of a reusable idea or mechanism |
| `method` | when to use it, prerequisites, ordered steps, verification, failure modes of a transferable procedure |
| `comparison` | scope, comparable evidence, tradeoffs, and decision guidance for subjects evaluated on shared dimensions |
| `analysis` | question, evidence, assumptions, counterevidence, limitations, and conclusion synthesized across sources |

Keep each page to one type, and give the pages of one subject different titles. The first H1 and the link text use the page title. Keep identifiers that belong to the topic, such as `API` or `v2`.

## Write each page

A page is a summary a reader can act on or investigate further. Keep what the reader needs to understand the subject: rules, limits, defaults, prerequisites, options, decisions, empirical findings, tradeoffs, methodological constraints, and the conditions each applies under. Omit publication boilerplate (licenses, author disclosures) and shard-processing commentary; leave detailed procedures, click paths, examples and background to the sources. When the sources reveal unresolved questions, evidence gaps, methodological limitations, unvalidated hypotheses, or open tradeoffs, state them explicitly in an `## Open questions and gaps` section with citations.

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
- Treat `VLM image abstract` sources as derived evidence about their images. Select facts relevant to the parent document's subject, preserving exact names, commands, values, conditions and their row/column or time relationships. Keep examples and uncertainties labeled. Incidental interface details, current counters and recent activity provide context only. Cite the image's marker.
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
