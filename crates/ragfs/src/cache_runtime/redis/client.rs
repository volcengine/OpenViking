use super::config::{parse_endpoint, RedisDeploymentMode};
use super::RedisProviderConfig;
use crate::cache_runtime::{
    CacheError, CacheResult, Expiration, ListDirection, ListInsertPosition, ListInsertRequest,
    ListMoveRequest, ScoredMember, ScoreRange, ScriptValue, SetCondition, SetOptions, SetResult,
    ZAddCondition, ZAddOptions,
};
use bytes::Bytes;
use fred::error::{Error as FredError, ErrorKind};
use fred::interfaces::{HashesInterface, SortedSetsInterface};
use fred::prelude::*;
use fred::types::sorted_sets::{Ordering as FredZAddOrdering, ZRange, ZRangeKind};
use fred::types::scan::Scanner;
use fred::types::{
    config::{
        ClusterDiscoveryPolicy, Server, TlsConfig, TlsConnector, TlsHostMapping, UnresponsiveConfig,
    },
    lists::{LMoveDirection, ListLocation},
    ConnectHandle, CustomCommand, Expiration as FredExpiration, Map, SetOptions as FredSetOptions,
    Value,
};
use futures::{Future, StreamExt};
use std::collections::HashMap;
use std::env;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::{Mutex, RwLock, Semaphore};

pub(super) struct RedisClient {
    client: Client,
    connection_task: Mutex<Option<ConnectHandle>>,
    scripts: RwLock<HashMap<String, String>>,
    concurrency: Arc<Semaphore>,
    concurrency_limit: u32,
    command_timeout: Duration,
    deployment_mode: RedisDeploymentMode,
    closed: AtomicBool,
}

impl RedisClient {
    pub(super) async fn connect(config: &RedisProviderConfig) -> CacheResult<Self> {
        config.validate()?;
        let deployment_mode = config.deployment_mode()?;
        let fred_config = fred_config(config, deployment_mode)?;
        let mut builder = Builder::from_config(fred_config);
        builder
            .with_connection_config(|connection| {
                connection.connection_timeout = Duration::from_millis(config.connect_timeout_ms);
                connection.internal_command_timeout =
                    Duration::from_millis(config.command_timeout_ms);
                connection.unresponsive = UnresponsiveConfig {
                    max_timeout: Some(Duration::from_millis(config.command_timeout_ms)),
                    interval: Duration::from_millis((config.command_timeout_ms / 4).clamp(2, 500)),
                };
                connection.max_command_attempts = 1;
                // Keep fred's default unbounded router channel (0) while enforcing caller
                // backpressure via `self.concurrency` (`pool_size`), so internal control
                // messages such as `RouterCommand::Reconnect` cannot hit `TrySendError::Full`
                // and exit the router loop when `pool_size` commands are queued on disconnect.
                connection.max_command_buffer_len = 0;
            })
            .with_performance_config(|performance| {
                performance.default_command_timeout =
                    Duration::from_millis(config.command_timeout_ms);
            })
            .set_policy(ReconnectPolicy::new_exponential(0, 100, 30_000, 2));
        let client = builder
            .build()
            .map_err(|error| map_fred_error("build", error))?;
        let connect_timeout = Duration::from_millis(config.connect_timeout_ms);
        let connection_task = client.connect();
        match tokio::time::timeout(connect_timeout, client.wait_for_connect()).await {
            Ok(Ok(())) => {}
            Ok(Err(error)) => {
                let _ = terminate_connection_task(&client, connection_task, connect_timeout).await;
                return Err(map_fred_error("connect", error));
            }
            Err(_) => {
                let _ = terminate_connection_task(&client, connection_task, connect_timeout).await;
                return Err(CacheError::Timeout(format!(
                    "Redis connect exceeded {} ms",
                    config.connect_timeout_ms
                )));
            }
        }
        let concurrency_limit = u32::try_from(config.pool_size).map_err(|_| {
            CacheError::InvalidArgument("Redis pool_size exceeds the supported limit".into())
        })?;
        let result = Self {
            client,
            connection_task: Mutex::new(Some(connection_task)),
            scripts: RwLock::new(HashMap::new()),
            concurrency: Arc::new(Semaphore::new(config.pool_size)),
            concurrency_limit,
            command_timeout: Duration::from_millis(config.command_timeout_ms),
            deployment_mode,
            closed: AtomicBool::new(false),
        };
        if let Err(error) = result.health_check().await {
            let _ = result.close().await;
            return Err(error);
        }
        Ok(result)
    }

