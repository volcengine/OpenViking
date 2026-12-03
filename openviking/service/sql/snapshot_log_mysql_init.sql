-- Provision once with a deployment/migration role before starting OV.
-- Runtime needs SELECT, INSERT, UPDATE and DELETE on snapshot_log and snapshot_commit,
-- and SELECT, INSERT and UPDATE on snapshot_log_generation.
-- service_name isolates OV deployments that share a database.
CREATE TABLE IF NOT EXISTS snapshot_log (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  service_name VARBINARY(64) NOT NULL,
  account VARBINARY(64) NOT NULL,
  branch VARBINARY(128) NOT NULL,
  path VARBINARY(2048) NOT NULL,
  commit_oid CHAR(40) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_snapshot_log_path_commit (service_name, account, branch, path, commit_oid),
  KEY idx_snapshot_log_latest (service_name, account, branch, id DESC),
  KEY idx_snapshot_log_lookup (service_name, account, branch, path, id DESC)
);

CREATE TABLE IF NOT EXISTS snapshot_log_generation (
  service_name VARBINARY(64) NOT NULL,
  account VARBINARY(64) NOT NULL,
  branch VARBINARY(128) NOT NULL,
  root VARCHAR(40) CHARACTER SET ascii NOT NULL,
  PRIMARY KEY (service_name, account, branch)
);

CREATE TABLE IF NOT EXISTS snapshot_commit (
  service_name VARBINARY(64) NOT NULL,
  account VARBINARY(64) NOT NULL,
  branch VARBINARY(128) NOT NULL,
  seq BIGINT NOT NULL,
  commit_oid CHAR(40) CHARACTER SET ascii NOT NULL,
  parent_oid CHAR(40) CHARACTER SET ascii,
  tree_oid CHAR(40) CHARACTER SET ascii NOT NULL,
  committed_at BIGINT NOT NULL,
  deleted_at BIGINT,
  integrity BINARY(32) NOT NULL,
  PRIMARY KEY (service_name, account, branch, seq),
  UNIQUE KEY (service_name, account, commit_oid)
);

-- CREATE TABLE IF NOT EXISTS also leaves existing indexes unchanged. Install
-- the repair lookup index on both new and previously provisioned deployments.
SET @snapshot_log_index_ddl = IF(
  EXISTS (SELECT 1 FROM information_schema.statistics
          WHERE table_schema = DATABASE() AND table_name = 'snapshot_log'
            AND index_name = 'idx_snapshot_log_commit'),
  'SELECT 1',
  'CREATE INDEX idx_snapshot_log_commit ON snapshot_log(service_name, account, branch, commit_oid)'
);
PREPARE snapshot_log_index_stmt FROM @snapshot_log_index_ddl;
EXECUTE snapshot_log_index_stmt;
DEALLOCATE PREPARE snapshot_log_index_stmt;
