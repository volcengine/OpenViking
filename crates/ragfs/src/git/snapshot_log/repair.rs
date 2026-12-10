//! Repair path rows and record the history generation in one transaction.
//! Each process may have its own SQLite database while sharing object storage.

use super::SnapshotLogError;

/// Path changes for one surviving boundary child of a deleted interval.
pub struct PathHistoryRepair {
    /// IDs of commits skipped by this graft.
    pub deleted: Vec<String>,
    /// Retained child whose indexed changes must be updated.
    pub child: String,
    /// Exact changed paths including directory ancestors.
    pub keep_paths: Vec<String>,
}

pub(super) fn decode_path(bytes: Vec<u8>) -> Result<String, SnapshotLogError> {
    String::from_utf8(bytes)
        .map_err(|_| SnapshotLogError::UnindexableRow("invalid UTF-8 path".into()))
}

macro_rules! impl_path_history_repair {
    ($store:ty, $db:ty, $begin:literal, $insert:literal, $lock:literal, $path:literal, $p1:literal, $p2:literal, $p3:literal, $p4:literal) => {
        impl $store {
            async fn lock_generation<'a>(
                &self,
                tx: &mut sqlx::Transaction<'a, $db>,
                account: &str,
                branch: &str,
            ) -> Result<String, SnapshotLogError> {
                sqlx::query($insert)
                    .bind(&self.service_name)
                    .bind(account)
                    .bind(branch)
                    .execute(&mut **tx)
                    .await?;
                Ok(sqlx::query_scalar(concat!(
                    concat!(
                        "SELECT root FROM snapshot_log_generation WHERE service_name=",
                        $p1,
                        " AND account=",
                        $p2,
                        " AND branch=",
                        $p3
                    ),
                    $lock
                ))
                .bind(&self.service_name)
                .bind(account)
                .bind(branch)
                .fetch_one(&mut **tx)
                .await?)
            }

            async fn repair_run(
                &self,
                tx: &mut sqlx::Transaction<'_, $db>,
                account: &str,
                branch: &str,
                run: &super::PathHistoryRepair,
            ) -> Result<bool, SnapshotLogError> {
                use std::collections::{HashMap, HashSet};
                let mut missing: HashSet<_> = run.keep_paths.iter().map(String::as_str).collect();
                let rows = sqlx::query_as::<_, (i64, Vec<u8>)>(concat!(
                    "SELECT id, ",
                    $path,
                    concat!(
                        " FROM snapshot_log WHERE service_name=",
                        $p1,
                        " AND account=",
                        $p2,
                        " AND branch=",
                        $p3,
                        " AND commit_oid=",
                        $p4
                    )
                ))
                .bind(&self.service_name)
                .bind(account)
                .bind(branch)
                .bind(&run.child)
                .fetch_all(&mut **tx)
                .await?;
                if rows.is_empty() {
                    return Ok(false);
                }
                for (id, path) in rows {
                    if !missing.remove(super::repair::decode_path(path)?.as_str()) {
                        sqlx::query(concat!(
                            "DELETE FROM snapshot_log WHERE service_name=",
                            $p1,
                            " AND id=",
                            $p2
                        ))
                        .bind(&self.service_name)
                        .bind(id)
                        .execute(&mut **tx)
                        .await?;
                    }
                }
                let mut reusable = HashMap::new();
                for oid in &run.deleted {
                    let rows = sqlx::query_as::<_, (i64, Vec<u8>)>(concat!(
                        "SELECT id, ",
                        $path,
                        concat!(
                            " FROM snapshot_log WHERE service_name=",
                            $p1,
                            " AND account=",
                            $p2,
                            " AND branch=",
                            $p3,
                            " AND commit_oid=",
                            $p4
                        )
                    ))
                    .bind(&self.service_name)
                    .bind(account)
                    .bind(branch)
                    .bind(oid)
                    .fetch_all(&mut **tx)
                    .await?;
                    for (id, path) in rows {
                        let path = super::repair::decode_path(path)?;
                        if missing.contains(path.as_str()) {
                            let best = reusable.entry(path).or_insert(id);
                            *best = (*best).max(id);
                        }
                    }
                }
                if reusable.len() != missing.len() {
                    return Ok(false);
                }
                for id in reusable.into_values() {
                    sqlx::query(concat!(
                        "UPDATE snapshot_log SET commit_oid=",
                        $p1,
                        " WHERE service_name=",
                        $p2,
                        " AND id=",
                        $p3
                    ))
                    .bind(&run.child)
                    .bind(&self.service_name)
                    .bind(id)
                    .execute(&mut **tx)
                    .await?;
                }
                for oid in &run.deleted {
                    sqlx::query(concat!(
                        "DELETE FROM snapshot_log WHERE service_name=",
                        $p1,
                        " AND account=",
                        $p2,
                        " AND branch=",
                        $p3,
                        " AND commit_oid=",
                        $p4
                    ))
                    .bind(&self.service_name)
                    .bind(account)
                    .bind(branch)
                    .bind(oid)
                    .execute(&mut **tx)
                    .await?;
                }
                Ok(true)
            }
        }

        #[async_trait]
        impl super::PathHistoryGeneration for $store {
            async fn generation(
                &self,
                account: &str,
                branch: &str,
            ) -> Result<String, SnapshotLogError> {
                Ok(sqlx::query_scalar(concat!(
                    "SELECT root FROM snapshot_log_generation WHERE service_name=",
                    $p1,
                    " AND account=",
                    $p2,
                    " AND branch=",
                    $p3
                ))
                .bind(&self.service_name)
                .bind(account)
                .bind(branch)
                .fetch_optional(&self.pool)
                .await?
                .unwrap_or_default())
            }

            async fn prepare_generation(
                &self,
                account: &str,
                branch: &str,
                root: &str,
            ) -> Result<(), SnapshotLogError> {
                let mut tx = self.pool.begin_with($begin).await?;
                if self.lock_generation(&mut tx, account, branch).await? != root {
                    sqlx::query(concat!(
                        "DELETE FROM snapshot_log WHERE service_name=",
                        $p1,
                        " AND account=",
                        $p2,
                        " AND branch=",
                        $p3
                    ))
                    .bind(&self.service_name)
                    .bind(account)
                    .bind(branch)
                    .execute(&mut *tx)
                    .await?;
                    sqlx::query(concat!(
                        "UPDATE snapshot_log_generation SET root=",
                        $p1,
                        " WHERE service_name=",
                        $p2,
                        " AND account=",
                        $p3,
                        " AND branch=",
                        $p4
                    ))
                    .bind(root)
                    .bind(&self.service_name)
                    .bind(account)
                    .bind(branch)
                    .execute(&mut *tx)
                    .await?;
                }
                Ok(tx.commit().await?)
            }

            async fn repair_generation(
                &self,
                account: &str,
                branch: &str,
                base: &str,
                root: &str,
                runs: &[super::PathHistoryRepair],
            ) -> Result<bool, SnapshotLogError> {
                let mut tx = self.pool.begin_with($begin).await?;
                if self.lock_generation(&mut tx, account, branch).await? != base {
                    return Ok(false);
                }
                for run in runs {
                    if !self.repair_run(&mut tx, account, branch, run).await? {
                        return Ok(false);
                    }
                }
                sqlx::query(concat!(
                    "UPDATE snapshot_log_generation SET root=",
                    $p1,
                    " WHERE service_name=",
                    $p2,
                    " AND account=",
                    $p3,
                    " AND branch=",
                    $p4
                ))
                .bind(root)
                .bind(&self.service_name)
                .bind(account)
                .bind(branch)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                Ok(true)
            }
        }
    };
}

pub(super) use impl_path_history_repair;

/// Track which history overlay the path rows reflect, including across database processes.
#[async_trait::async_trait]
pub trait PathHistoryGeneration: Send + Sync {
    /// Get the indexed overlay root, or the empty string for pre-overlay history.
    async fn generation(&self, account: &str, branch: &str) -> Result<String, SnapshotLogError>;
    /// Clear stale path rows before backfilling a different overlay.
    async fn prepare_generation(
        &self,
        account: &str,
        branch: &str,
        root: &str,
    ) -> Result<(), SnapshotLogError>;
    /// Publish all graft corrections for a branch together with its new generation.
    async fn repair_generation(
        &self,
        account: &str,
        branch: &str,
        base: &str,
        root: &str,
        runs: &[PathHistoryRepair],
    ) -> Result<bool, SnapshotLogError>;
}
