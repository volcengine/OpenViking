# Output spec: what a worker writes

Read this together with the task sheet. A worker owns the sources of one shard and writes only into its own output directory.

## Pages

Write one Markdown file per Wiki page: `<output>/pages/<type>/<slug>.md`.

| Type | Use for | Must contain |
| --- | --- | --- |
| `entity` | a named system, component, product, service, project, or organization | role, capabilities and constraints, key rules or configurations, relationships |
| `concept` | a reusable idea or mechanism | definition, scope, how it works, constraints, grounded examples |
| `method` | a transferable procedure | when to use it, prerequisites, ordered steps, verification, failure modes |
| `comparison` | subjects compared on the same dimensions | scope, tradeoffs, decision guidance |
| `analysis` | a cross-source question answered by reasoning | evidence, assumptions, counterevidence, conclusion |

**Granularity.** One page per subject — prefer one page per topic pack.

- Start with one page per topic pack. Split a pack only when it holds genuinely separate subjects or page types; never split sub-topics of one subject into single-source micro-pages.
- Never one page per source. A short note, update, decision, or constraint belongs in the page of the subject it concerns.
- Do not fragment pages out of fear of cross-shard naming collisions; Stage 2 consolidates overlapping pages across shards automatically.
- The Wiki is a reference, not a transcript. Stay within the size budget the task sheet states for your pages together.

**What goes on a page.** For each source, keep what a reader needs in order to understand the subject, decide, or act: what it is, the rules, defaults, decisions, and limits that constrain the reader, and where the detail lives (a citation to the source). Leave out step-by-step walk-throughs, exhaustive option lists, examples, and background prose, unless a rule or constraint depends on them. One fact, one sentence. Prefer compact bullets under short headings: a bold label, then one or two sentences.
- Write in the sources' main language for a knowledgeable newcomer. Never invent facts, paths, dates, or locators.

**File shape** (the content below is fictional and only shows the form):

```markdown
---
type: concept
title: Data retention
description: One sentence saying what a reader can find on this page.
tags: [storage, retention]
---
# Data retention

One or two opening sentences: what the page covers and why a reader would open it.

## Retention windows
- **Default window**: a sentence carrying the claim, with its citation ([Retention policy](<sources/retention.md#L12-L14>)).
```

- Exactly these four frontmatter keys. `description` is a single line. The first H1 equals `title`.
- Cite every material claim as `([Readable title](<cite path#L<line>))`: the cite path and its line locator together inside the angle brackets. Copy the cite path from the task sheet character for character. Line numbers are 1-based; a range is `#L12-L14`. Cite a claim once with a line range instead of repeating the same citation on every sentence.
- Link another page you wrote as `[Title](<type/page-file.md>)`, using that page file's path under `pages/`; the compiler resolves it to the final page. Link only pages you wrote in this shard.
- Do not write a `## Sources` section. The compiler builds it from your citations.
- Use prose for explanation and tables for tabular facts. No diagrams.

## Conflict anchors

A sentence that carries a claim with a recorded conflict is wrapped whole (fictional example):

`[[S03-C1]]The retention guide states that exported reports are deleted after 30 days, whereas the security policy requires keeping them for at least 90 days, and the sources do not establish which rule applies.[[/S03-C1]]`

- One complete sentence inside the anchor, or two that belong together (a claim and its exception, or a statement and the attribution that qualifies it).
- Inside a paragraph or a list item. Never in a table row, heading, code block, or frontmatter.
- The id must exist in your `result.json`. One anchor per recorded sentence.
- The sentence presents every side with attribution and cites each side's source inside the sentence (its cite path and line), so that no reader sees only one side and every claim can be opened. For a `fixed` conflict it states the corrected claim.

## result.json

```json
{
  "shard": "shard_03",
  "coverage": { "<source id>": { "page": "concept/data-retention.md" } },
  "skipped": [ { "source": "<source id>", "reason": "could not be decoded" } ],
  "conflicts": []
}
```

- `coverage`: one entry per source of the task sheet. `page` is the page you wrote that holds most of that source, by its path under `pages/`.
- `skipped`: only sources that could not be read, each with the reason. Never list a source you merely did not use.
- `conflicts`: the conflicts you record, as `02_conflict_spec.md` describes.

`source_notes`: an inconsistency inside one source that the five questions judge not to be a conflict. Mention it in the page prose; it is not a record.
