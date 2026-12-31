//! KVFS - Key-Value File System
//!
//! A file system that treats files as key-value pairs. Each file's path
//! becomes a key, and the file content becomes the value. This is useful
//! for simple key-value storage scenarios.

use async_trait::async_trait;
use std::collections::HashMap;
use std::sync::Arc;
use std::time::SystemTime;
use tokio::sync::RwLock;

use crate::core::{
    ConfigParameter, Error, FileInfo, FileSystem, PluginConfig, Result, ServicePlugin, WriteFlag,
};

/// Key-value entry
#[derive(Clone)]
struct KVEntry {
    /// Value (file content)
    value: bytes::Bytes,
    /// Last modification time
    mod_time: SystemTime,
}

impl KVEntry {
    fn new(value: bytes::Bytes) -> Self {
        Self {
            value,
            mod_time: SystemTime::now(),
        }
    }

    fn touch(&mut self) {
        self.mod_time = SystemTime::now();
    }
}

/// Key-Value file system implementation
pub struct KVFileSystem {
    /// Storage for key-value pairs
    store: Arc<RwLock<HashMap<String, KVEntry>>>,
}

impl KVFileSystem {
    /// Create a new KVFileSystem
    pub fn new() -> Self {
        Self {
            store: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// Normalize path to key (remove leading /)
    fn path_to_key(path: &str) -> String {
        let normalized = if path.starts_with('/') {
            &path[1..]
        } else {
            path
        };

        if normalized.is_empty() {
            "/".to_string()
        } else {
            normalized.to_string()
        }
    }

    /// List all keys with a given prefix
    fn list_keys_with_prefix(&self, store: &HashMap<String, KVEntry>, prefix: &str) -> Vec<String> {
        let search_prefix = if prefix == "/" { "" } else { prefix };

        store
            .keys()
            .filter(|k| {
                if search_prefix.is_empty() {
                    // Root: only keys without '/'
                    !k.contains('/')
                } else {
                    // Keys that start with prefix/ and have no further /
                    k.starts_with(&format!("{}/", search_prefix))
                        && !k[search_prefix.len() + 1..].contains('/')
                }
            })
            .cloned()
            .collect()
    }
}

impl Default for KVFileSystem {
    fn default() -> Self {
        Self::new()
    }
}

#[async_trait]
impl FileSystem for KVFileSystem {
    async fn create(&self, path: &str) -> Result<()> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        if store.contains_key(&key) {
            return Err(Error::already_exists(path));
        }

        store.insert(key, KVEntry::new(bytes::Bytes::new()));
        Ok(())
    }

    async fn mkdir(&self, path: &str, _mode: u32) -> Result<()> {
        // KVFS doesn't have real directories, but we accept mkdir for compatibility
        // We just create an empty entry to mark the "directory"
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        if store.contains_key(&key) {
            return Err(Error::already_exists(path));
        }

        // Mark as directory by using empty value
        store.insert(key, KVEntry::new(bytes::Bytes::new()));
        Ok(())
    }

    async fn remove(&self, path: &str) -> Result<()> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        if store.remove(&key).is_none() {
            return Err(Error::not_found(path));
        }

        Ok(())
    }

    async fn remove_all(&self, path: &str) -> Result<()> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        // Remove the key itself
        if !store.contains_key(&key) {
            return Err(Error::not_found(path));
        }

        // Remove all keys with this prefix
        let prefix = if key == "/" { "" } else { &key };
        let to_remove: Vec<String> = store
            .keys()
            .filter(|k| *k == &key || k.starts_with(&format!("{}/", prefix)))
            .cloned()
            .collect();

        for k in to_remove {
            store.remove(&k);
        }

