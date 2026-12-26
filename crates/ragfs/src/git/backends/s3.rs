//! S3 storage backend for Git objects and refs

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use async_trait::async_trait;
use aws_sdk_s3::config::retry::RetryConfig;
use aws_sdk_s3::config::BehaviorVersion;
use aws_sdk_s3::config::Credentials;
use aws_sdk_s3::config::Region;
use bytes::Bytes;
use futures::{stream, StreamExt, TryStreamExt};
use gix_hash::ObjectId;
use tokio::io::AsyncReadExt;

use crate::git::error::{ObjectStoreError, RefStoreError};
use crate::git::index_store::{
    decode_index, encode_index, CommitIndex, IndexStore, IndexStoreError,
};
use crate::git::object_store::{ObjectMeta, ObjectStore};
use crate::git::ref_store::RefStore;
use crate::git::util::validate_ref_name;

/// CAS (Compare-and-Swap) mode for S3 ref updates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CasMode {
    /// Use S3's native conditional writes with If-Match and ETag.
    /// This requires the S3 backend to support ETag and conditional headers.
    Native,
    /// Use a distributed lock (e.g., Redis) for CAS.
    /// Not yet implemented - placeholder for future.
    #[allow(dead_code)]
    RedisLock,
}

/// S3 configuration for Git storage
#[derive(Debug, Clone)]
pub struct S3Config {
    /// S3 bucket name
    pub bucket: String,
    /// Key prefix for Git storage (e.g. "git/")
    pub prefix: String,
    /// Region (e.g. "us-east-1")
    pub region: String,
    /// Optional endpoint URL (for MinIO, LocalStack, TOS, etc.)
    pub endpoint: Option<String>,
    /// Optional access key ID
    pub access_key_id: Option<String>,
    /// Optional secret access key
    pub secret_access_key: Option<String>,
    /// Whether to use path-style addressing (bucket/key vs bucket.host/key)
    pub use_path_style: bool,
    /// CAS mode for ref updates
    pub cas_mode: CasMode,
}

impl Default for S3Config {
    fn default() -> Self {
        Self {
            bucket: String::new(),
            prefix: String::new(),
            region: "us-east-1".to_string(),
            endpoint: None,
            access_key_id: None,
            secret_access_key: None,
            use_path_style: true,
            cas_mode: CasMode::Native,
        }
    }
}

/// S3-based object store implementation
pub struct S3ObjectStore {
    client: Arc<aws_sdk_s3::Client>,
    bucket: String,
    prefix: String,
}

impl S3ObjectStore {
    /// Create a new S3ObjectStore from an existing S3 client
    pub fn new(client: Arc<aws_sdk_s3::Client>, bucket: String, prefix: String) -> Self {
        Self {
            client,
            bucket,
            prefix,
        }
    }

    /// Create a new S3ObjectStore from configuration
    pub async fn from_config(config: S3Config) -> Result<Self, ObjectStoreError> {
        // Bare Config::builder() does not enable retries; attach the SDK standard
        // strategy so transient DispatchFailure / 5xx / SlowDown are retried.
        let mut s3_config_builder = aws_sdk_s3::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new(config.region))
            .force_path_style(config.use_path_style)
            .retry_config(RetryConfig::standard());

        // Set endpoint if provided (MinIO, LocalStack, TOS)
        if let Some(ep) = config.endpoint {
            s3_config_builder = s3_config_builder.endpoint_url(ep);
        }

        // Set credentials if provided, otherwise SDK uses default chain
        if let (Some(ak), Some(sk)) = (config.access_key_id, config.secret_access_key) {
            let creds = Credentials::new(ak, sk, None, None, "ragfs-git");
            s3_config_builder = s3_config_builder.credentials_provider(creds);
        }

        let s3_config = s3_config_builder.build();
        let client = Arc::new(aws_sdk_s3::Client::from_conf(s3_config));

