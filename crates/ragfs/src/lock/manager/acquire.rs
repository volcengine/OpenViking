use super::*;

/// Lock-poll backoff constants used by conflict-retry loops.
///
/// Keep the first retry no faster than the previous fixed 50 ms poll, then
/// spread waiters with bounded jitter while backing off to 500 ms.
const INITIAL_POLL_INTERVAL_MS: u64 = 50;
const MAX_POLL_INTERVAL_MS: u64 = 500;
const POLL_BACKOFF_NUMERATOR: u64 = 3;
const POLL_BACKOFF_DENOMINATOR: u64 = 2;
const POLL_JITTER_PERCENT: u64 = 20;
impl PathLockManager {
    pub(super) fn poll_interval_bounds(attempt: u32) -> (u64, u64) {
        let mut base_ms = INITIAL_POLL_INTERVAL_MS;
        for _ in 0..attempt {
            if base_ms >= MAX_POLL_INTERVAL_MS {
                break;
            }
            base_ms = base_ms
                .saturating_mul(POLL_BACKOFF_NUMERATOR)
                .saturating_add(POLL_BACKOFF_DENOMINATOR - 1)
                / POLL_BACKOFF_DENOMINATOR;
        }
        base_ms = base_ms.min(MAX_POLL_INTERVAL_MS);

        let jitter_ms = base_ms.saturating_mul(POLL_JITTER_PERCENT) / 100;
        let lower_ms = base_ms
            .saturating_sub(jitter_ms)
            .max(INITIAL_POLL_INTERVAL_MS);
        let upper_ms = base_ms.saturating_add(jitter_ms).min(MAX_POLL_INTERVAL_MS);
        (lower_ms, upper_ms)
    }

    pub(super) fn poll_interval_for_attempt(attempt: u32) -> Duration {
        let (lower_ms, upper_ms) = Self::poll_interval_bounds(attempt);
        Duration::from_millis(rand::thread_rng().gen_range(lower_ms..=upper_ms))
    }

    pub(super) fn retry_delay(attempt: u32, remaining: Duration) -> Duration {
        Self::poll_interval_for_attempt(attempt).min(remaining)
    }
}

struct WaitingCountGuard {
    account: Arc<AccountLockMetrics>,
    entered: bool,
}

impl WaitingCountGuard {
    fn enter(&mut self) {
        if !self.entered {
            self.entered = true;
            self.account.waiting.fetch_add(1, AtomicOrdering::Relaxed);
        }
    }
}

impl Drop for WaitingCountGuard {
    /// Undo the waiting increment on every exit path.
    fn drop(&mut self) {
        if self.entered {
            self.account.waiting.fetch_sub(1, AtomicOrdering::Relaxed);
        }
    }
}

impl PathLockManager {
    /// Return whether an acquire-loop error should be retried within the wait budget.
    pub(super) fn is_retryable_error(error: &PathLockError) -> bool {
        matches!(
            error,
            PathLockError::Conflict { .. }
                | PathLockError::Busy { .. }
                | PathLockError::EmptyToken { .. }
        )
    }

    /// Preserve both errors and mark a failed rollback as non-retryable.
    pub(super) fn rollback_error(error: PathLockError, rollback_error: PathLockError) -> PathLockError {
        PathLockError::Internal(format!("{error}; rollback failed: {rollback_error}"))
    }