    async fn execute<T, F>(&self, operation: &'static str, future: F) -> CacheResult<T>
    where
        T: Send,
        F: Future<Output = Result<T, FredError>> + Send,
    {
        if self.closed.load(Ordering::Acquire) {
            return Err(CacheError::Closed);
        }
        let work = async {
            let _permit = Arc::clone(&self.concurrency)
                .acquire_owned()
                .await
                .map_err(|_| CacheError::Closed)?;
            future
                .await
                .map_err(|error| map_fred_error(operation, error))
        };
        run_with_command_timeout(operation, self.command_timeout, work).await
    }

    pub(super) async fn health_check(&self) -> CacheResult<()> {
        let _: String = self
            .execute("PING", self.client.ping::<String>(None))
            .await?;
        Ok(())
    }

    pub(super) async fn get(&self, key: &str) -> CacheResult<Option<Bytes>> {
        self.execute("GET", self.client.get(key)).await
    }

    pub(super) async fn set(
        &self,
        key: &str,
        value: Bytes,
        options: SetOptions,
        default_ttl: Option<Duration>,
    ) -> CacheResult<SetResult> {
        if options.keep_ttl && options.expiration.is_some() {
            return Err(CacheError::InvalidArgument(
                "Redis SET cannot combine expiration with keep_ttl".into(),
            ));
        }
        let expiration = fred_expiration(options, default_ttl)?;
        let condition = match options.condition {
            SetCondition::None => None,
            SetCondition::Nx => Some(FredSetOptions::NX),
            SetCondition::Xx => Some(FredSetOptions::XX),
        };
        let response: Option<String> = self
            .execute(
                "SET",
                self.client.set(key, value, expiration, condition, false),
            )
            .await?;
        Ok(if response.is_some() {
            SetResult::Applied
        } else {
            SetResult::ConditionNotMet
        })
    }

    pub(super) async fn del(&self, keys: &[String]) -> CacheResult<u64> {
        if keys.is_empty() {
            return Ok(0);
        }
        self.execute("DEL", self.client.del(keys.to_vec())).await
    }

    pub(super) async fn unlink(&self, keys: &[String]) -> CacheResult<u64> {
        if keys.is_empty() {
            return Ok(0);
        }
        self.execute("UNLINK", self.client.unlink(keys.to_vec()))
            .await
    }

    pub(super) async fn mget(&self, keys: &[String]) -> CacheResult<Vec<Option<Bytes>>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        if self.deployment_mode == RedisDeploymentMode::Cluster && !keys_share_slot(keys) {
            let mut values = Vec::with_capacity(keys.len());
            for key in keys {
                values.push(self.get(key).await?);
            }
            return Ok(values);
        }
        self.execute("MGET", self.client.mget(keys.to_vec())).await
    }

    pub(super) async fn mset(
        &self,
        entries: Vec<(String, Bytes)>,
        default_ttl: Option<Duration>,
    ) -> CacheResult<()> {
        if entries.is_empty() {
            return Ok(());
        }
        let keys = entries
            .iter()
            .map(|(key, _)| key.clone())
            .collect::<Vec<_>>();
        self.require_same_slot(&keys, "MSET")?;
        if let Some(default_ttl) = default_ttl {
            let expiration = duration_to_expiration(default_ttl)?;
            let pipeline = self.client.pipeline();
            for (key, value) in entries {
                let _: () = pipeline
                    .set(key, value, Some(expiration.clone()), None, false)
                    .await
                    .map_err(|error| map_fred_error("MSET pipeline", error))?;
            }
            let _: () = self.execute("MSET pipeline", pipeline.all()).await?;
        } else {
            let values = entries.into_iter().collect::<Map>();
            self.execute("MSET", self.client.mset(values)).await?;
        }
        Ok(())
    }

    pub(super) async fn incr_by(&self, key: &str, delta: i64) -> CacheResult<i64> {
        self.execute("INCRBY", self.client.incr_by(key, delta))
            .await
    }

    pub(super) async fn expire(&self, key: &str, duration: Duration) -> CacheResult<bool> {
        let millis = i64::try_from(duration.as_millis())
            .map_err(|_| CacheError::InvalidArgument("Redis TTL is too large".into()))?;
        if millis <= 0 {
            return Err(CacheError::InvalidArgument(
                "Redis TTL must be greater than zero".into(),
            ));
        }
        self.execute("PEXPIRE", self.client.pexpire(key, millis, None))
            .await
    }