        Ok(Self::new(client, config.bucket, config.prefix))
    }

    /// Only a successful probe with no versioning status permits physical GC.
    pub async fn allows_snapshot_gc(&self) -> bool {
        use aws_sdk_s3::error::ProvideErrorMetadata;

        match self
            .client
            .get_bucket_versioning()
            .bucket(&self.bucket)
            .send()
            .await
        {
            Ok(result) => match result.status() {
                None => true,
                Some(status) => {
                    tracing::warn!("S3 bucket {} has versioning status {}; physical snapshot GC disabled",
                        self.bucket, status.as_str());
                    false
                }
            },
            Err(error) => {
                let response = error.raw_response();
                let service = error.as_service_error();
                tracing::warn!(
                    "GetBucketVersioning failed for bucket {}. Physical snapshot GC disabled. \
                     Check s3:GetBucketVersioning permission and connectivity, then restart to retry. \
                     HTTP status={:?}, request_id={}, code={}, message={}, cause={error}: {:?}",
                    self.bucket, response.map(|r| r.status().as_u16()),
                    response.and_then(|r| r.headers().get("x-amz-request-id")).unwrap_or("-"),
                    service.and_then(|e| e.code()).unwrap_or("-"),
                    service.and_then(|e| e.message()).unwrap_or("-"),
                    std::error::Error::source(&error).map(ToString::to_string),
                );
                false
            }
        }
    }

    async fn head_object(
        &self,
        key: &str,
    ) -> Result<Option<aws_sdk_s3::operation::head_object::HeadObjectOutput>, ObjectStoreError>
    {
        match self
            .client
            .head_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await
        {
            Ok(meta) => Ok(Some(meta)),
            Err(err)
                if err
                    .raw_response()
                    .is_some_and(|r| r.status().as_u16() == 404) =>
            {
                Ok(None)
            }
            Err(err) => Err(s3_error(err)),
        }
    }

    // CopyObject preserves a content ETag. A conditional delete alone cannot
    // distinguish a freshened object from the stale version seen during LIST.
    // Serialize these two short operations across services using native S3 CAS.
    // The lease key lives outside objects/ and refs/. An abandoned lease expires.
    async fn acquire_sweep_lease(
        &self,
        account: &str,
    ) -> Result<(String, String, Instant), ObjectStoreError> {
        let key = build_ref_key(&self.prefix, account, "locks/sweep");
        let nonce = uuid::Uuid::new_v4().to_string();
        let mut etag = None;
        let mut observed: Option<(String, Instant)> = None;
        let start = Instant::now();
        loop {
            let acquired = Instant::now();
            let request = self
                .client
                .put_object()
                .bucket(&self.bucket)
                .key(&key)
                .body(nonce.as_bytes().to_vec().into());
            let request = match etag.take() {
                Some(tag) => request.if_match(tag),
                None => request.if_none_match("*"),
            };
            match request.send().await {
                Ok(resp) => {
                    return Ok((
                        key,
                        resp.e_tag
                            .ok_or_else(|| s3_error("sweep lease missing ETag"))?,
                        acquired,
                    ))
                }
                Err(err)
                    if err
                        .raw_response()
                        .is_some_and(|r| matches!(r.status().as_u16(), 409 | 412)) =>
                {
                    ()
                }
                Err(err) => return Err(s3_error(err)),
            }
            if let Some(meta) = self.head_object(&key).await? {
                // Measure ownership using our monotonic clock. Comparing S3
                // LastModified against client wall time could steal a live
                // lease from another writer on a clock-skewed host.
                let idle = meta.content_length() == Some(0);
                let tag = meta
                    .e_tag
                    .ok_or_else(|| s3_error("sweep lease missing ETag"))?;
                match observed.as_ref() {
                    _ if idle => etag = Some(tag),
                    Some((old, since)) if *old == tag => {
                        if since.elapsed() > Duration::from_secs(120) {
                            etag = Some(tag);
                        }
                    }
                    _ => observed = Some((tag, Instant::now())),
                }
            }
            if start.elapsed() > Duration::from_secs(180) {
                return Err(s3_error("timed out waiting for snapshot sweep lease"));
            }
            if etag.is_none() {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    }

    async fn with_sweep_lease<T>(
        &self,
        account: &str,
        run: impl AsyncFnOnce(Instant) -> Result<T, ObjectStoreError>,
    ) -> Result<T, ObjectStoreError> {
        let (key, tag, acquired) = self.acquire_sweep_lease(account).await?;
        let deadline = acquired + Duration::from_secs(45);
        // A timed-out request may have reached S3. Leave the lease in place
        // until expiry to allow the in-flight mutation to settle.
        let result = tokio::time::timeout_at(deadline.into(), run(deadline))
            .await
            .map_err(|_| s3_error("snapshot sweep lease operation timed out"))?;
        // An uncertain backend failure can also leave a mutation in flight.
        if result
            .as_ref()
            .is_err_and(|err| !matches!(err, ObjectStoreError::NotFound(_)))
        {
            return result;
        }
        // A held lease contains a unique nonce. An empty lease is available
        // immediately, and If-Match prevents a stale holder releasing a newer lease.
        let release = self
            .client
            .put_object()
            .body(Bytes::new().into())
            .bucket(&self.bucket)
            .key(key)
            .if_match(tag)
            .send()
            .await;
        if let Err(err) = release {
            tracing::warn!(error=?err, "snapshot sweep lease release failed");
        }
        result
    }

    async fn delete_batch(
        &self,
        objects: Vec<aws_sdk_s3::types::ObjectIdentifier>,
    ) -> Result<(), ObjectStoreError> {
        delete_objects(&self.client, &self.bucket, objects).await
    }

    /// Build the full S3 key for a Git object
    fn object_key(&self, account: &str, oid: &ObjectId) -> String {
        build_object_key(&self.prefix, account, oid)
    }
}

#[async_trait]
impl ObjectStore for S3ObjectStore {
    async fn put(
        &self,
        account: &str,
        oid: &ObjectId,
        zlib_body: Bytes,
    ) -> Result<(), ObjectStoreError> {
        let key = self.object_key(account, oid);

        // Use If-None-Match: "*" to ensure idempotency - only write if not exists
        match self
            .client
            .put_object()
            .bucket(&self.bucket)
            .key(&key)
            .body(zlib_body.to_vec().into())
            .if_none_match("*")
            .send()
            .await
        {
            Ok(_) => Ok(()),
            Err(aws_sdk_s3::error::SdkError::ServiceError(err)) => {
                // Check if the error indicates object already exists
                let err_str = format!("{:?}", err);
                if err_str.to_lowercase().contains("preconditionfailed")
                    || err_str.to_lowercase().contains("412")
                    || err_str.to_lowercase().contains("not modified")
                {
                    // Object already exists - that's fine for idempotency
                    Ok(())
                } else {
                    Err(ObjectStoreError::Backend(format!(
                        "S3 put error: {:?}",
                        err
                    )))
                }
            }
            Err(err) => Err(ObjectStoreError::Backend(format!("S3 put error: {:?}", err))),
        }
    }

    async fn get(&self, account: &str, oid: &ObjectId) -> Result<Bytes, ObjectStoreError> {
        let key = self.object_key(account, oid);

        match self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(&key)
            .send()
            .await
        {
            Ok(resp) => {
                let bytes = resp
                    .body
                    .collect()
                    .await
                    .map_err(|e| ObjectStoreError::Backend(format!("S3 read body error: {:?}", e)))?;
                Ok(Bytes::copy_from_slice(&bytes.to_vec()))
            }
            Err(err) => {
                // Check if the error indicates object not found
                let err_str = format!("{:?}", err);
                if err_str.to_lowercase().contains("no_such_key")
                    || err_str.to_lowercase().contains("404")
                {
                    Err(ObjectStoreError::NotFound(*oid))
                } else {
                    Err(ObjectStoreError::Backend(format!("S3 get error: {:?}", err)))
                }
            }
        }
    }

    async fn get_limited(
        &self,
        account: &str,
        oid: &ObjectId,
        max_bytes: u64,
    ) -> Result<Bytes, ObjectStoreError> {
        let key = self.object_key(account, oid);
        let resp = match self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(&key)
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(err) => {
                let err_str = format!("{:?}", err);
                if err_str.to_lowercase().contains("no_such_key")
                    || err_str.to_lowercase().contains("404")
                {
                    return Err(ObjectStoreError::NotFound(*oid));
                }
                return Err(ObjectStoreError::Backend(format!("S3 get error: {:?}", err)));
            }
        };

        let content_length = resp.content_length();
        if let Some(size) = content_length.filter(|size| *size >= 0) {
            let size = size as u64;
            if size > max_bytes {
                return Err(ObjectStoreError::ReadLimitExceeded {
                    size,
                    limit: max_bytes,
                });
            }
        }

        let mut reader = resp.body.into_async_read().take(max_bytes.saturating_add(1));
        let mut bytes = Vec::with_capacity(
            content_length
                .and_then(|size| usize::try_from(size).ok())
                .unwrap_or(0)
                .min(usize::try_from(max_bytes).unwrap_or(usize::MAX)),
        );
        reader
            .read_to_end(&mut bytes)
            .await
            .map_err(|e| ObjectStoreError::Backend(format!("S3 read body error: {:?}", e)))?;
        let size = bytes.len() as u64;
        if size > max_bytes {
            return Err(ObjectStoreError::ReadLimitExceeded {
                size,
                limit: max_bytes,
            });
        }
        Ok(Bytes::from(bytes))
    }

    async fn list_objects(&self, account: &str) -> Result<Vec<ObjectMeta>, ObjectStoreError> {
        let prefix = build_ref_key(&self.prefix, account, "objects/");
        let mut pages = self
            .client
            .list_objects_v2()
            .bucket(&self.bucket)
            .prefix(prefix)
            .into_paginator()
            .send();
        let mut objects = Vec::new();
        while let Some(page) = pages.next().await {
            for obj in page.map_err(s3_error)?.contents() {
                let Some(oid) = obj
                    .key()
                    .and_then(|key| parse_object_key(&self.prefix, account, key))
                else {
                    continue;
                };
                objects.push(ObjectMeta {
                    oid,
                    modified: s3_modified(obj.last_modified())?,
                    size: obj
                        .size()
                        .and_then(|size| size.try_into().ok())
                        .ok_or_else(|| s3_error("missing object size"))?,
                });
            }
        }
        Ok(objects)
    }

    async fn sweep_objects(
        &self,
        account: &str,
        objects: &[ObjectMeta],
        cutoff: SystemTime,
    ) -> Result<Vec<ObjectId>, ObjectStoreError> {
        let mut removed = Vec::new();
        for chunk in objects.chunks(250) {
            let deleted = self
                .with_sweep_lease(account, async |deadline| {
                    let oids: Vec<_> = chunk.iter().map(|obj| obj.oid).collect();
                    let checked: Vec<_> = stream::iter(oids)
                        .map(|oid| async move {
                            let key = self.object_key(account, &oid);
                            let Some(meta) = self.head_object(&key).await? else {
                                return Ok(None);
                            };
                            if s3_modified(meta.last_modified())? >= cutoff {
                                return Ok(None);
                            }
                            let tag = meta.e_tag.ok_or_else(|| s3_error("object missing ETag"))?;
                            let id = aws_sdk_s3::types::ObjectIdentifier::builder()
                                .key(key)
                                .e_tag(tag)
                                .build()
                                .map_err(s3_error)?;
                            Ok::<_, ObjectStoreError>(Some((oid, id)))
                        })
                        .buffer_unordered(32)
                        .try_collect()
                        .await?;
                    let (oids, batch): (Vec<_>, Vec<_>) = checked.into_iter().flatten().unzip();
                    if !batch.is_empty() {
                        if Instant::now() >= deadline {
                            return Err(s3_error("snapshot sweep lease expired"));
                        }
                        self.delete_batch(batch).await?;
                    }
                    Ok(oids)
                })
                .await?;
            removed.extend(deleted);
        }
        Ok(removed)
    }

    async fn touch_if_older_than(
        &self,
        account: &str,
        oid: &ObjectId,
        cutoff: SystemTime,
    ) -> Result<bool, ObjectStoreError> {
        let key = self.object_key(account, oid);
        let meta = self
            .head_object(&key)
            .await?
            .ok_or(ObjectStoreError::NotFound(*oid))?;
        if s3_modified(meta.last_modified())? >= cutoff {
            return Ok(false);
        }
        self.with_sweep_lease(account, async |deadline| {
            let meta = self
                .head_object(&key)
                .await?
                .ok_or(ObjectStoreError::NotFound(*oid))?;
            if s3_modified(meta.last_modified())? >= cutoff {
                return Ok(false);
            }
            let mut source = url::Url::parse("https://s3.invalid").expect("fixed URL");
            source
                .path_segments_mut()
                .expect("fixed base URL")
                .clear()
                .push(&self.bucket)
                .extend(key.split('/'));
            if Instant::now() >= deadline {
                return Err(s3_error("snapshot freshening lease expired"));
            }
            self.client
                .copy_object()
                .bucket(&self.bucket)
                .key(&key)
                .copy_source(source.path().trim_start_matches('/'))
                .metadata_directive(aws_sdk_s3::types::MetadataDirective::Replace)
                .send()
                .await
                .map_err(s3_error)?;
            Ok(true)
        })
        .await
    }

    async fn put_or_touch(
        &self,
        account: &str,
        oid: &ObjectId,
        body: Bytes,
        cutoff: SystemTime,
    ) -> Result<(), ObjectStoreError> {
        let key = self.object_key(account, oid);
        for _ in 0..3 {
            let result = self
                .client
                .put_object()
                .bucket(&self.bucket)
                .key(&key)
                .if_none_match("*")
                .body(body.clone().into())
                .send()
                .await;
            match result {
                Ok(_) => return Ok(()),
                Err(err)
                    if err
                        .raw_response()
                        .is_some_and(|r| r.status().as_u16() == 412) =>
                {
                    match self.touch_if_older_than(account, oid, cutoff).await {
                        Ok(_) => return Ok(()),
                        Err(ObjectStoreError::NotFound(_)) => continue,
                        Err(err) => return Err(err),
                    }
                }
                Err(err)
                    if err
                        .raw_response()
                        .is_some_and(|r| r.status().as_u16() == 409) =>
                {
                    continue
                }
                Err(err) => return Err(s3_error(err)),
            }
        }
        Err(s3_error("snapshot object changed during conditional write"))
    }

    async fn exists(&self, account: &str, oid: &ObjectId) -> Result<bool, ObjectStoreError> {
        Ok(self
            .head_object(&self.object_key(account, oid))
            .await?
            .is_some())
    }

    async fn remove_account(&self, account: &str) -> Result<(), ObjectStoreError> {
        let prefix = build_ref_key(&self.prefix, account, "objects/");
        delete_prefix(&self.client, &self.bucket, prefix).await?;
        // Best effort: the lease is released by overwrite, so its DELETE permission may be missing.
        let key = build_ref_key(&self.prefix, account, "locks/sweep");
        let removal = self
            .client
            .delete_object()
            .bucket(&self.bucket)
            .key(key)
            .send()
            .await;
        if let Err(err) = removal {
            tracing::warn!(error=?err, "snapshot sweep lease removal failed");
        }
        Ok(())
    }
}

