# Quality gate: what `gate_check.py` verifies and how to fix each failure

Run `gate_check.py --workspace <dir>` after every `render_staging.py`. It writes nothing. It exits 0 when all gates pass and 1 otherwise, listing one line per failure: `CODE  path  detail`. Fix only what is listed, render, and check again.

| Gate | Code | Meaning | Fix |
| --- | --- | --- | --- |
| 1 Coverage | `COVERAGE_MISSING` | a source has no coverage entry, or is mapped to a page but never cited anywhere | add it to `coverage` in the shard's `result.json`, or to `skipped` with the reason; cite an uncited source on the page that holds it |
| 2 Page contract | `PAGE_FORMAT` | bad frontmatter, missing or mismatched H1, invalid `type`, forbidden file | edit the page file under `extractions/<shard>/pages/` (or `consolidated/pages/`) |
| 3 Evidence | `CITATION_UNKNOWN` | a cited source path is in neither this run's ledger nor the existing Wiki's citations | use the cite path from the task sheet, exactly |
| | `SOURCES_SECTION` | a page has no citation, or more than one Sources heading | add the missing citations, or delete the hand-written Sources section |
| | `LINK_BROKEN` | an internal link leads to no page | point it at an existing page path |
| | `CONFLICT_CITATION_MISSING` | an anchored conflict sentence does not cite one of its claim sources | cite every side inside the anchored sentence, with its cite path and line |
| | `DELETE_UNKNOWN` | `deleted_pages` names a page that is not in the existing Wiki | use the exact path of an existing page, or drop the entry |
| | `DELETE_BLOCKED` | a page was declared deleted while a source it cites still exists | restore the entry, and rewrite the page without what the deleted source said |
| | `DELETE_UNDECLARED` | every source of an existing page was deleted, but no worker rewrote it or declared it deleted | list its path in `deleted_pages` |
| | `SOURCE_DELETED` | a page this run rewrote still cites a source that was deleted in this run | remove what that source supported and its citation |
| | `HUMAN_RECORD_CHANGED` | the run would delete or alter a page carrying a human resolution | keep the page and its protected sentence |
| 4 Conflicts | `CONFLICT_SCHEMA` | a record lacks a field or holds an invalid value | fill or correct the field in `result.json` or `merge_result_NN.json` |
| | `ANCHOR_*` | an anchor holds more than two sentences, or none, sits in a table or heading, names an unknown id, or a marker is left over | rewrite the sentence or correct the id in the page file |
| | `QUOTE_NOT_FOUND` | a claim quote does not appear on the cited source line | copy the quote verbatim from the source |
| 5 Human conclusions | `HUMAN_RECORD_CHANGED` | a sentence or record a human resolution protects was altered or dropped | restore it from the baseline page |
| 6 Index | `INDEX_PAGE_UNKNOWN` | the index lists a page that does not exist | fix the page path that produced it |
| 7 Size | `SIZE_BUDGET` | a shard's pages run far over the size budget its task sheet gave | condense those pages: summarize procedures instead of restating them |
| 8 Consolidation | `CONSOLIDATION_MISSING` | a merge group has no `merge_result_NN.json` | run the consolidation worker for that group |
| | `MERGE_SOURCE_DROPPED` | a source cited before Stage 2 is no longer cited in `consolidated/pages/` | restore the missing citation in the consolidated page |
| | `MERGE_CONFLICT_DROPPED` | a `[[Cx]]` anchor present before Stage 2 is missing after | restore the anchor, or map it in `dedup_conflicts` if merged into another surviving conflict |

Edit only files under `extractions/` or `consolidated/`. Never edit `staging_to/`: the compiler regenerates it.

One pass of repairs usually clears everything. When the same code survives two passes, read the page that has it in full instead of patching the reported line.
