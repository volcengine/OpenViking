use std::path::Path;
use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqlitePoolOptions};
use sqlx::{QueryBuilder, Sqlite, SqlitePool};

use super::store::{
    ensure_latest_matches, validate_append, validate_service_name, SnapshotLogError,
    SnapshotLogHit, SnapshotLogLimits, SnapshotLogRow, SnapshotLogStore,
};

const SQLITE_INSERT_BATCH_ROWS: usize = 200;

const SQLITE_SCHEMA: &[&str] = &[
    "CREATE TABLE IF NOT EXISTS snapshot_log_generation (
        service_name TEXT NOT NULL, account TEXT NOT NULL, branch TEXT NOT NULL, root TEXT NOT NULL, PRIMARY KEY(service_name, account, branch))",
    "CREATE TABLE IF NOT EXISTS snapshot_commit (
        service_name TEXT NOT NULL, account TEXT NOT NULL, branch TEXT NOT NULL, seq INTEGER NOT NULL,
        commit_oid TEXT NOT NULL, parent_oid TEXT, tree_oid TEXT NOT NULL,
        committed_at INTEGER NOT NULL, deleted_at INTEGER, integrity BLOB NOT NULL,
        PRIMARY KEY(service_name, account, branch, seq), UNIQUE(service_name, account, commit_oid))",
    r#"CREATE TABLE IF NOT EXISTS snapshot_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  service_name TEXT NOT NULL,
  account TEXT NOT NULL,
  branch TEXT NOT NULL,
  path TEXT NOT NULL,
  commit_oid TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
)"#,
    r#"CREATE UNIQUE INDEX IF NOT EXISTS uniq_snapshot_log_path_commit
ON snapshot_log (service_name, account, branch, path, commit_oid)"#,
    r#"CREATE INDEX IF NOT EXISTS idx_snapshot_log_lookup
ON snapshot_log (service_name, account, branch, path, id DESC)"#,
    "CREATE INDEX IF NOT EXISTS idx_snapshot_log_commit ON snapshot_log(service_name, account, branch, commit_oid)",
    r#"CREATE INDEX IF NOT EXISTS idx_snapshot_log_latest
ON snapshot_log (service_name, account, branch, id DESC)"#,
];

/// SQLite-backed SnapshotLog store.
pub struct SqliteSnapshotLogStore {
    pool: SqlitePool,
    limits: SnapshotLogLimits,
    service_name: String,
}

impl SqliteSnapshotLogStore {
    /// Open a SQLite SnapshotLog store and run idempotent migrations.
    pub async fn connect(service_name: &str, path: &str) -> Result<Self, SnapshotLogError> {
        validate_service_name(service_name)?;
        if !Path::new(path).is_absolute() {
            return Err(SnapshotLogError::Config(
                "sqlite snapshot_log path must be absolute".to_string(),
            ));
        }
        if let Some(parent) = Path::new(path).parent() {
            tokio::fs::create_dir_all(parent).await?;
        }
        let dsn = format!("sqlite://{path}");
        let options = SqliteConnectOptions::from_str(&dsn)?
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(5)
            .connect_with(options)
            .await?;
        for statement in SQLITE_SCHEMA {
            sqlx::query(statement).execute(&pool).await?;
        }
        Ok(Self {
            pool,
            limits: SnapshotLogLimits::default(),
            service_name: service_name.to_string(),
        })
    }
}

#[async_trait]
impl SnapshotLogStore for SqliteSnapshotLogStore {
    /// Return SQLite provider limits.
    fn limits(&self) -> SnapshotLogLimits {
        self.limits
    }