/// S3-based ref store implementation
pub struct S3RefStore {
    client: Arc<aws_sdk_s3::Client>,
    bucket: String,
    prefix: String,
    cas_mode: CasMode,
}

impl S3RefStore {
    /// Create a new S3RefStore from an existing S3 client
    pub fn new(client: Arc<aws_sdk_s3::Client>, bucket: String, prefix: String) -> Self {
        Self {
            client,
            bucket,
            prefix,
            cas_mode: CasMode::Native,
        }
    }

    /// Create a new S3RefStore with explicit CAS mode
    pub fn with_cas_mode(
        client: Arc<aws_sdk_s3::Client>,
        bucket: String,
        prefix: String,
        cas_mode: CasMode,
    ) -> Self {
        Self {
            client,
            bucket,
            prefix,
            cas_mode,
        }
    }

    /// Create a new S3RefStore from configuration
    pub async fn from_config(config: S3Config) -> Result<Self, RefStoreError> {
        // Bare Config::builder() does not enable retries; attach the SDK standard
        // strategy so transient DispatchFailure / 5xx / SlowDown are retried.
        let mut s3_config_builder = aws_sdk_s3::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new(config.region))
            .force_path_style(config.use_path_style)
            .retry_config(RetryConfig::standard());

        // Set endpoint if provided (MinIO, LocalStack, TOS)
        if let Some(ep) = config.endpoint {
            s3_config_builder = s3_config_builder.endpoint_url(ep);
        }

