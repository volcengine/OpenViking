# Recover an interrupted import or update several records

Routine intake of a single document needs neither a batch nor a script. First determine what was interrupted: **OpenViking's import task** or the agent's subsequent updates to catalog records, indexes, and topic pages.

## Was the source already submitted?

If you have the task ID, run `ov task status "$TASK_ID"`. If the task is still processing, wait. If it failed, record the reason and any writes that already occurred. If it succeeded, read the full text back from the actual resource URI returned and verify the document and version. An empty directory is not a reason to upload again. If you have only the exact target URI, use `ov task list --task-type add_resource -o json`. Verify the task and its full text only after finding a unique match. If you have only a filename, find multiple candidates, or find no task record, check the target library and compare the evidence. If uncertainty remains, put the import on hold rather than resubmitting. For example, two institutions may both publish annual reports named `report.pdf`; the most recent task is no substitute for checking the institution, reporting period, and version.

## Multi-file batches: save enough information to recover

Use a single writer per library; other agents may investigate read-only. The active-batch marker is not a lock, and a multi-file update is not a transaction. If you cannot ensure there is only one writer, do a dry run only. The paths below are relative to the selected library root. For an existing library, read its conventions first rather than blindly creating or overwriting files.

1. **Register the batch.** Group one set of record changes or a contiguous run of pages from one source channel into a batch. Before invoking the external import, save the batch ID, last completed batch (`base`), scope/classification version, source, permissions, input boundaries, query, and original cursor in `runs/<rid>/intent.json`. Read it back, then set `active_rid` in `control/head.json`. Keep using the same batch ID.
2. **Freeze the writes.** Once the source is available, save `plan.json` before changing any library records. For each target, record its library-relative `path`, original text (`before`), complete target text (`after`), and `depends_on`, listing prerequisite operations earlier in the plan. Also save the counts to verify and the new cursor. For large text, you may reference previously saved immutable content and its fingerprint; a hash alone cannot recover the text. Use `{"$absent":true}` only for confirmed absence. A permission error or a failed read does not establish absence. Do not copy secrets or restricted full text into the plan.
3. **Check each target.** If the current value equals `after`, skip the write. Only if it equals `before` should you create or update the file and read it back. If it matches neither, stop all writes for the batch, preserve manual edits, and list the conflicts before deciding how to proceed. Record the decision, source, affected objects, and before/after values. Do not delete history or use index refresh as proof that a write was persisted.
4. **Commit and hand off.** Create `receipt.json` only after reading back all targets and verifying the counts and links. Record the batch ID, baseline, verified paths, task IDs, actual URIs, open items, and old and new cursor values. Verify the receipt, `head.committed_rid==base`, and `active_rid==rid`. Only then update head in a single write to mark the batch committed, clear the active batch, and advance the source channel's cursor. Read head back. Do not skip failed pages; a known item awaiting verification is not a missing page. Record failures to generate derived views separately; do not re-upload a source to rebuild a view.

To resume, read head from the library root:

- **Intent only:** look up the original request.
- **Plan but no receipt:** use each file's `before` and `after` values to complete only missing writes.
- **Receipt exists but head has not advanced:** verify the receipt and preconditions, then commit head only.
- **Already committed:** verify without replaying.

Resume an unregistered plan only if its baseline matches, it clearly belongs to this batch, and it is the only candidate. If multiple orphaned batches exist or someone has changed the history, do not automatically pick the newest.

**Optional [read-only plan checker](../scripts/check_plan.py).** From the skill root, run `python3 scripts/check_plan.py plan.json readback.json`. The readback file maps each relative path to exact text or the explicit absence marker. Verify any externally referenced payloads and expand them into text first. The checker reports `pending` (a write is still needed), `already_applied`, or `conflict`. It does not connect to the network or write to the library. Exit code 0 does not mean the batch is committed. Without Python, perform step 3 manually.
