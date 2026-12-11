-- Provision both tables before selecting storage.compile_store.provider=mysql.
-- MySQL 5.7.44: use InnoDB DYNAMIC and large prefixes (16 KiB pages).
-- For storage.compile_store.params.table, replace the ov_compile prefix on both tables.
-- The prefix must be an ASCII SQL identifier of at most 51 characters.
CREATE TABLE `ov_compile_configs` (
    config_id BIGINT NOT NULL AUTO_INCREMENT,
    service_name VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    account_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    owner_user_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    compile_name VARCHAR(64) COLLATE utf8mb4_bin NOT NULL,
    updated_by VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL,
    source_uris JSON NOT NULL,
    target_uri TEXT NOT NULL,
    skill_uri TEXT NOT NULL,
    instruction LONGTEXT NULL,
    args JSON NOT NULL,
    auto_update BOOLEAN NOT NULL,
    schedule_frequency ENUM('daily', 'weekly') NULL,
    schedule_hour TINYINT UNSIGNED NULL,
    schedule_minute TINYINT UNSIGNED NULL,
    schedule_weekday TINYINT UNSIGNED NULL,
    task_first_create_time DOUBLE NOT NULL,
    last_run_time DOUBLE NULL,
    last_triggered_slot VARCHAR(40) NULL,
    next_triggered_slot VARCHAR(40) NULL,
    progress JSON NOT NULL,
    execution_context JSON NOT NULL,
    PRIMARY KEY (config_id),
    UNIQUE KEY uq_compile_configs_name (service_name, account_id, compile_name, owner_user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;

CREATE TABLE `ov_compile_runs` (
    config_id BIGINT NOT NULL,
    task_id VARCHAR(68) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    actor_user_id VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    status VARCHAR(16) NOT NULL,
    created_at DOUBLE NOT NULL,
    started_at DOUBLE NULL,
    finished_at DOUBLE NULL,
    `trigger` VARCHAR(16) NOT NULL,
    mode VARCHAR(16) NULL,
    base_snapshot VARCHAR(255) NULL,
    start_snapshot VARCHAR(255) NULL,
    finish_snapshot VARCHAR(255) NULL,
    skill_snapshot_id VARCHAR(255) NULL,
    params JSON NOT NULL,
    result JSON NULL,
    error TEXT NULL,
    PRIMARY KEY (config_id, task_id),
    KEY ix_compile_runs_history (config_id, created_at, task_id),
    KEY ix_compile_runs_expiry (finished_at, config_id, task_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;

-- Added with the compile graph. Apply this statement to provisioned databases;
-- a database without it keeps serving configurations and runs with the graph off.
CREATE TABLE `ov_compile_nodes` (
    service_name VARCHAR(255) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    task_id VARCHAR(68) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    node_id VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    kind VARCHAR(16) COLLATE utf8mb4_bin NOT NULL,
    status VARCHAR(16) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
    group_key VARCHAR(255) COLLATE utf8mb4_bin NULL,
    depends_on JSON NOT NULL,
    manifest_uri TEXT NOT NULL,
    output_uri TEXT NOT NULL,
    session_id VARCHAR(255) COLLATE utf8mb4_bin NULL,
    attempt INT NOT NULL,
    payload JSON NULL,
    created_at DOUBLE NOT NULL,
    updated_at DOUBLE NOT NULL,
    PRIMARY KEY (service_name, task_id, node_id),
    KEY ix_compile_nodes_status (service_name, task_id, status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin ROW_FORMAT=DYNAMIC;

-- The schedule scan asks for the automatic configurations whose slot is due.
CREATE INDEX ix_compile_configs_due
    ON ov_compile_configs (service_name, auto_update, next_triggered_slot);