        // Set credentials if provided, otherwise SDK uses default chain
        if let (Some(ak), Some(sk)) = (config.access_key_id, config.secret_access_key) {
            let creds = Credentials::new(ak, sk, None, None, "ragfs-git");
            s3_config_builder = s3_config_builder.credentials_provider(creds);
        }

        let s3_config = s3_config_builder.build();
        let client = Arc::new(aws_sdk_s3::Client::from_conf(s3_config));

        Ok(Self::with_cas_mode(
            client,
            config.bucket,
            config.prefix,
            config.cas_mode,
        ))
    }

    /// Build the full S3 key for a Git ref
    fn ref_key(&self, account: &str, ref_name: &str) -> String {
        build_ref_key(&self.prefix, account, ref_name)
    }

    /// Read the current value of a ref, returning None if it doesn't exist
    async fn read_ref_opt(
        &self,
        account: &str,
        ref_name: &str,
    ) -> Result<Option<(ObjectId, Option<String>)>, RefStoreError> {
        let key = self.ref_key(account, ref_name);

        match self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(&key)
            .send()
            .await
        {
            Ok(resp) => {
                let etag = resp.e_tag;
                let bytes = resp
                    .body
                    .collect()
                    .await
                    .map_err(|e| RefStoreError::Backend(format!("S3 read body error: {:?}", e)))?;
                let vec_bytes = bytes.to_vec();
                let content = String::from_utf8_lossy(&vec_bytes);
                let oid = parse_ref_oid(&content)?;
                Ok(Some((oid, etag)))
            }
            Err(err)
                if err
                    .raw_response()
                    .is_some_and(|response| response.status().as_u16() == 404) =>
            {
                Ok(None)
            }
            Err(err) => Err(RefStoreError::Backend(format!("S3 get ref: {err:?}"))),
        }
    }

    /// Perform native CAS with S3 conditional headers
    async fn cas_native(
        &self,
        account: &str,
        ref_name: &str,
        expected: Option<ObjectId>,
        new: ObjectId,
    ) -> Result<(), RefStoreError> {
        let key = self.ref_key(account, ref_name);

        // First, read to get the current value and ETag
        let (current_value, current_etag) = match self.read_ref_opt(account, ref_name).await? {
            Some((oid, etag)) => (Some(oid), etag),
            None => (None, None),
        };

        // Verify the expected value matches
        if current_value != expected {
            return Err(RefStoreError::Conflict {
                expected,
                actual: current_value,
            });
        }

        // Prepare the conditional put request
        let body = format!("{}\n", new.to_hex());
        let mut put_builder = self
            .client
            .put_object()
            .bucket(&self.bucket)
            .key(&key)
            .body(body.into_bytes().into());

        put_builder = match (current_etag, expected) {
            (Some(etag), Some(_)) => {
                // Existing ref - use If-Match with the current ETag
                put_builder.if_match(etag)
            }
            (None, None) => {
                // New ref - use If-None-Match: "*" to ensure it doesn't exist
                put_builder.if_none_match("*")
            }
            _ => {
                // This shouldn't happen after our check, but just in case
                return Err(RefStoreError::Conflict {
                    expected,
                    actual: current_value,
                });
            }
        };

        match put_builder.send().await {
            Ok(_) => Ok(()),
            Err(aws_sdk_s3::error::SdkError::ServiceError(err)) => {
                let err_str = format!("{:?}", err);
                if err_str.to_lowercase().contains("preconditionfailed")
                    || err_str.to_lowercase().contains("412")
                {
                    // Conditional check failed - re-read and report conflict
                    let actual = self.read_ref_opt(account, ref_name).await?.map(|(oid, _)| oid);
                    Err(RefStoreError::Conflict { expected, actual })
                } else {
                    Err(RefStoreError::Backend(format!("S3 put error: {:?}", err)))
                }
            }
            Err(err) => Err(RefStoreError::Backend(format!("S3 put error: {:?}", err))),
        }
    }
}

