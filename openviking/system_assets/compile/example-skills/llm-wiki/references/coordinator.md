# Run the whole compile

You received the whole task: the sources under `from`, the target directory `to` and this Skill. Plan the pages first, then write them as `references/write-pages.md` and `references/conflict-spec.md` describe.

## Plan the pages

1. Read the existing target when it has content: `index.md` and the pages about the subjects of this run. They are the baseline to update.
2. Describe every source document. Run `python3 <skill_dir>/scripts/plan_pages.py <from...> > sources.json` passing every entry of `from`. The script reads each document's L0 or L1, or the head of its first file, and prints its ID, title, summary and the marker that cites each of its files.
3. Assign every document to one subject. A subject is what a reader looks up: a product, a feature area of a product, or a concept. Documents about the same subject share one entry; a product with many documents gets one entry per feature area. A subject's path is its file name `<name>.md`, or `<directory>/<name>.md` when the `compile` block of `SKILL.md` declares an OKF config with `okf_config`: read that file and place the subject under the directory it describes whose description covers the subject. Reuse the path and title of an existing page the documents extend. Write the plan to `page_plan.json`: `[{"path", "title", "type", "documents": ["<document id>"]}]`.

## Write the pages

Give each subject, or each group of related subjects, to one sub-agent with this Skill's URI, the subject's entry from `page_plan.json`, and the entries of its documents in `sources.json`. Run a few sub-agents at a time and wait for each one to return. The sub-agent follows `references/write-pages.md`, treats its entry as the assignment's `pages`, cites a file with the marker `sources.json` gives it, and returns the page files it wrote without saving them: you save every page as described below. When the sources fit one context, write the pages yourself the same way.

Then:

1. Write a new page for a subject the Wiki does not cover. Update the existing page of a subject it covers, and keep every statement that a source of this run does not change. A page that no source of this run affects stays as it is. When every source of an existing page was deleted, remove the statements those sources supported.
2. Save each new or updated page as described below.
3. Write the root `index.md` with `type: index`. State the scope of the Wiki, group the active pages by topic or by type, and link each page with its exact frontmatter `description`.
4. Report the scope you processed, the pages written, the conflicts recorded and anything you skipped.

## Save a page

The task names the directory of this Skill as `skill_dir` when the Skill is on disk. Otherwise read `scripts/plan_pages.py`, `scripts/write_wiki.py` and `scripts/resolve_citations.py` from the Skill and save them as `scripts/` in your working directory.

```bash
python3 <skill_dir>/scripts/write_wiki.py <to>/<page path> --from-file <page.md> --sources sources.json --mode <create|replace>
```

The script turns the page's markers into links, writes its Sources section, and keeps the trailing `CONFLICTS_CONTENT` comment. Use `create` for a new page and `replace` for an existing one. A nonzero exit means the page was not saved.