        Ok(())
    }

    async fn read(&self, path: &str, offset: u64, size: u64) -> Result<Vec<u8>> {
        let key = Self::path_to_key(path);
        let store = self.store.read().await;

        match store.get(&key) {
            Some(entry) => {
                let offset = offset as usize;
                let data_len = entry.value.len();

                if offset >= data_len {
                    return Ok(Vec::new());
                }

                let end = if size == 0 {
                    data_len
                } else {
                    std::cmp::min(offset + size as usize, data_len)
                };

                Ok(entry.value[offset..end].to_vec())
            }
            None => Err(Error::not_found(path)),
        }
    }

    async fn write(&self, path: &str, data: &[u8], offset: u64, flags: WriteFlag) -> Result<u64> {
        self.write_owned(path, bytes::Bytes::copy_from_slice(data), offset, flags)
            .await
    }

    async fn write_owned(
        &self,
        path: &str,
        data: bytes::Bytes,
        offset: u64,
        flags: WriteFlag,
    ) -> Result<u64> {
        let key = Self::path_to_key(path);
        let data_len = data.len();
        let mut store = self.store.write().await;

        match store.get_mut(&key) {
            Some(entry) => {
                entry.touch();

                match flags {
                    WriteFlag::Create | WriteFlag::Truncate => {
                        entry.value = data;
                    }
                    WriteFlag::CreateNew => {
                        return Err(Error::AlreadyExists(key));
                    }
                    WriteFlag::Append => {
                        // Bytes is immutable/refcounted; appending requires a new buffer.
                        if entry.value.is_empty() {
                            entry.value = data;
                        } else {
                            let mut merged = Vec::with_capacity(entry.value.len() + data_len);
                            merged.extend_from_slice(&entry.value);
                            merged.extend_from_slice(&data);
                            entry.value = bytes::Bytes::from(merged);
                        }
                    }
                    WriteFlag::None => {
                        let offset = offset as usize;
                        let old = entry.value.as_ref();
                        if offset == 0 && data_len >= old.len() {
                            entry.value = data;
                        } else {
                            let end = offset + data_len;
                            let new_len = std::cmp::max(old.len(), end);
                            let mut updated = Vec::with_capacity(new_len);
                            updated.extend_from_slice(&old[..offset.min(old.len())]);
                            if offset > old.len() {
                                updated.resize(offset, 0);
                            }
                            updated.extend_from_slice(&data);
                            if end < old.len() {
                                updated.extend_from_slice(&old[end..]);
                            }
                            entry.value = bytes::Bytes::from(updated);
                        }
                    }
                }

                Ok(data_len as u64)
            }
            None => {
                if matches!(flags, WriteFlag::Create | WriteFlag::CreateNew) {
                    store.insert(key, KVEntry::new(data));
                    Ok(data_len as u64)
                } else {
                    Err(Error::not_found(path))
                }
            }
        }
    }

    async fn compare_and_write(
        &self,
        path: &str,
        expected: &[u8],
        new_data: &[u8],
    ) -> Result<bool> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        match store.get_mut(&key) {
            Some(entry) if entry.value.as_ref() == expected => {
                entry.value = bytes::Bytes::copy_from_slice(new_data);
                entry.touch();
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    async fn compare_and_remove(&self, path: &str, expected: &[u8]) -> Result<bool> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        match store.get(&key) {
            Some(entry) if entry.value.as_ref() == expected => {
                store.remove(&key);
                Ok(true)
            }
            _ => Ok(false),
        }
    }

    async fn read_dir(
        &self,
        path: &str,
        offset: Option<usize>,
        limit: Option<usize>,
        sort_by: Option<crate::core::ListSortBy>,
        sort_order: Option<crate::core::SortOrder>,
    ) -> Result<Vec<FileInfo>> {
        let key = Self::path_to_key(path);
        let store = self.store.read().await;

        // Check if the directory exists (or root)
        if key != "/" && !store.contains_key(&key) {
            return Err(Error::not_found(path));
        }

        let keys = self.list_keys_with_prefix(&store, &key);
        let mut result = Vec::new();

        for k in keys {
            if let Some(entry) = store.get(&k) {
                let name = k.split('/').last().unwrap_or(&k).to_string();
                result.push(FileInfo {
                    name,
                    size: entry.value.len() as u64,
                    mode: 0o644,
                    mod_time: entry.mod_time,
                    is_dir: false,
                });
            }
        }

        Ok(crate::core::filesystem::apply_read_dir_options(
            result, offset, limit, sort_by, sort_order,
        ))
    }

    async fn stat(&self, path: &str) -> Result<FileInfo> {
        let key = Self::path_to_key(path);
        let store = self.store.read().await;

        match store.get(&key) {
            Some(entry) => {
                let name = key.split('/').last().unwrap_or(&key).to_string();
                Ok(FileInfo {
                    name,
                    size: entry.value.len() as u64,
                    mode: 0o644,
                    mod_time: entry.mod_time,
                    is_dir: false,
                })
            }
            None => Err(Error::not_found(path)),
        }
    }

    async fn rename(&self, old_path: &str, new_path: &str) -> Result<()> {
        let old_key = Self::path_to_key(old_path);
        let new_key = Self::path_to_key(new_path);
        let mut store = self.store.write().await;

        // Check old key exists
        let entry = store
            .get(&old_key)
            .ok_or_else(|| Error::not_found(old_path))?
            .clone();

        // Check new key doesn't exist
        if store.contains_key(&new_key) {
            return Err(Error::already_exists(new_path));
        }

        // Collect all child keys with old prefix
        let old_prefix = if old_key == "/" {
            "".to_string()
        } else {
            format!("{}/", old_key)
        };
        let new_prefix = if new_key == "/" {
            "".to_string()
        } else {
            format!("{}/", new_key)
        };

        let mut to_move = Vec::new();
        for key in store.keys() {
            if key == &old_key {
                continue;
            }
            if !old_prefix.is_empty() && key.starts_with(&old_prefix) {
                // Check for conflicts with new path
                let new_child_key = format!("{}{}", new_prefix, &key[old_prefix.len()..]);
                if store.contains_key(&new_child_key) {
                    // Convert back to path for error message
                    let new_child_path = if new_child_key == "/" {
                        "/".to_string()
                    } else {
                        format!("/{}", new_child_key)
                    };
                    return Err(Error::already_exists(&new_child_path));
                }
                to_move.push(key.clone());
            }
        }

        // Move the main entry
        store.remove(&old_key);
        store.insert(new_key, entry);

        // Move all child entries
        for old_child_key in to_move {
            let new_child_key = format!("{}{}", new_prefix, &old_child_key[old_prefix.len()..]);
            if let Some(child_entry) = store.remove(&old_child_key) {
                store.insert(new_child_key, child_entry);
            }
        }

        Ok(())
    }

    async fn chmod(&self, path: &str, _mode: u32) -> Result<()> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        match store.get_mut(&key) {
            Some(entry) => {
                entry.touch();
                Ok(())
            }
            None => Err(Error::not_found(path)),
        }
    }

    async fn truncate(&self, path: &str, size: u64) -> Result<()> {
        let key = Self::path_to_key(path);
        let mut store = self.store.write().await;

        match store.get_mut(&key) {
            Some(entry) => {
                let target = size as usize;
                if target == 0 {
                    entry.value = bytes::Bytes::new();
                } else if target < entry.value.len() {
                    // Avoid pinning a large original payload when keeping only a small prefix.
                    entry.value = if target.saturating_mul(2) < entry.value.len() {
                        bytes::Bytes::copy_from_slice(&entry.value[..target])
                    } else {
                        entry.value.slice(0..target)
                    };
                } else if target > entry.value.len() {
                    let mut resized = Vec::with_capacity(target);
                    resized.extend_from_slice(&entry.value);
                    resized.resize(target, 0);
                    entry.value = bytes::Bytes::from(resized);
                }
                entry.touch();
                Ok(())
            }
            None => Err(Error::not_found(path)),
        }
    }
}