#[async_trait]
impl RefStore for S3RefStore {
    async fn read(&self, account: &str, ref_name: &str) -> Result<ObjectId, RefStoreError> {
        // Validate ref name
        validate_ref_name(ref_name)?;

        self.read_ref_opt(account, ref_name)
            .await?
            .map(|(oid, _)| oid)
            .ok_or_else(|| RefStoreError::NotFound(ref_name.to_string()))
    }

    async fn cas_update(
        &self,
        account: &str,
        ref_name: &str,
        expected: Option<ObjectId>,
        new: ObjectId,
    ) -> Result<(), RefStoreError> {
        // Validate ref name first
        validate_ref_name(ref_name)?;

        match self.cas_mode {
            CasMode::Native => {
                self.cas_native(account, ref_name, expected, new).await
            }
            CasMode::RedisLock => {
                // Redis lock mode not yet implemented
                Err(RefStoreError::Backend(
                    "RedisLock CAS mode not yet implemented".to_string(),
                ))
            }
        }
    }

    async fn list(
        &self,
        account: &str,
        prefix: &str,
    ) -> Result<Vec<(String, ObjectId)>, RefStoreError> {
        let key_prefix = self.ref_key(account, prefix);
        let key_prefix = if key_prefix.ends_with('/') {
            key_prefix
        } else {
            format!("{}/", key_prefix)
        };

        let mut result = Vec::new();
        let mut continuation_token = None;

        loop {
            let mut req = self
                .client
                .list_objects_v2()
                .bucket(&self.bucket)
                .prefix(&key_prefix);

            if let Some(token) = continuation_token {
                req = req.continuation_token(token);
            }

            let resp = req
                .send()
                .await
                .map_err(|e| RefStoreError::Backend(format!("S3 list error: {:?}", e)))?;

            let next_token = resp.next_continuation_token().map(|s| s.to_string());

            for obj in resp.contents() {
                if let Some(key) = obj.key() {
                    // Skip directory markers
                    if key.ends_with('/') {
                        continue;
                    }

                    // Strip the base prefix to get the ref name
                    let base_prefix = self.ref_key(account, "");
                    let ref_name = key.strip_prefix(&base_prefix).unwrap_or(key);

                    // Read the ref value (without ETag)
                    if let Some((oid, _)) = self.read_ref_opt(account, ref_name).await? {
                        result.push((ref_name.to_string(), oid));
                    }
                }
            }

            if resp.is_truncated() == Some(true) {
                continuation_token = next_token;
            } else {
                break;
            }
        }

        Ok(result)
    }