    /// Load newest indexed commit for an account branch.
    async fn load_latest_indexed_commit(
        &self,
        account: &str,
        branch: &str,
    ) -> Result<Option<(i64, String)>, SnapshotLogError> {
        let row = sqlx::query_as::<_, (i64, String)>(
            "SELECT id, commit_oid FROM snapshot_log \
             WHERE service_name = ? AND account = ? AND branch = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(&self.service_name)
        .bind(account)
        .bind(branch)
        .fetch_optional(&self.pool)
        .await?;
        Ok(row)
    }

    /// Append rows after checking latest in a `BEGIN IMMEDIATE` transaction.
    async fn append_rows_at_generation(
        &self,
        account: &str,
        branch: &str,
        parent_commit_oid: Option<&str>,
        rows: &[SnapshotLogRow],
        generation: Option<&str>,
    ) -> Result<(), SnapshotLogError> {
        validate_append(self.limits, account, branch, rows)?;

        let mut tx = self.pool.begin_with("BEGIN IMMEDIATE").await?;
        if let Some(expected) = generation {
            let actual = self.lock_generation(&mut tx, account, branch).await?;
            ensure_latest_matches(Some(expected), Some(&actual))?;
        }
        let latest = sqlx::query_as::<_, (i64, String)>(
            "SELECT id, commit_oid FROM snapshot_log \
                 WHERE service_name = ? AND account = ? AND branch = ? ORDER BY id DESC LIMIT 1",
        )
        .bind(&self.service_name)
        .bind(account)
        .bind(branch)
        .fetch_optional(&mut *tx)
        .await?;
        ensure_latest_matches(
            parent_commit_oid,
            latest.as_ref().map(|(_, oid)| oid.as_str()),
        )?;
        for chunk in rows.chunks(SQLITE_INSERT_BATCH_ROWS) {
            let mut builder = QueryBuilder::<Sqlite>::new(
                "INSERT INTO snapshot_log (service_name, account, branch, path, commit_oid) ",
            );
            builder.push_values(chunk, |mut row_builder, row| {
                row_builder
                    .push_bind(&self.service_name)
                    .push_bind(account)
                    .push_bind(branch)
                    .push_bind(&row.path)
                    .push_bind(&row.commit_oid);
            });
            builder.build().execute(&mut *tx).await?;
        }
        tx.commit().await?;
        Ok(())
    }

    /// Query path hits using bound dynamic `IN` parameters.
    async fn query_path_commits(
        &self,
        account: &str,
        branch: &str,
        paths: &[String],
        max_id: i64,
        offset: usize,
        limit: usize,
    ) -> Result<Vec<SnapshotLogHit>, SnapshotLogError> {
        if limit == 0 || paths.is_empty() {
            return Ok(Vec::new());
        }
        let offset = i64::try_from(offset).map_err(|err| sqlx::Error::Encode(Box::new(err)))?;
        let mut builder = QueryBuilder::<Sqlite>::new(
            "SELECT commit_oid, MAX(id) AS last_id FROM snapshot_log \
             WHERE service_name = ",
        );
        builder
            .push_bind(&self.service_name)
            .push(" AND account = ")
            .push_bind(account)
            .push(" AND branch = ")
            .push_bind(branch)
            .push(" AND path IN (");
        let mut separated = builder.separated(", ");
        for path in paths {
            separated.push_bind(path);
        }
        separated.push_unseparated(") AND id <= ");
        builder
            .push_bind(max_id)
            .push(" GROUP BY commit_oid ORDER BY last_id DESC LIMIT ")
            .push_bind(limit as i64)
            .push(" OFFSET ")
            .push_bind(offset);
        let rows = builder
            .build_query_as::<(String, i64)>()
            .fetch_all(&self.pool)
            .await?;
        Ok(rows
            .into_iter()
            .map(|(commit_oid, last_id)| SnapshotLogHit {
                commit_oid,
                last_id,
            })
            .collect())
    }
}

super::commit_index::impl_commit_index!(
    SqliteSnapshotLogStore,
    "SELECT branch, seq, commit_oid, parent_oid, tree_oid, committed_at, deleted_at, integrity FROM snapshot_commit",
    "BEGIN IMMEDIATE",
    "", "?", "?", "?", "?", "(?,?,?,?,?,?,?,?,?)"
);

super::repair::impl_path_history_repair!(
    SqliteSnapshotLogStore,
    Sqlite,
    "BEGIN IMMEDIATE",
    "INSERT OR IGNORE INTO snapshot_log_generation(service_name,account,branch,root) VALUES(?,?,?,'')",
    "",
    "CAST(path AS BLOB)", "?", "?", "?", "?"
);
