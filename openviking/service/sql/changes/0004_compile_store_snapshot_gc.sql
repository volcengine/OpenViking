-- Add the snapshot tombstone table to a Compile store created before it existed; run it before upgrading the kernel.
-- For storage.compile_store.params.table, replace the ov_compile prefix on this table.
CREATE TABLE IF NOT EXISTS `ov_compile_snapshot_gc` (
    service_name VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    user_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    payload JSON NOT NULL,
    updated_at DOUBLE NOT NULL,
    PRIMARY KEY (service_name, account_id, user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;