/// KVFS plugin
pub struct KVFSPlugin;

#[async_trait]
impl ServicePlugin for KVFSPlugin {
    fn name(&self) -> &str {
        "kvfs"
    }

    fn version(&self) -> &str {
        "0.1.0"
    }

    fn description(&self) -> &str {
        "Key-value file system for simple storage"
    }

    fn readme(&self) -> &str {
        r#"# KVFS - Key-Value File System

A file system that treats files as key-value pairs. Each file's path
becomes a key, and the file content becomes the value.

## Features

- Simple key-value storage
- File paths map to keys
- Fast lookups
- In-memory storage (no persistence)

## Usage

Mount the filesystem:
```bash
curl -X POST http://localhost:8080/api/v1/mount \
  -H "Content-Type: application/json" \
  -d '{"plugin": "kvfs", "path": "/kvfs"}'
```

Store a value:
```bash
echo "value123" | curl -X PUT \
  "http://localhost:8080/api/v1/files?path=/kvfs/mykey" \
  --data-binary @-
```

Retrieve a value:
```bash
curl "http://localhost:8080/api/v1/files?path=/kvfs/mykey"
```

List all keys:
```bash
curl "http://localhost:8080/api/v1/directories?path=/kvfs"
```

## Use Cases

- Configuration storage
- Cache storage
- Session data
- Temporary key-value storage

## Configuration

KVFS has no configuration parameters.
"#
    }