    /// Resolve a reentrant lease to its owner state or create unpublished state.
    fn resolve_owner_state(
        &self,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<Arc<OwnerState>> {
        match owner_capability {
            Some((lease_ref, _)) => self.lease_registry.resolve(lease_ref).ok_or_else(|| {
                PathLockError::InvalidRequest(format!(
                    "owned lease capability does not match ref '{lease_ref}'"
                ))
            }),
            None => Ok(Arc::new(OwnerState::new(Self::new_owner_id()))),
        }
    }

    // ── Public API ──

    /// Acquire an exact lock on a single path.
    pub async fn acquire_exact(
        &self,
        path: &str,
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<OwnedPathLockLease> {
        let request = PathLockRequest {
            path: path.to_string(),
            kind: PathLockKind::Exact,
        };
        self.acquire_batch(&[request], timeout, owner_capability)
            .await
    }

    /// Acquire a tree lock on a single path.
    pub async fn acquire_tree(
        &self,
        path: &str,
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<OwnedPathLockLease> {
        let request = PathLockRequest {
            path: path.to_string(),
            kind: PathLockKind::Tree,
        };
        self.acquire_batch(&[request], timeout, owner_capability)
            .await
    }

    /// Acquire exact locks on multiple paths.
    pub async fn acquire_exact_batch(
        &self,
        paths: &[String],
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<OwnedPathLockLease> {
        let requests: Vec<PathLockRequest> = paths
            .iter()
            .map(|p| PathLockRequest {
                path: p.clone(),
                kind: PathLockKind::Exact,
            })
            .collect();
        self.acquire_batch(&requests, timeout, owner_capability)
            .await
    }

    /// Acquire tree locks on multiple paths.
    pub async fn acquire_tree_batch(
        &self,
        paths: &[String],
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<OwnedPathLockLease> {
        let requests: Vec<PathLockRequest> = paths
            .iter()
            .map(|p| PathLockRequest {
                path: p.clone(),
                kind: PathLockKind::Tree,
            })
            .collect();
        self.acquire_batch(&requests, timeout, owner_capability)
            .await
    }

    /// Acquire a mixed batch of exact and tree locks.
    pub async fn acquire_exact_tree_batch(
        &self,
        exact_paths: &[String],
        tree_paths: &[String],
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<OwnedPathLockLease> {
        let mut requests: Vec<PathLockRequest> = exact_paths
            .iter()
            .map(|p| PathLockRequest {
                path: p.clone(),
                kind: PathLockKind::Exact,
            })
            .collect();
        requests.extend(tree_paths.iter().map(|p| PathLockRequest {
            path: p.clone(),
            kind: PathLockKind::Tree,
        }));
        self.acquire_batch(&requests, timeout, owner_capability)
            .await
    }

    /// Acquire a batch of locks with all-or-nothing semantics.
    ///
    /// Requests are sorted deterministically by `(len(path), path)` to avoid deadlocks.
    pub async fn acquire_batch(
        &self,
        requests: &[PathLockRequest],
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
    ) -> PathLockResult<OwnedPathLockLease> {
        self.acquire_batch_for_owner(requests, timeout, owner_capability, None, None)
            .await
    }

    /// Explicit recovery after the caller validates durable owner and coverage.
    /// Always acquire a fresh holder; no local ownership capability is reused.
    pub async fn reacquire_batch(
        &self,
        requests: &[PathLockRequest],
        owner_id: &str,
        timeout: Duration,
    ) -> PathLockResult<OwnedPathLockLease> {
        if !super::codec::LockTokenCodec::valid_id(owner_id) {
            return Err(PathLockError::InvalidRequest(
                "invalid recovery owner_id".into(),
            ));
        }
        self.acquire_batch_for_owner(requests, timeout, None, Some(owner_id), None)
            .await
    }

    pub(super) async fn acquire_batch_for_owner(
        &self,
        requests: &[PathLockRequest],
        timeout: Duration,
        owner_capability: Option<(&str, &str)>,
        recovered_owner: Option<&str>,
        source: Option<&str>,
    ) -> PathLockResult<OwnedPathLockLease> {
        if requests.is_empty() {
            return Err(PathLockError::InvalidRequest(
                "lock request batch must not be empty".to_string(),
            ));
        }
        let sorted = Self::normalize_requests(requests)?;

        let owner = match recovered_owner {
            Some(owner) => self.lease_registry.resolve_or_create_owner(owner),
            None => self.resolve_owner_state(owner_capability)?,
        };
        let owner_id = owner.owner_id.clone();
        let holder_id = Self::new_owner_id();
        debug!(owner_id = %owner_id, requests = ?requests, normalized_requests = ?sorted, timeout_ms = timeout.as_millis() as u64, "pathlock acquire batch start");

        let start = Instant::now();
        let account_metrics = self.current_account_metrics();
        let mut waiting = WaitingCountGuard {
            account: account_metrics.clone(),
            entered: false,
        };
        let mut retry_attempt: u32 = 0;
        let mut first_attempt = true;
        let mut conflicting_owner = None;

        let result = loop {
            let (mut owner_registry, locked_immediately) = match owner.registry.try_lock() {
                Ok(owner_registry) => (owner_registry, true),
                Err(_) => {
                    conflicting_owner = None;
                    if !waiting.entered {
                        debug!(owner_id = %owner_id, requests = ?sorted, timeout_ms = timeout.as_millis() as u64, "pathlock acquire batch waiting for owner state");
                        waiting.enter();
                    }
                    let remaining = timeout.saturating_sub(start.elapsed());
                    if remaining.is_zero() {
                        break Err(PathLockError::Timeout {
                            elapsed_ms: start.elapsed().as_millis() as u64,
                            conflicting_owner,
                        });
                    }
                    match tokio::time::timeout(remaining, owner.registry.lock()).await {
                        Ok(owner_registry) => (owner_registry, false),
                        Err(_) => {
                            break Err(PathLockError::Timeout {
                                elapsed_ms: start.elapsed().as_millis() as u64,
                                conflicting_owner,
                            });
                        }
                    }
                }
            };

            if (!first_attempt || !locked_immediately) && start.elapsed() >= timeout {
                drop(owner_registry);
                break Err(PathLockError::Timeout {
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    conflicting_owner,
                });
            }
            owner_registry.invalidate_expired(Instant::now(), Self::lease_validity(&self.config));
            if source
                .and_then(|source| owner_registry.entries.get(source))
                .is_some_and(|entry| entry.abandoned)
            {
                break Err(PathLockError::InvalidRequest("pathlock handoff was abandoned".into()));
            }
            if let Some((lease_ref, ownership_ref)) = owner_capability {
                if !owner_registry.capability_matches(lease_ref, ownership_ref) {
                    break Err(PathLockError::InvalidRequest(format!(
                        "owned lease capability does not match ref '{lease_ref}'"
                    )));
                }
            }
            first_attempt = false;
            let confirmed_at = Instant::now();
            let acquired_lock_paths = match self
                .try_acquire_batch_once(&sorted, &owner_id, &holder_id, source)
                .await
            {
                Ok(acquired) => acquired,
                Err(err) => {
                    drop(owner_registry);
                    if !Self::is_retryable_error(&err) {
                        break Err(err);
                    }

                    if !waiting.entered {
                        debug!(owner_id = %owner_id, requests = ?sorted, timeout_ms = timeout.as_millis() as u64, error = %err, "pathlock acquire batch entered wait state");
                        waiting.enter();
                    }
                    if let PathLockError::Conflict {
                        lock_path,
                        owner,
                        kind,
                    } = err
                    {
                        let conflict = PathLockConflict {
                            lock_path,
                            conflicting_owner: owner.clone(),
                            conflicting_kind: kind,
                        };
                        account_metrics.record_conflict(conflict, &self.conflict_sequence);
                        conflicting_owner = Some(owner);
                    } else {
                        conflicting_owner = None;
                    }

                    if start.elapsed() >= timeout {
                        break Err(PathLockError::Timeout {
                            elapsed_ms: start.elapsed().as_millis() as u64,
                            conflicting_owner,
                        });
                    }

                    let remaining = timeout.saturating_sub(start.elapsed());
                    tokio::time::sleep(Self::retry_delay(retry_attempt, remaining)).await;
                    retry_attempt = retry_attempt.saturating_add(1);
                    continue;
                }
            };

            owner_registry.invalidate_expired(Instant::now(), Self::lease_validity(&self.config));
            let source_invalid = owner_capability.is_some_and(|(lease_ref, ownership_ref)| {
                !owner_registry.capability_matches(lease_ref, ownership_ref)
            });
            if source_invalid || confirmed_at.elapsed() >= Self::lease_validity(&self.config) {
                let error = PathLockError::InvalidRequest(
                    "pathlock lease expired during acquisition".to_string(),
                );
                let rollback = self
                    .rollback_holders(&acquired_lock_paths, &owner_id, &holder_id, source)
                    .await;
                break match rollback {
                    Ok(()) => Err(error),
                    Err(rollback_error) => Err(Self::rollback_error(error, rollback_error)),
                };
            }
            let lease = PathLockLease {
                lease_ref: holder_id.clone(),
                owner_id: owner_id.clone(),
                lock_paths: acquired_lock_paths
                    .iter()
                    .map(|acquisition| acquisition.handle.clone())
                    .collect(),
                covered_paths: sorted.clone(),
            };
            let ownership_ref = Self::new_owner_id();
            let lock_kinds: Vec<_> = sorted.iter().map(|request| request.kind).collect();
            if let Err(error) = owner_registry.insert(
                &owner_id,
                lease.clone(),
                ownership_ref.clone(),
                &lock_kinds,
                confirmed_at,
            ) {
                let rollback = self
                    .rollback_holders(&acquired_lock_paths, &owner_id, &holder_id, source)
                    .await;
                break match rollback {
                    Ok(()) => Err(error),
                    Err(rollback_error) => Err(Self::rollback_error(error, rollback_error)),
                };
            }
            if let Err(error) = self
                .lease_registry
                .publish(lease.lease_ref.clone(), owner.clone())
            {
                owner_registry.rollback_insert(&lease.lease_ref);
                let rollback = self
                    .rollback_holders(&acquired_lock_paths, &owner_id, &holder_id, source)
                    .await;
                break match rollback {
                    Ok(()) => Err(error),
                    Err(rollback_error) => Err(Self::rollback_error(error, rollback_error)),
                };
            }

            if let Some(source) = source.filter(|s| owner_registry.entries.contains_key(*s)) {
                self.lease_registry.unpublish(source, &owner)?;
                owner_registry.rollback_insert(source);
            }
            break Ok(OwnedPathLockLease {
                lease,
                ownership_ref,
            });
        };

        match result {
            Ok(owned) => {
                let elapsed_ns = u64::try_from(start.elapsed().as_nanos()).unwrap_or(u64::MAX);
                {
                    let mut counters = account_metrics.counters();
                    counters.wait_duration_ns =
                        counters.wait_duration_ns.saturating_add(elapsed_ns);
                }
                if waiting.entered {
                    debug!(lease_ref = %owned.lease.lease_ref, owner_id = %owned.lease.owner_id, lock_paths = ?owned.lease.lock_paths, covered_paths = ?owned.lease.covered_paths, wait_ms = start.elapsed().as_millis() as u64, "pathlock acquire batch succeeded after waiting");
                }
                Ok(owned)
            }
            Err(error) => Err(error),
        }
    }

    /// Run one provider-owned atomic acquire attempt.
    async fn try_acquire_batch_once(
        &self,
        requests: &[PathLockRequest],
        owner_id: &str,
        holder_id: &str,
        source: Option<&str>,
    ) -> PathLockResult<Vec<AtomicAcquisition>> {
        let now_ns = Self::now_ns();
        let result = self
            .provider
            .try_acquire_holders_atomic(
                requests,
                owner_id,
                holder_id,
                now_ns,
                now_ns.saturating_sub(self.lock_expire_ns()),
                source,
            )
            .await?;
        if result.stale_tokens_removed != 0 {
            self.current_account_metrics()
                .counters()
                .stale_tokens_removed += result.stale_tokens_removed;
        }
        Ok(result.acquisitions)
    }

    /// Remove the new holder and restore a replaced handoff source, so a failed
    /// adoption leaves the producer's parked lease renewable.
    async fn rollback_holders(
        &self,
        acquired: &[AtomicAcquisition],
        owner: &str,
        holder: &str,
        source: Option<&str>,
    ) -> PathLockResult<()> {
        let mut first_error = None;
        for item in acquired.iter().rev() {
            let restored = match (&item.change, source) {
                (AcquisitionChange::Upgraded { previous, .. }, Some(source))
                    if previous.owner_id == owner =>
                {
                    previous.holders.iter().find(|h| h.id == source).cloned()
                }
                _ => None,
            };
            let result = match restored {
                Some(restored) => {
                    self.provider
                        .replace_holder(
                            &item.handle,
                            owner,
                            holder,
                            restored,
                            Self::now_ns().saturating_sub(self.lock_expire_ns()),
                        )
                        .await
                }
                None => self
                    .provider
                    .mutate_holder(&item.handle, owner, holder, Self::now_ns(), 0, true)
                    .await
                    .map(|_| ()),
            };
            if let Err(error) = result {
                first_error.get_or_insert(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }

}
