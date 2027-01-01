-- Add account/state composite index on ov_tasks_works for queue work counts and wait_processed.
-- Keeps key width at 2056 bytes (within InnoDB's 3072-byte limit).
-- For storage.task_store.params.table, replace ov_tasks consistently before running this script.
ALTER TABLE `ov_tasks_works`
    ADD KEY ix_ov_tasks_works_acct_state
        (service_name, account_id, state);