    async fn remove_account(&self, account: &str) -> Result<(), RefStoreError> {
        let prefix = build_ref_key(&self.prefix, account, "refs/");
        delete_prefix(&self.client, &self.bucket, prefix)
            .await
            .map_err(|err| RefStoreError::Backend(err.to_string()))
    }
}

/// S3-backed implementation of [`IndexStore`].
///
/// Stores each `(account, branch)` snapshot at
/// `{prefix}/{account}/index/{branch}.json`. The branch component is
/// `validate_ref_name`-checked before any key is built, so crafted branch
/// names cannot escape the per-account namespace.
///
/// Save uses a plain `put_object` (last-write-wins) — there is no CAS because
/// the index is a soft-state cache and correctness is enforced at load time
/// via the `parent_oid` check. Decode failures and `NoSuchKey` both surface
/// as `Ok(None)` from `load`.
pub struct S3IndexStore {
    client: Arc<aws_sdk_s3::Client>,
    bucket: String,
    prefix: String,
}

impl S3IndexStore {
    /// Create a new `S3IndexStore` from an existing S3 client.
    pub fn new(client: Arc<aws_sdk_s3::Client>, bucket: String, prefix: String) -> Self {
        Self {
            client,
            bucket,
            prefix,
        }
    }

    /// Create a new `S3IndexStore` from configuration. Reuses the same
    /// credential / endpoint setup as [`S3ObjectStore::from_config`].
    pub async fn from_config(config: S3Config) -> Result<Self, IndexStoreError> {
        // Bare Config::builder() does not enable retries; attach the SDK standard
        // strategy so transient DispatchFailure / 5xx / SlowDown are retried.
        let mut s3_config_builder = aws_sdk_s3::Config::builder()
            .behavior_version(BehaviorVersion::latest())
            .region(Region::new(config.region))
            .force_path_style(config.use_path_style)
            .retry_config(RetryConfig::standard());

        if let Some(ep) = config.endpoint {
            s3_config_builder = s3_config_builder.endpoint_url(ep);
        }

        if let (Some(ak), Some(sk)) = (config.access_key_id, config.secret_access_key) {
            let creds = Credentials::new(ak, sk, None, None, "ragfs-git");
            s3_config_builder = s3_config_builder.credentials_provider(creds);
        }

        let s3_config = s3_config_builder.build();
        let client = Arc::new(aws_sdk_s3::Client::from_conf(s3_config));

        Ok(Self::new(client, config.bucket, config.prefix))
    }

    fn index_key(&self, account: &str, branch: &str) -> String {
        build_index_key(&self.prefix, account, branch)
    }
}

#[async_trait]
impl IndexStore for S3IndexStore {
    async fn load(
        &self,
        account: &str,
        branch: &str,
    ) -> Result<Option<CommitIndex>, IndexStoreError> {
        validate_ref_name(branch)
            .map_err(|_| IndexStoreError::InvalidBranch(branch.to_string()))?;

        let key = self.index_key(account, branch);
        match self
            .client
            .get_object()
            .bucket(&self.bucket)
            .key(&key)
            .send()
            .await
        {
            Ok(resp) => {
                // Capture the object's last-modified time before consuming the
                // body — used to stamp the racy-clean guard's `saved_at_ns`.
                // S3 timestamps are second-granularity, which widens the racy
                // window to ~1s; that is the conservative (safe) direction.
                let last_modified_ns = resp.last_modified().and_then(|dt| {
                    let secs = dt.secs();
                    if secs < 0 {
                        None
                    } else {
                        Some(secs as i128 * 1_000_000_000 + dt.subsec_nanos() as i128)
                    }
                });
                let bytes = resp
                    .body
                    .collect()
                    .await
                    .map_err(|e| IndexStoreError::Backend(format!("S3 read body: {:?}", e)))?;
                match decode_index(&bytes.to_vec()) {
                    Ok(Some(mut idx)) => {
                        idx.saved_at_ns = last_modified_ns;
                        Ok(Some(idx))
                    }
                    Ok(None) => Ok(None),
                    Err(_) => Ok(None),
                }
            }
            Err(err) => {
                let err_str = format!("{:?}", err);
                if err_str.to_lowercase().contains("no_such_key")
                    || err_str.to_lowercase().contains("404")
                {
                    Ok(None)
                } else {
                    Err(IndexStoreError::Backend(format!("S3 get error: {:?}", err)))
                }
            }
        }
    }

    async fn save(
        &self,
        account: &str,
        branch: &str,
        index: &CommitIndex,
    ) -> Result<(), IndexStoreError> {
        validate_ref_name(branch)
            .map_err(|_| IndexStoreError::InvalidBranch(branch.to_string()))?;

        let bytes = encode_index(index)?;
        let key = self.index_key(account, branch);
        self.client
            .put_object()
            .bucket(&self.bucket)
            .key(&key)
            .body(bytes.into())
            .send()
            .await
            .map_err(|e| IndexStoreError::Backend(format!("S3 put error: {:?}", e)))?;
        Ok(())
    }

    async fn remove_account(&self, account: &str) -> Result<(), IndexStoreError> {
        let prefix = build_ref_key(&self.prefix, account, "index/");
        delete_prefix(&self.client, &self.bucket, prefix)
            .await
            .map_err(|err| IndexStoreError::Backend(err.to_string()))
    }
}

