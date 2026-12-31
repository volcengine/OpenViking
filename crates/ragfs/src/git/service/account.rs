//! Account removal: drop every snapshot stored for a deleted account.
use super::*;

impl GitService {
    /// Delete every snapshot stored for `account`: objects, refs, commit cache and index rows.
    pub async fn remove_account(&self, account: &str) -> Result<(), GitError> {
        validate_account_id(account)?;
        self.object_store.remove_account(account).await?;
        self.ref_store.remove_account(account).await?;
        if let Some(store) = &self.index_store {
            store
                .remove_account(account)
                .await
                .map_err(|err| GitError::Other(format!("commit cache removal: {err}")))?;
        }
        if let Some(store) = &self.commit_index {
            store
                .remove_account(account)
                .await
                .map_err(|err| GitError::Other(format!("snapshot index removal: {err}")))?;
        }
        self.commit_index_backfills
            .lock()
            .unwrap()
            .retain(|(id, _), _| id.as_str() != account);
        self.snapshot_log_backfills
            .lock()
            .unwrap()
            .retain(|(id, _)| id.as_str() != account);
        self.scheduled_gc.lock().unwrap().remove(account);
        Ok(())
    }
}