    pub(super) async fn hget(&self, key: &str, field: &str) -> CacheResult<Option<Bytes>> {
        self.execute("HGET", self.client.hget(key, field)).await
    }

    /// Read all hash fields through the shared Redis command guard.
    pub(super) async fn hgetall(&self, key: &str) -> CacheResult<HashMap<String, Bytes>> {
        self.execute("HGETALL", self.client.hgetall(key)).await
    }

    /// Store hash fields through the shared Redis command guard.
    pub(super) async fn hset(
        &self,
        key: &str,
        values: HashMap<String, Bytes>,
    ) -> CacheResult<u64> {
        if values.is_empty() {
            return Ok(0);
        }
        let values = values.into_iter().collect::<Map>();
        self.execute("HSET", self.client.hset(key, values)).await
    }

    /// Store only missing hash fields through the shared Redis command guard.
    pub(super) async fn hsetnx(
        &self,
        key: &str,
        values: HashMap<String, Bytes>,
    ) -> CacheResult<u64> {
        let mut added = 0;
        for (field, value) in values {
            let applied: bool =
                self.execute("HSETNX", self.client.hsetnx(key, field, value))
                    .await?;
            added += u64::from(applied);
        }
        Ok(added)
    }

    pub(super) async fn sismember(&self, key: &str, member: &[u8]) -> CacheResult<bool> {
        self.execute("SISMEMBER", self.client.sismember(key, member))
            .await
    }

    pub(super) async fn smembers(&self, key: &str) -> CacheResult<Vec<Bytes>> {
        self.execute("SMEMBERS", self.client.smembers(key)).await
    }

    pub(super) async fn scard(&self, key: &str) -> CacheResult<u64> {
        self.execute("SCARD", self.client.scard(key)).await
    }

    /// Add sorted-set members through the shared Redis command guard.
    pub(super) async fn zadd(
        &self,
        key: &str,
        entries: Vec<ScoredMember>,
    ) -> CacheResult<u64> {
        if entries.iter().any(|entry| entry.score.is_nan()) {
            return Err(CacheError::InvalidArgument(
                "sorted-set score cannot be NaN".into(),
            ));
        }
        if entries.is_empty() {
            return Ok(0);
        }
        let values = entries
            .into_iter()
            .map(|entry| (entry.score, entry.member))
            .collect::<Vec<_>>();
        self.execute(
            "ZADD",
            self.client
                .zadd(key, None, None, false, false, values),
        )
        .await
    }

    /// Add sorted-set members with one Redis existence or score condition.
    pub(super) async fn zadd_with_options(
        &self,
        key: &str,
        entries: Vec<ScoredMember>,
        options: ZAddOptions,
    ) -> CacheResult<u64> {
        if entries.iter().any(|entry| entry.score.is_nan()) {
            return Err(CacheError::InvalidArgument(
                "sorted-set score cannot be NaN".into(),
            ));
        }
        if entries.is_empty() {
            return Ok(0);
        }
        let (set_options, ordering) = match options.condition {
            ZAddCondition::None => (None, None),
            ZAddCondition::Nx => (Some(FredSetOptions::NX), None),
            ZAddCondition::Gt => (None, Some(FredZAddOrdering::GreaterThan)),
        };
        let values = entries
            .into_iter()
            .map(|entry| (entry.score, entry.member))
            .collect::<Vec<_>>();
        self.execute(
            "ZADD",
            self.client
                .zadd(key, set_options, ordering, false, false, values),
        )
        .await
    }

    /// Read multiple sorted-set scores through the shared Redis command guard.
    pub(super) async fn zmscore(
        &self,
        key: &str,
        members: &[String],
    ) -> CacheResult<Vec<Option<f64>>> {
        if members.is_empty() {
            return Ok(Vec::new());
        }
        self.execute("ZMSCORE", self.client.zmscore(key, members.to_vec()))
            .await
    }

    pub(super) async fn zscan_match(
        &self,
        key: &str,
        pattern: &str,
        count: u32,
    ) -> CacheResult<Vec<String>> {
        if self.closed.load(Ordering::Acquire) {
            return Err(CacheError::Closed);
        }
        let _permit = Arc::clone(&self.concurrency)
            .acquire_owned()
            .await
            .map_err(|_| CacheError::Closed)?;
        let work = async {
            let stream = self.client.zscan(key, pattern, Some(count.max(1)));
            futures::pin_mut!(stream);
            let mut members = Vec::new();
            while let Some(page) = stream.next().await {
                let mut page = page.map_err(|error| map_fred_error("ZSCAN", error))?;
                if let Some(results) = page.take_results() {
                    for (member, _) in results {
                        members.push(redis_value_to_string(member, "ZSCAN")?);
                    }
                }
            }
            Ok(members)
        };
        run_with_command_timeout("ZSCAN", self.command_timeout, work).await
    }