    async fn validate(&self, _config: &PluginConfig) -> Result<()> {
        Ok(())
    }

    async fn initialize(&self, _config: PluginConfig) -> Result<Box<dyn FileSystem>> {
        Ok(Box::new(KVFileSystem::new()))
    }

    fn config_params(&self) -> &[ConfigParameter] {
        &[]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Write one key in KVFS tests.
    async fn write_key(fs: &KVFileSystem, path: &str, data: &[u8]) {
        fs.write(path, data, 0, WriteFlag::Create).await.unwrap();
    }

    /// Read one key in KVFS tests.
    async fn read_key(fs: &KVFileSystem, path: &str) -> Vec<u8> {
        fs.read(path, 0, 0).await.unwrap()
    }

    #[tokio::test]
    async fn test_kvfs_basic_operations() {
        let fs = KVFileSystem::new();

        // Create and write
        write_key(&fs, "/key1", b"value1").await;

        // Read
        assert_eq!(read_key(&fs, "/key1").await, b"value1");

        // Update
        fs.write("/key1", b"value2", 0, WriteFlag::Truncate)
            .await
            .unwrap();

        assert_eq!(read_key(&fs, "/key1").await, b"value2");
    }

    #[tokio::test]
    async fn test_kvfs_list_keys() {
        let fs = KVFileSystem::new();

        write_key(&fs, "/key1", b"val1").await;
        write_key(&fs, "/key2", b"val2").await;
        write_key(&fs, "/key3", b"val3").await;

        let entries = fs.read_dir("/", None, None, None, None).await.unwrap();
        assert_eq!(entries.len(), 3);
    }

    #[tokio::test]
    async fn test_kvfs_nested_keys() {
        let fs = KVFileSystem::new();

        // Create parent "directory" first
        fs.mkdir("/user", 0o755).await.unwrap();

        write_key(&fs, "/user/123", b"alice").await;
        write_key(&fs, "/user/456", b"bob").await;

        let entries = fs.read_dir("/user", None, None, None, None).await.unwrap();
        assert_eq!(entries.len(), 2);
    }

    #[tokio::test]
    async fn test_kvfs_delete() {
        let fs = KVFileSystem::new();

        write_key(&fs, "/key1", b"value1").await;
        fs.remove("/key1").await.unwrap();

        assert!(fs.read("/key1", 0, 0).await.is_err());
    }

    #[tokio::test]
    async fn test_kvfs_rename() {
        let fs = KVFileSystem::new();

        write_key(&fs, "/oldkey", b"data").await;
        fs.rename("/oldkey", "/newkey").await.unwrap();

        assert!(fs.read("/oldkey", 0, 0).await.is_err());
        assert_eq!(read_key(&fs, "/newkey").await, b"data");
    }

    #[tokio::test]
    async fn test_kvfs_plugin() {
        let plugin = KVFSPlugin;
        assert_eq!(plugin.name(), "kvfs");

        let config = PluginConfig::single_backend("kvfs", "/kvfs", HashMap::new());

        assert!(plugin.validate(&config).await.is_ok());
        assert!(plugin.initialize(config).await.is_ok());
    }
}
