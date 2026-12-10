# Consolidation spec: how to merge fragmented or overlapping draft pages (Stage 2)

Read this together with `consolidation/merge_task_NN.md`. A consolidation worker merges one small group of related draft pages (already condensed from raw sources in Stage 1) into 1 well-structured page (at most 2 if the group holds genuinely distinct page types such as a `comparison` alongside an `entity`).

## 1. Non-negotiable conservation rules

The compiler and quality gate verify these mechanically. Breaking any of them fails Stage 3/4:

1. **Preserve every conflict anchor**: keep every `[[Cx]]...[[/Cx]]` anchored sentence from the draft pages intact (one sentence, or two that belong together, inside the anchor, citing every side inside the sentence).
   - If two drafts recorded the exact same factual disagreement under two different IDs (for example `S08-C1` and `S10-C1`), keep the clearer anchored sentence (e.g. `S08-C1`), make sure it cites all sides, and map the dropped ID in `dedup_conflicts`: `{"S10-C1": "S08-C1"}`.
   - Never silently drop a conflict anchor.
2. **Preserve every cited source**: every source path cited in the input drafts must still appear in at least one inline citation (`[Title](<cite#L...>)`) in your consolidated page(s). Do not write a `## Sources` section; the compiler rebuilds it.
3. **Preserve human-protected pages and sentences**: if the task sheet names a human-protected canonical path, keep that exact `type` and `title` (so the final path matches) and keep every human-protected sentence verbatim.

## 2. How to merge cleanly (and your veto power)

- Choose a clear canonical `title` and `type` covering the whole group (for example, `Data Retention` or `Billing & Invoicing` rather than a list of 6 tiny sub-features).
- Organize the merged content under concise `## <Subtopic>` headings, one section per logical area from the drafts.
- Remove duplicate sentences that repeated across drafts, keeping the richer citation range.
- Follow the exact file shape from `01_output_spec.md` (4 frontmatter keys `type`, `title`, `description`, `tags`; single H1 equal to `title`; no `## Sources` section).
- **Veto power against bad merges**: if a draft in a sub-group is clearly unrelated in subject to the other drafts, do **not** force-merge it into an unrelated page. Keep it as its own standalone page, list it in `output_pages`, and map it to itself in `redirect_map`.
- **Batched sub-groups**: when `merge_task_NN.md` packs multiple independent sub-groups (`Sub-group A`, `Sub-group B`, ...) into one worker, consolidate each sub-group independently (never mix drafts across sub-groups) and combine all `output_pages`, `redirect_map`, `dedup_conflicts`, and `new_conflicts` into the single `merge_result_NN.json`.

## 3. Cross-draft conflict check (primary cross-shard conflict net)

Because Stage 1 workers only read one shard each, two related sources that contradict each other across shards often arrive here as separate draft pages.

While merging the drafts, compare capabilities, limits, values, dates, defaults, workflows, and responsibilities for the same subject:
- If you find an unrecorded disagreement across the drafts (not already covered by an existing `[[Cx]]` anchor), apply the alignment and five yes/no questions from `02_conflict_spec.md`.
- If it passes, add a conflict object to `new_conflicts` in your `merge_result_NN.json` (with a unique id like `MERGE_01-C1` and verbatim `claims` quotes copied from the cited raw source lines), and wrap the conflict sentence in `[[MERGE_01-C1]]...[[/MERGE_01-C1]]` inside the consolidated page.
- Open the raw source file to copy exact verbatim `quote` text whenever you record a new conflict; the compiler verifies every quote against the source.

### Claims other shards made about your subjects

Stage 1 workers each registered the hard claims they put on their pages (`fact_cards.json`). When your task sheet has a section "Claims about your subjects, made by other shards", it lists the claims from shards whose drafts are **not** in your batch, for every subject your drafts also make claims about.

- Read it as a list of leads, not as content. It is a worker's summary of a source, so it can be wrong.
- Compare each lead with what your drafts state for the same subject: the same rule, number, date, default, or owner.
- When they disagree and no existing `[[Cx]]` anchor records it, open both cited sources, copy the verbatim quotes, and record a new conflict as above.
- Never copy a lead onto your page. A claim enters a page only when a source you read supports it.

## 4. `merge_result_NN.json` schema

Write `<ws>/consolidation/merge_result_NN.json` alongside your consolidated page(s):

```json
{
  "group": "merge_01",
  "output_pages": ["concept/Data Retention.md"],
  "redirect_map": {
    "concept/Export Retention.md": "concept/Data Retention.md",
    "concept/Data Retention.md": "concept/Data Retention.md"
  },
  "dedup_conflicts": {},
  "new_conflicts": []
}
```

- `output_pages`: final `<type>/<Title>.md` path(s) you wrote under `consolidated/pages/`.
- `redirect_map`: map every input draft's `Current rel` from the task sheet to the output page that absorbed it. The compiler uses this to rewrite all cross-page internal links automatically.
- `dedup_conflicts`: `{ "<dropped_id>": "<surviving_id>" }` if two duplicate conflict records were merged into one; otherwise `{}`.
- `new_conflicts`: any newly discovered cross-draft conflicts (same schema as `result.json` `conflicts`); otherwise `[]`.
