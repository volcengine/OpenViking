-- Add the snapshot tombstone table to a Compile store created before it existed; run it before upgrading the kernel.
-- For storage.compile_store.params.table, replace the ov_compile prefix on this table.
CREATE TABLE IF NOT EXISTS ov_compile_snapshot_gc (
    service_name VARCHAR(255) COLLATE "C" NOT NULL,
    account_id VARCHAR(255) COLLATE "C" NOT NULL CHECK (account_id ~ '^[A-Za-z0-9_.@-]+$'),
    user_id VARCHAR(255) COLLATE "C" NOT NULL CHECK (user_id ~ '^[A-Za-z0-9_.@-]+$'),
    payload JSONB NOT NULL,
    updated_at DOUBLE PRECISION NOT NULL,
    PRIMARY KEY (service_name, account_id, user_id)
);