fn s3_error(err: impl std::fmt::Debug) -> ObjectStoreError {
    ObjectStoreError::Backend(format!("S3: {err:?}"))
}

/// Delete up to a thousand keys. A key removed by a concurrent collector is ignored.
async fn delete_objects(
    client: &aws_sdk_s3::Client,
    bucket: &str,
    objects: Vec<aws_sdk_s3::types::ObjectIdentifier>,
) -> Result<(), ObjectStoreError> {
    let batch = aws_sdk_s3::types::Delete::builder()
        .set_objects(Some(objects))
        .build()
        .map_err(s3_error)?;
    let result = client
        .delete_objects()
        .bucket(bucket)
        .delete(batch)
        .send()
        .await
        .map_err(s3_error)?;
    for error in result.errors() {
        if error.code() != Some("NoSuchKey") {
            return Err(s3_error(error));
        }
    }
    Ok(())
}

/// Delete every key under `prefix`.
async fn delete_prefix(
    client: &aws_sdk_s3::Client,
    bucket: &str,
    prefix: String,
) -> Result<(), ObjectStoreError> {
    let mut pages = client
        .list_objects_v2()
        .bucket(bucket)
        .prefix(prefix)
        .into_paginator()
        .send();
    let mut batch = Vec::new();
    while let Some(page) = pages.next().await {
        for object in page.map_err(s3_error)?.contents() {
            batch.push(
                aws_sdk_s3::types::ObjectIdentifier::builder()
                    .key(object.key().ok_or_else(|| s3_error("object missing key"))?)
                    .build()
                    .map_err(s3_error)?,
            );
            // DeleteObjects accepts at most a thousand keys per request.
            if batch.len() == 1000 {
                delete_objects(client, bucket, std::mem::take(&mut batch)).await?;
            }
        }
    }
    if !batch.is_empty() {
        delete_objects(client, bucket, batch).await?;
    }
    Ok(())
}
fn s3_modified(
    date: Option<&aws_sdk_s3::primitives::DateTime>,
) -> Result<SystemTime, ObjectStoreError> {
    date.cloned()
        .ok_or_else(|| s3_error("missing LastModified"))?
        .try_into()
        .map_err(s3_error)
}

fn parse_object_key(prefix: &str, account: &str, key: &str) -> Option<ObjectId> {
    let prefix = build_ref_key(prefix, account, "objects/");
    let (shard, tail) = key.strip_prefix(&prefix)?.split_once('/')?;
    if shard.len() != 2 || tail.len() != 38 {
        return None;
    }
    format!("{shard}{tail}").parse().ok()
}

/// Build the full S3 key for a Git object.
///
/// Layout: `{prefix}/{account}/objects/{aa}/{bb..}` where `aa` is the first two
/// hex chars of the object id. When `prefix` is empty the leading segment is
/// omitted. A trailing slash on `prefix` is ignored.
fn build_object_key(prefix: &str, account: &str, oid: &ObjectId) -> String {
    let hex = oid.to_hex().to_string();
    let prefix = prefix.trim_end_matches('/');
    if prefix.is_empty() {
        format!("{}/objects/{}/{}", account, &hex[..2], &hex[2..])
    } else {
        format!("{}/{}/objects/{}/{}", prefix, account, &hex[..2], &hex[2..])
    }
}

/// Build the full S3 key for a Git ref.
///
/// Layout: `{prefix}/{account}/{ref_name}`. When `prefix` is empty the leading
/// segment is omitted. A trailing slash on `prefix` is ignored.
fn build_ref_key(prefix: &str, account: &str, ref_name: &str) -> String {
    let prefix = prefix.trim_end_matches('/');
    if prefix.is_empty() {
        format!("{}/{}", account, ref_name)
    } else {
        format!("{}/{}/{}", prefix, account, ref_name)
    }
}

/// Parse the trimmed content of a ref blob into an [`ObjectId`].
///
/// Returns [`RefStoreError::Backend`] when the content is not a valid object id.
fn parse_ref_oid(content: &str) -> Result<ObjectId, RefStoreError> {
    let trimmed = content.trim();
    trimmed
        .parse::<ObjectId>()
        .map_err(|_| RefStoreError::Backend(format!("invalid oid in ref: {}", trimmed)))
}