    /// Return scored sorted-set members within one score range.
    pub(super) async fn zrangebyscore(
        &self,
        key: &str,
        range: ScoreRange,
    ) -> CacheResult<Vec<ScoredMember>> {
        if range.min.is_nan() || range.max.is_nan() {
            return Err(CacheError::InvalidArgument(
                "sorted-set score range cannot be NaN".into(),
            ));
        }
        if range.limit == 0 {
            return Ok(Vec::new());
        }
        let offset = i64::try_from(range.offset)
            .map_err(|_| CacheError::InvalidArgument("sorted-set offset is too large".into()))?;
        let count = i64::from(range.limit);
        let values: Vec<(String, f64)> = self
            .execute(
            "ZRANGEBYSCORE",
            self.client
                .zrangebyscore(
                    key,
                    fred_score_range(range.min, range.min_exclusive)?,
                    fred_score_range(range.max, range.max_exclusive)?,
                    true,
                    Some((offset, count)),
                ),
            )
            .await?;
        Ok(values
            .into_iter()
            .map(|(member, score)| ScoredMember { member, score })
            .collect())
    }

    /// Return the sorted-set member count through the shared Redis command guard.
    pub(super) async fn zcard(&self, key: &str) -> CacheResult<u64> {
        self.execute("ZCARD", self.client.zcard(key)).await
    }

    /// Return Redis server time from the primary selected by `key`'s cluster slot.
    pub(super) async fn server_time_for_key(&self, key: &str) -> CacheResult<u64> {
        let time: Vec<u64> = self
            .execute(
                "TIME",
                self.client
                    .custom(CustomCommand::new_static("TIME", key, false), Vec::<String>::new()),
            )
            .await?;
        let [seconds, microseconds]: [u64; 2] = time.try_into().map_err(|_| {
            CacheError::InvalidData("Redis TIME returned an unexpected response".into())
        })?;
        seconds
            .checked_mul(1_000)
            .and_then(|milliseconds| milliseconds.checked_add(microseconds / 1_000))
            .ok_or_else(|| CacheError::InvalidData("Redis TIME exceeds Unix millisecond range".into()))
    }

    pub(super) async fn zrem(&self, key: &str, members: &[String]) -> CacheResult<u64> {
        if members.is_empty() {
            return Ok(0);
        }
        self.execute("ZREM", self.client.zrem(key, members.to_vec()))
            .await
    }

    pub(super) async fn lpush(&self, key: &str, values: Vec<Bytes>) -> CacheResult<u64> {
        if values.is_empty() {
            return Err(CacheError::InvalidArgument(
                "Redis LPUSH requires at least one value".into(),
            ));
        }
        self.execute("LPUSH", self.client.lpush(key, values)).await
    }

    pub(super) async fn rpush(&self, key: &str, values: Vec<Bytes>) -> CacheResult<u64> {
        if values.is_empty() {
            return Err(CacheError::InvalidArgument(
                "Redis RPUSH requires at least one value".into(),
            ));
        }
        self.execute("RPUSH", self.client.rpush(key, values)).await
    }

    pub(super) async fn lpop(&self, key: &str, count: Option<u64>) -> CacheResult<Vec<Bytes>> {
        if let Some(count) = count {
            let count = usize::try_from(count)
                .map_err(|_| CacheError::InvalidArgument("Redis LPOP count is too large".into()))?;
            self.execute("LPOP", self.client.lpop(key, Some(count)))
                .await
        } else {
            let value: Option<Bytes> = self.execute("LPOP", self.client.lpop(key, None)).await?;
            Ok(value.into_iter().collect())
        }
    }

    pub(super) async fn rpop(&self, key: &str, count: Option<u64>) -> CacheResult<Vec<Bytes>> {
        if let Some(count) = count {
            let count = usize::try_from(count)
                .map_err(|_| CacheError::InvalidArgument("Redis RPOP count is too large".into()))?;
            self.execute("RPOP", self.client.rpop(key, Some(count)))
                .await
        } else {
            let value: Option<Bytes> = self.execute("RPOP", self.client.rpop(key, None)).await?;
            Ok(value.into_iter().collect())
        }
    }

    pub(super) async fn llen(&self, key: &str) -> CacheResult<u64> {
        self.execute("LLEN", self.client.llen(key)).await
    }

