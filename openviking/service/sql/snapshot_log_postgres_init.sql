-- Provision once with a deployment/migration role before starting OV.
-- Runtime needs SELECT, INSERT, UPDATE and DELETE on snapshot_log, USAGE on its
-- sequence, SELECT, INSERT and UPDATE on snapshot_log_generation, and
-- SELECT, INSERT, UPDATE and DELETE on snapshot_commit.
-- No extensions are required. service_name isolates deployments sharing a database/schema.
CREATE TABLE IF NOT EXISTS snapshot_log (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    service_name TEXT COLLATE "C" NOT NULL CHECK (octet_length(service_name) BETWEEN 1 AND 64),
    account TEXT COLLATE "C" NOT NULL CHECK (octet_length(account) <= 64),
    branch TEXT COLLATE "C" NOT NULL CHECK (octet_length(branch) <= 128),
    path TEXT COLLATE "C" NOT NULL CHECK (octet_length(path) BETWEEN 1 AND 2048),
    commit_oid TEXT COLLATE "C" NOT NULL CHECK (commit_oid ~ '^[0-9a-fA-F]{40}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Bounded service/account/branch lengths keep full-path keys within the B-tree limit.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_snapshot_log_path_commit
    ON snapshot_log (service_name, account, branch, path, commit_oid);
CREATE INDEX IF NOT EXISTS idx_snapshot_log_lookup
    ON snapshot_log (service_name, account, branch, path, id DESC);
CREATE INDEX IF NOT EXISTS idx_snapshot_log_latest
    ON snapshot_log (service_name, account, branch, id DESC);
CREATE INDEX IF NOT EXISTS idx_snapshot_log_commit
    ON snapshot_log (service_name, account, branch, commit_oid);

CREATE TABLE IF NOT EXISTS snapshot_log_generation (
    service_name TEXT COLLATE "C" NOT NULL CHECK (octet_length(service_name) BETWEEN 1 AND 64),
    account TEXT COLLATE "C" NOT NULL,
    branch TEXT COLLATE "C" NOT NULL,
    root TEXT NOT NULL,
    PRIMARY KEY (service_name, account, branch)
);

CREATE TABLE IF NOT EXISTS snapshot_commit (
    service_name TEXT COLLATE "C" NOT NULL CHECK (octet_length(service_name) BETWEEN 1 AND 64),
    account TEXT COLLATE "C" NOT NULL,
    branch TEXT COLLATE "C" NOT NULL,
    seq BIGINT NOT NULL,
    commit_oid TEXT COLLATE "C" NOT NULL,
    parent_oid TEXT COLLATE "C",
    tree_oid TEXT COLLATE "C" NOT NULL,
    committed_at BIGINT NOT NULL,
    deleted_at BIGINT,
    integrity BYTEA NOT NULL,
    PRIMARY KEY (service_name, account, branch, seq),
    UNIQUE (service_name, account, commit_oid)
);
