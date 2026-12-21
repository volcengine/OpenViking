-- Add account/state/queue composite index on ov_tasks_works for queue work counts and wait_processed.
-- For storage.task_store.params.table, replace ov_tasks consistently before running this script.
ALTER TABLE `ov_tasks_works`
    ADD KEY ix_ov_tasks_works_acct_state_queue
        (service_name, account_id, state, queue_name);