    pub(super) async fn lrange(&self, key: &str, start: i64, stop: i64) -> CacheResult<Vec<Bytes>> {
        self.execute("LRANGE", self.client.lrange(key, start, stop))
            .await
    }

    pub(super) async fn lindex(&self, key: &str, index: i64) -> CacheResult<Option<Bytes>> {
        self.execute("LINDEX", self.client.lindex(key, index)).await
    }

    pub(super) async fn lset(&self, key: &str, index: i64, value: Bytes) -> CacheResult<()> {
        self.execute("LSET", self.client.lset(key, index, value))
            .await
    }

    pub(super) async fn ltrim(&self, key: &str, start: i64, stop: i64) -> CacheResult<()> {
        self.execute("LTRIM", self.client.ltrim(key, start, stop))
            .await
    }

    pub(super) async fn lrem(&self, key: &str, count: i64, value: Bytes) -> CacheResult<u64> {
        self.execute("LREM", self.client.lrem(key, count, value))
            .await
    }

    pub(super) async fn linsert(&self, request: ListInsertRequest) -> CacheResult<i64> {
        let position = match request.position {
            ListInsertPosition::Before => ListLocation::Before,
            ListInsertPosition::After => ListLocation::After,
        };
        self.execute(
            "LINSERT",
            self.client
                .linsert(request.key, position, request.pivot, request.value),
        )
        .await
    }

    pub(super) async fn lmove(&self, request: ListMoveRequest) -> CacheResult<Option<Bytes>> {
        self.require_same_slot(
            &[request.source.clone(), request.destination.clone()],
            "LMOVE",
        )?;
        self.execute(
            "LMOVE",
            self.client.lmove(
                request.source,
                request.destination,
                list_direction(request.source_direction),
                list_direction(request.destination_direction),
            ),
        )
        .await
    }

    pub(super) async fn execute_script(
        &self,
        script_id: &str,
        lua: String,
        keys: Vec<String>,
        args: Vec<Bytes>,
    ) -> CacheResult<ScriptValue> {
        self.require_same_slot(&keys, "EVALSHA")?;
        let cached_sha = {
            let scripts = self.scripts.read().await;
            scripts.get(script_id).cloned()
        };
        let sha = match cached_sha {
            Some(sha) => sha,
            None => self.load_script(script_id, lua.clone()).await?,
        };
        match self.evalsha(&sha, keys.clone(), args.clone()).await {
            Err(CacheError::NoScript(_)) => {
                let sha = self.load_script(script_id, lua).await?;
                self.evalsha(&sha, keys, args).await
            }
            result => result,
        }
    }

    async fn load_script(&self, script_id: &str, lua: String) -> CacheResult<String> {
        let sha: String = if self.deployment_mode == RedisDeploymentMode::Cluster {
            self.execute("SCRIPT LOAD", self.client.script_load_cluster(lua))
                .await?
        } else {
            self.execute("SCRIPT LOAD", self.client.script_load(lua))
                .await?
        };
        self.scripts
            .write()
            .await
            .insert(script_id.to_string(), sha.clone());
        Ok(sha)
    }

    async fn evalsha(
        &self,
        sha: &str,
        keys: Vec<String>,
        args: Vec<Bytes>,
    ) -> CacheResult<ScriptValue> {
        let value: Value = self
            .execute("EVALSHA", self.client.evalsha(sha, keys, args))
            .await?;
        fred_value_to_script_value(value)
    }

    pub(super) async fn close(&self) -> CacheResult<()> {
        if self.closed.swap(true, Ordering::AcqRel) {
            return Ok(());
        }
        let permits = Arc::clone(&self.concurrency)
            .acquire_many_owned(self.concurrency_limit)
            .await
            .map_err(|_| CacheError::Closed)?;
        let task = self.connection_task.lock().await.take();
        let result = match task {
            Some(task) => terminate_connection_task(&self.client, task, self.command_timeout).await,
            None => Ok(()),
        };
        drop(permits);
        result
    }

    fn require_same_slot(&self, keys: &[String], operation: &str) -> CacheResult<()> {
        if self.deployment_mode == RedisDeploymentMode::Cluster && !keys_share_slot(keys) {
            Err(CacheError::CrossSlot(format!(
                "Redis {operation} keys do not share one cluster slot"
            )))
        } else {
            Ok(())
        }
    }
}

