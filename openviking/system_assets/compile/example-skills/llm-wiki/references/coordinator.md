# Run the whole compile

You received the whole task: the sources under `from`, the target directory `to` and this Skill. Write the Wiki as `references/write-pages.md` and `references/conflict-spec.md` describe. When the sources are too many to read in one context, hand each subject group to one sub-agent that follows this Skill, and collect its finished pages and `result.json`.

1. Read the existing target when it has content: `index.md` and the pages about the subjects of this run. They are the baseline to update.
2. Read the sources. For a large corpus, group the sources by subject first, then give each group to a sub-agent with this Skill's URI and the URIs of its sources. Run a few sub-agents at a time and wait for each one to return.
3. Write a new page for a subject the Wiki does not cover. Update the existing page of a subject it covers, and keep every statement that a source of this run does not change. A page that no source of this run affects stays as it is. When every source of an existing page was deleted, remove the statements those sources supported.
4. Save each new or updated page as described below.
5. Write the root `index.md` with `type: index`. State the scope of the Wiki, group the active pages by topic or by type, and link each page with its exact frontmatter `description`.
6. Report the scope you processed, the pages written, the conflicts recorded and anything you skipped.

## Save a page

The task names the directory of this Skill as `skill_dir` when the Skill is on disk. Otherwise read `scripts/write_wiki.py` from the Skill and save it as `scripts/write_wiki.py` in your working directory.

```bash
python3 <skill_dir>/scripts/write_wiki.py <to>/<page path> --from-file <page.md> --mode <create|replace>
```

Pass the complete page, including its trailing `CONFLICTS_CONTENT` comment. Use `create` for a new page and `replace` for an existing one. A nonzero exit means the page was not saved.