/// Build the full S3 key for a persisted commit index.
///
/// Layout: `{prefix}/{account}/index/{branch}.json`. When `prefix` is empty
/// the leading segment is omitted. A trailing slash on `prefix` is ignored.
fn build_index_key(prefix: &str, account: &str, branch: &str) -> String {
    let prefix = prefix.trim_end_matches('/');
    if prefix.is_empty() {
        format!("{}/index/{}.json", account, branch)
    } else {
        format!("{}/{}/index/{}.json", prefix, account, branch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A valid 40-char SHA-1 hex object id used across tests.
    const VALID_OID_HEX: &str = "0123456789abcdef0123456789abcdef01234567";

    // Script the S3 requests so a lease release that needs DELETE fails this test.
    async fn scripted_store(
        steps: Vec<(&'static str, &'static str, &'static str)>,
    ) -> (S3ObjectStore, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let store = S3ObjectStore::from_config(S3Config {
            bucket: "test".into(),
            endpoint: Some(format!("http://{}", listener.local_addr().unwrap())),
            access_key_id: Some("test".into()),
            secret_access_key: Some("test".into()),
            ..Default::default()
        })
        .await
        .unwrap();
        let server = tokio::spawn(async move {
            for (method, condition, response) in steps {
                let (stream, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(stream);
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
                }
                assert!(headers.starts_with(method), "{headers}");
                assert!(
                    headers.to_ascii_lowercase().contains(condition),
                    "{headers}"
                );
                let size = headers
                    .lines()
                    .find_map(|line| {
                        line.to_ascii_lowercase()
                            .strip_prefix("content-length: ")?
                            .parse::<usize>()
                            .ok()
                    })
                    .unwrap_or(0);
                reader.read_exact(&mut vec![0; size]).await.unwrap();
                if method == "PUT " {
                    let releasing = matches!(condition, "if-match: a" | "if-match: b");
                    assert_eq!(size == 0, releasing);
                }
                let (response, body) = response.split_once("\n\n").unwrap_or((response, ""));
                reader
                    .get_mut()
                    .write_all(
                        format!("HTTP/1.1 {response}\r\nConnection: close\r\n\r\n{body}")
                            .as_bytes(),
                    )
                    .await
                    .unwrap();
            }
        });
        (store, server)
    }

    #[tokio::test]
    async fn snapshot_gc_requires_successful_version_probe() {
        let (store, server) = scripted_store(vec![
            ("GET ", "?versioning", "403 Forbidden"),
            ("GET ", "?versioning", "200 OK\n\n<VersioningConfiguration><Status>Suspended</Status></VersioningConfiguration>"),
            (
                "GET ",
                "?versioning",
                "200 OK\n\n<VersioningConfiguration/>",
            ),
        ])
        .await;
        assert!(!store.allows_snapshot_gc().await);
        assert!(!store.allows_snapshot_gc().await);
        assert!(store.allows_snapshot_gc().await);
        server.await.unwrap();
    }

    #[tokio::test]
    async fn sweep_lease_can_be_reused_without_delete_permission() {
        let (store, server) = scripted_store(vec![
            ("PUT ", "if-none-match: *", "200 OK\r\nETag: a"),
            ("PUT ", "if-match: a", "200 OK\r\nETag: idle"),
            ("PUT ", "if-none-match: *", "412 Precondition Failed"),
            ("HEAD ", "", "200 OK\r\nETag: idle\r\nContent-Length: 0"),
            ("PUT ", "if-match: idle", "200 OK\r\nETag: b"),
            ("PUT ", "if-match: b", "200 OK"),
        ])
        .await;
        let operations = async {
            for _ in 0..2 {
                store
                    .with_sweep_lease("account", async |_| Ok(()))
                    .await
                    .unwrap();
            }
        };
        tokio::time::timeout(Duration::from_secs(5), operations)
            .await
            .unwrap();
        server.await.unwrap();
    }

    #[tokio::test]
    async fn remove_account_removes_the_sweep_lease_without_requiring_permission() {
        let (store, server) = scripted_store(vec![
            (
                "GET ",
                "list-type=2",
                "200 OK\n\n<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>",
            ),
            ("DELETE ", "account/locks/sweep", "403 Forbidden"),
        ])
        .await;
        store.remove_account("account").await.unwrap();
        tokio::time::timeout(Duration::from_secs(5), server)
            .await
            .unwrap()
            .unwrap();
    }

    #[test]
    fn test_s3_config_default() {
        let config = S3Config::default();
        assert_eq!(config.region, "us-east-1");
        assert_eq!(config.use_path_style, true);
        assert_eq!(config.cas_mode, CasMode::Native);
    }

    #[test]
    fn test_snapshot_keys_preserve_persisted_layout() {
        let oid: ObjectId = VALID_OID_HEX.parse().unwrap();
        for (prefix, root) in [("", "acct1"), ("git", "git/acct1"), ("git/", "git/acct1")] {
            assert_eq!(
                build_object_key(prefix, "acct1", &oid),
                format!("{root}/objects/01/23456789abcdef0123456789abcdef01234567")
            );
            assert_eq!(
                parse_object_key(prefix, "acct1", &build_object_key(prefix, "acct1", &oid)),
                Some(oid)
            );
            assert_eq!(
                parse_object_key(
                    prefix,
                    "acct1",
                    &build_ref_key(prefix, "acct1", "refs/heads/main")
                ),
                None
            );
            assert_eq!(
                build_ref_key(prefix, "acct1", "refs/heads/main"),
                format!("{root}/refs/heads/main")
            );
            assert_eq!(
                build_index_key(prefix, "acct1", "main"),
                format!("{root}/index/main.json")
            );
        }
    }

    #[test]
    fn test_parse_ref_oid_valid() {
        let oid = parse_ref_oid(VALID_OID_HEX).unwrap();
        assert_eq!(oid.to_hex().to_string(), VALID_OID_HEX);
    }

    #[test]
    fn test_parse_ref_oid_valid_with_whitespace() {
        // Ref blobs are commonly written with a trailing newline.
        let oid = parse_ref_oid(&format!("  {}\n", VALID_OID_HEX)).unwrap();
        assert_eq!(oid.to_hex().to_string(), VALID_OID_HEX);
    }

    #[test]
    fn test_parse_ref_oid_invalid_non_hex() {
        let err = parse_ref_oid("not-a-valid-oid").unwrap_err();
        assert!(matches!(err, RefStoreError::Backend(_)));
    }

    #[test]
    fn test_parse_ref_oid_invalid_wrong_length() {
        // Valid hex but too short to be a SHA-1 object id.
        let err = parse_ref_oid("0123abcd").unwrap_err();
        assert!(matches!(err, RefStoreError::Backend(_)));
    }
}