async fn terminate_connection_task(
    client: &Client,
    task: ConnectHandle,
    timeout_duration: Duration,
) -> CacheResult<()> {
    // Always bound shutdown before aborting the connection task, even if an
    // internal caller supplies a zero duration.
    let timeout_duration = if timeout_duration.is_zero() {
        Duration::from_secs(5)
    } else {
        timeout_duration
    };
    let quit_result = run_with_command_timeout("QUIT", timeout_duration, async {
        client
            .quit()
            .await
            .map_err(|error| map_fred_error("QUIT", error))
    })
    .await;

    task.abort();
    let task_result = match task.await {
        Err(error) if error.is_cancelled() => Ok(()),
        Err(error) => Err(CacheError::Internal(format!("Redis task failed: {error}"))),
        Ok(result) => result.map_err(|error| map_fred_error("connection task", error)),
    };

    quit_result.and(task_result)
}

/// Run one Redis operation with the configured command timeout.
async fn run_with_command_timeout<T, F>(
    operation: &'static str,
    timeout_duration: Duration,
    future: F,
) -> CacheResult<T>
where
    F: Future<Output = CacheResult<T>>,
{
    tokio::time::timeout(timeout_duration, future)
        .await
        .map_err(|_| {
            CacheError::Timeout(format!(
                "Redis {operation} exceeded {} ms",
                timeout_duration.as_millis()
            ))
        })?
}

fn fred_config(
    config: &RedisProviderConfig,
    deployment_mode: RedisDeploymentMode,
) -> CacheResult<Config> {
    let hosts = config
        .endpoints
        .iter()
        .map(|endpoint| parse_endpoint(endpoint).map(|(host, port, _)| Server::new(host, port)))
        .collect::<CacheResult<Vec<_>>>()?;
    let server = match deployment_mode {
        RedisDeploymentMode::Standalone => ServerConfig::Centralized {
            server: hosts[0].clone(),
        },
        RedisDeploymentMode::Cluster => ServerConfig::Clustered {
            hosts,
            policy: ClusterDiscoveryPolicy::ConfigEndpoint,
        },
        RedisDeploymentMode::Sentinel => ServerConfig::Sentinel {
            hosts,
            service_name: config.master_name.clone().expect("validated master_name"),
            username: non_empty(&config.sentinel_username),
            password: resolve_secret(&config.sentinel_password_env, &config.sentinel_password)?,
        },
    };
    let mut result = Config {
        server,
        username: non_empty(&config.username),
        password: resolve_secret(&config.password_env, &config.password)?,
        database: Some(config.db as u8),
        ..Config::default()
    };
    if config.uses_tls()? {
        let mut connector = native_tls::TlsConnector::builder();
        if config.tls_insecure_skip_verify {
            connector.danger_accept_invalid_certs(true);
            connector.danger_accept_invalid_hostnames(true);
        }
        let connector = TlsConnector::try_from(connector)
            .map_err(|error| map_fred_error("TLS configuration", error))?;
        result.tls = Some(TlsConfig {
            connector,
            hostnames: TlsHostMapping::None,
        });
    }
    Ok(result)
}

fn non_empty(value: &str) -> Option<String> {
    (!value.trim().is_empty()).then(|| value.to_string())
}

fn resolve_secret(variable: &str, plaintext: &str) -> CacheResult<Option<String>> {
    if variable.trim().is_empty() {
        return Ok(non_empty(plaintext));
    }
    env::var(variable).map(Some).map_err(|_| {
        CacheError::InvalidArgument(format!(
            "Redis secret environment variable {variable} is not set"
        ))
    })
}

fn fred_expiration(
    options: SetOptions,
    default_ttl: Option<Duration>,
) -> CacheResult<Option<FredExpiration>> {
    if options.keep_ttl {
        return Ok(Some(FredExpiration::KEEPTTL));
    }
    options
        .expiration
        .map(|expiration| match expiration {
            Expiration::After(duration) => duration_to_expiration(duration),
        })
        .transpose()
        .and_then(|expiration| match expiration {
            Some(expiration) => Ok(Some(expiration)),
            None => default_ttl.map(duration_to_expiration).transpose(),
        })
}

fn duration_to_expiration(duration: Duration) -> CacheResult<FredExpiration> {
    let millis = i64::try_from(duration.as_millis())
        .map_err(|_| CacheError::InvalidArgument("Redis TTL is too large".into()))?;
    if millis <= 0 {
        return Err(CacheError::InvalidArgument(
            "Redis TTL must be greater than zero".into(),
        ));
    }
    Ok(FredExpiration::PX(millis))
}

