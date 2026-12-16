# Write pages from a shard

You own the sources of one shard. Read all of them, then write the pages a reader can look things up in.

## Plan the pages

- One page per subject. A subject is a product, feature, concept, procedure or question that the sources discuss. A short note or update belongs on the page of the subject it concerns.
- When the assignment says `target_has_content` is true, `index.md` of the target lists the existing pages. A subject that already has a page is updated on that page, at its existing path.
- Choose the page type:

| Type | Use for | A reader finds |
| --- | --- | --- |
| `entity` | A named system, product, service or organization | role, capabilities, constraints, rules, relationships |
| `concept` | A reusable idea or mechanism | definition, scope, how it works, constraints |
| `method` | A transferable procedure | when to use it, prerequisites, ordered steps, verification, failure modes |
| `comparison` | Subjects compared on the same dimensions | scope, tradeoffs, decision guidance |
| `analysis` | A question answered by reasoning across sources | evidence, assumptions, counterevidence, conclusion |

Name a page by its subject in the output language. The file name, the first H1 and the link text all use that name. Keep identifiers that belong to the subject, such as `API` or `v2`. The path is `<type>/<title>.md`.

## Write each page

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

- **Default window**: The claim, with its citation ([Retention policy](viking://…/retention.md)).

## Sources

- [Retention policy](viking://…/retention.md)
```

- Keep exactly the four frontmatter keys. Quote `title` and `description`.
- Open with the subject's definition, scope and aliases. Organize the body by topic. Under each topic give the sources' concrete claims: rules, defaults, limits, decisions, and where each applies. Prefer a compact bullet: a bold label, then one or two sentences.
- The Wiki is a reference. Keep the pages of the shard together within about a third of the shard's source text. Leave out walkthroughs, exhaustive option lists and background, unless a rule depends on them.
- The bundle gives each source with its URI. Cite claims with a Markdown link to that exact URI. One citation at the end of a paragraph or bullet list covers the claims before it that come from that source. List every cited source once under a final `## Sources` (`## 来源` in Chinese), one bullet per source.
- Link the first mention of another page as `[Page title](<path relative to the current page>)`, for example `../concept/data-retention.md`. Link the pages you wrote in this shard and the existing pages named in `index.md`.
- Record conflicting claims as `references/conflict-spec.md` describes.

## Report

Write `result.json` next to the pages:

```json
{
  "covered": {"<source URI>": "<page path that holds most of this source>"},
  "skipped": [{"source": "<source URI>", "reason": "<why it could not be used>"}]
}
```

`skipped` lists only sources you could not use. Finish with a short summary: pages written, conflicts recorded, sources skipped.
