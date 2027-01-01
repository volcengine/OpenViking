-- Add noop_reason to a Compile runs table created before the column existed; run it before upgrading the kernel.
ALTER TABLE ov_compile_runs
    ADD COLUMN noop_reason VARCHAR(32) COLLATE "C" NULL;