/// Convert one public score boundary to Fred's Redis range representation.
fn fred_score_range(value: f64, exclusive: bool) -> CacheResult<ZRange> {
    let mut range = ZRange::try_from(value)
        .map_err(|error| map_fred_error("ZRANGEBYSCORE", error))?;
    if exclusive {
        range.kind = ZRangeKind::Exclusive;
    }
    Ok(range)
}

fn list_direction(direction: ListDirection) -> LMoveDirection {
    match direction {
        ListDirection::Left => LMoveDirection::Left,
        ListDirection::Right => LMoveDirection::Right,
    }
}

fn keys_share_slot(keys: &[String]) -> bool {
    let Some(first) = keys.first() else {
        return true;
    };
    let slot = fred::util::redis_keyslot(first.as_bytes());
    keys.iter()
        .skip(1)
        .all(|key| fred::util::redis_keyslot(key.as_bytes()) == slot)
}

fn fred_value_to_script_value(value: Value) -> CacheResult<ScriptValue> {
    match value {
        Value::Null => Ok(ScriptValue::Null),
        Value::Integer(value) => Ok(ScriptValue::Integer(value)),
        Value::Bytes(value) => Ok(ScriptValue::Bytes(value.to_vec())),
        Value::String(value) => Ok(ScriptValue::Bytes(value.as_bytes().to_vec())),
        Value::Array(values) => values
            .into_iter()
            .map(fred_value_to_script_value)
            .collect::<CacheResult<Vec<_>>>()
            .map(ScriptValue::Array),
        Value::Boolean(value) => Ok(ScriptValue::Boolean(value)),
        other => Err(CacheError::InvalidData(format!(
            "unsupported Redis script result: {other:?}"
        ))),
    }
}

fn redis_value_to_string(value: Value, operation: &str) -> CacheResult<String> {
    match value {
        Value::String(value) => Ok(value.to_string()),
        Value::Bytes(value) => String::from_utf8(value.to_vec()).map_err(|error| {
            CacheError::InvalidData(format!(
                "Redis {operation} returned non-UTF-8 member: {error}"
            ))
        }),
        other => Err(CacheError::InvalidData(format!(
            "unsupported Redis {operation} member: {other:?}"
        ))),
    }
}

fn map_fred_error(operation: &str, error: FredError) -> CacheError {
    let details = error.details().to_ascii_uppercase();
    if details.contains("NOSCRIPT") {
        return CacheError::NoScript(format!("Redis {operation}: {error}"));
    }
    if details.contains("CROSSSLOT") {
        return CacheError::CrossSlot(format!("Redis {operation}: {error}"));
    }
    if details.contains("READONLY") {
        return CacheError::ReadOnly(format!("Redis {operation}: {error}"));
    }
    if details.contains("NOPERM") {
        return CacheError::PermissionDenied(format!("Redis {operation}: {error}"));
    }
    match error.kind() {
        ErrorKind::Timeout => CacheError::Timeout(format!("Redis {operation}: {error}")),
        ErrorKind::Auth => CacheError::Authentication(format!("Redis {operation}: {error}")),
        ErrorKind::IO | ErrorKind::Routing | ErrorKind::Cluster | ErrorKind::Sentinel => {
            CacheError::Unavailable(format!("Redis {operation}: {error}"))
        }
        ErrorKind::InvalidArgument | ErrorKind::Config | ErrorKind::Url => {
            CacheError::InvalidArgument(format!("Redis {operation}: {error}"))
        }
        ErrorKind::Protocol | ErrorKind::Parse | ErrorKind::NotFound => {
            CacheError::InvalidData(format!("Redis {operation}: {error}"))
        }
        _ => CacheError::Internal(format!("Redis {operation}: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::FutureExt;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::time::timeout;

    /// Read one RESP array command of single-line bulk strings.
    async fn read_resp_command(
        lines: &mut tokio::io::Lines<BufReader<&mut TcpStream>>,
    ) -> Option<Vec<String>> {
        let header = lines.next_line().await.unwrap()?;
        let count = header.strip_prefix('*').unwrap().parse::<usize>().unwrap();
        let mut args = Vec::with_capacity(count);
        for _ in 0..count {
            let length = lines.next_line().await.unwrap().unwrap();
            let arg = lines.next_line().await.unwrap().unwrap();
            assert_eq!(length, format!("${}", arg.len()));
            args.push(arg);
        }
        Some(args)
    }

    #[tokio::test]
    async fn blackholed_command_timeout_forces_reconnect_and_recovers_cleanly() {
        async fn serve(socket: &mut TcpStream, blackhole: bool) {
            let mut lines = BufReader::new(socket).lines();
            while let Some(args) = read_resp_command(&mut lines).await {
                let response: &[u8] = match args[0].as_str() {
                    "PING" => b"+PONG\r\n",
                    "CLIENT" if args.get(1).map(String::as_str) == Some("ID") => b":1\r\n",
                    "INFO" => b"+redis_version:7.0.0\r\n",
                    "CLIENT" | "SELECT" | "QUIT" => b"+OK\r\n",
                    "GET" if blackhole => return,
                    "GET" => b"$2\r\nok\r\n",
                    other => panic!("unexpected command {other}"),
                };
                lines.get_mut().write_all(response).await.unwrap();
                if args[0] == "QUIT" {
                    return;
                }
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = RedisProviderConfig {
            endpoints: vec![format!("redis://{}", listener.local_addr().unwrap())],
            connect_timeout_ms: 200,
            command_timeout_ms: 120,
            ..RedisProviderConfig::default()
        };
        let (accepted, reconnected) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut first, _) = listener.accept().await.unwrap();
            serve(&mut first, true).await;
            let (mut second, _) = listener.accept().await.unwrap();
            accepted.send(()).unwrap();
            serve(&mut second, false).await;
            drop(first);
        });

        let client = RedisClient::connect(&config).await.unwrap();
        assert!(matches!(client.get("k").await, Err(CacheError::Timeout(_))));
        timeout(Duration::from_secs(2), reconnected)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            client.get("k").await.unwrap(),
            Some(Bytes::from_static(b"ok"))
        );

        client.close().await.unwrap();
        timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn disconnect_with_saturated_caller_pool_keeps_router_alive_and_reconnects() {
        async fn serve_connection(
            mut sock: TcpStream,
            mut hold_after_second_ping: Option<tokio::sync::oneshot::Receiver<()>>,
        ) {
            let mut pings = 0usize;
            let mut lines = BufReader::new(&mut sock).lines();
            while let Some(args) = read_resp_command(&mut lines).await {
                let response: &[u8] = match args[0].as_str() {
                    "PING" => {
                        pings += 1;
                        b"+PONG\r\n"
                    }
                    "CLIENT" if args.get(1).map(String::as_str) == Some("ID") => b":1\r\n",
                    "INFO" => b"+redis_version:7.0.0\r\n",
                    "CLIENT" | "SELECT" | "QUIT" => b"+OK\r\n",
                    "GET" => b"$7\r\nrevived\r\n",
                    other => panic!("unexpected command {other}"),
                };
                lines.get_mut().write_all(response).await.unwrap();
                if args[0] == "QUIT" {
                    return;
                }
                if args[0] == "PING" && pings == 2 {
                    let Some(rx) = hold_after_second_ping.take() else {
                        continue;
                    };
                    let _ = rx.await;
                    return;
                }
            }
        }

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let config = RedisProviderConfig {
            endpoints: vec![format!("redis://{}", listener.local_addr().unwrap())],
            pool_size: 2,
            connect_timeout_ms: 300,
            command_timeout_ms: 300,
            ..RedisProviderConfig::default()
        };
        let (close_first_tx, close_first_rx) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (first, _) = listener.accept().await.unwrap();
            serve_connection(first, Some(close_first_rx)).await;
            let (second, _) = listener.accept().await.unwrap();
            serve_connection(second, None).await;
        });

        let client = Arc::new(RedisClient::connect(&config).await.unwrap());
        // On the current-thread runtime, poll `pool_size` (2) GET futures once so both
        // acquire semaphore permits and push `RouterCommand::Command` into fred's
        // `command_tx` before the router task runs, then close the socket so fred's
        // biased `select!` hits EOF while `pool_size` items are still queued in `command_rx`.
        let c1 = Arc::clone(&client);
        let c2 = Arc::clone(&client);
        let mut f1 = Box::pin(async move { c1.get("k1").await });
        let mut f2 = Box::pin(async move { c2.get("k2").await });
        assert!(f1.as_mut().now_or_never().is_none());
        assert!(f2.as_mut().now_or_never().is_none());
        let _ = close_first_tx.send(());

        let _ = timeout(Duration::from_secs(2), async { tokio::join!(f1, f2) })
            .await
            .unwrap();

        let mut recovered = None;
        for _ in 0..15 {
            if let Ok(val) = client.get("k").await {
                recovered = val;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_eq!(recovered, Some(Bytes::from_static(b"revived")));
        client.close().await.unwrap();
        timeout(Duration::from_secs(1), server)
            .await
            .unwrap()
            .unwrap();
    }
}
