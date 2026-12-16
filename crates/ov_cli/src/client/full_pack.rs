use std::collections::HashSet;
use std::fs::File;
use std::io;
use std::path::Path;

use serde::Deserialize;
use serde_json::{Value, json};
use zip::{CompressionMethod, ZipWriter, write::SimpleFileOptions};

use super::{DownloadLimiter, Error, HttpClient, Result, TimeoutConfig};

const MANIFEST: &str = "full-dump.json";

#[derive(Deserialize)]
struct Index {
    files: Vec<Artifact>,
}

#[derive(Deserialize)]
struct Artifact {
    path: String,
    size: u64,
    sha256: String,
}

fn valid_names<'a>(names: impl IntoIterator<Item = &'a str>) -> bool {
    valid_transfer_names(names, MANIFEST)
}

fn valid_transfer_names<'a>(names: impl IntoIterator<Item = &'a str>, manifest: &str) -> bool {
    let mut seen = HashSet::new();
    for name in names {
        if name.len() > 1024
            || !seen.insert(name)
            || name.split('/').any(|part| {
                part.is_empty()
                    || matches!(part, "." | "..")
                    || !part
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_.@-".contains(&b))
            })
        {
            return false;
        }
    }
    seen.contains(manifest)
        && !seen.iter().any(|name| {
            name.match_indices('/')
                .any(|(end, _)| seen.contains(&name[..end]))
        })
}

impl HttpClient {
    /// Download either account or full backup files through the shared task endpoints.
    pub async fn download_ovpack_task(&self, task_id: &str, to: &str) -> Result<Value> {
        let task_id = uuid::Uuid::parse_str(task_id)
            .map_err(|_| Error::Client("Invalid OVPack task ID".into()))?;
        let endpoint = format!("/api/v1/pack/download/{task_id}");
        let index: Index = self.get(&endpoint, &[]).await?;
        let manifest = index
            .files
            .first()
            .map(|file| file.path.as_str())
            .ok_or_else(|| Error::Parse("Missing OVPack manifest".into()))?;
        if !matches!(manifest, MANIFEST | "manifest.json")
            || !valid_transfer_names(index.files.iter().map(|file| file.path.as_str()), manifest)
        {
            return Err(Error::Parse("Invalid OVPack file index".into()));
        }
        if manifest == MANIFEST
            && Path::new(to).extension().and_then(|ext| ext.to_str()) == Some("ovpack")
        {
            return self
                .download_full_dump_index(&task_id.to_string(), to, index)
                .await;
        }
        let target = Path::new(to);
        if target.symlink_metadata().is_ok() {
            return Err(Error::Client("OVPack output path already exists".into()));
        }
        let parent = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        tokio::fs::create_dir_all(parent).await?;
        let staging = tempfile::tempdir_in(parent)?;
        let mut limiter = DownloadLimiter::new(self.pack_download_bytes_per_second);
        for (position, file) in index.files.iter().enumerate() {
            let path = staging.path().join(&file.path);
            tokio::fs::create_dir_all(path.parent().unwrap()).await?;
            let suffix = if position == 0 {
                "manifest".to_owned()
            } else {
                format!("parts/{position}")
            };
            self.download_pack_artifact_with_retry(
                &format!("{endpoint}/{suffix}"),
                &path,
                Some(&file.sha256),
                &mut limiter,
            )
            .await?;
            if tokio::fs::metadata(&path).await?.len() != file.size {
                return Err(Error::Parse(format!(
                    "OVPack file size mismatch: {}",
                    file.path
                )));
            }
        }
        // Publish a complete directory; failed downloads leave no partial result.
        tokio::fs::rename(staging.path(), target).await?;
        Ok(
            json!({"task_id": task_id.to_string(), "directory": to, "file_count": index.files.len()}),
        )
    }

    pub async fn download_full_dump(&self, task_id: &str, to: &str) -> Result<Value> {
        let task_id = uuid::Uuid::parse_str(task_id)
            .map_err(|_| Error::Client("Invalid full dump task ID".into()))?;
        let index: Index = self
            .get(&format!("/api/v1/pack/download/{task_id}"), &[])
            .await?;
        self.download_full_dump_index(&task_id.to_string(), to, index)
            .await
    }

    async fn download_full_dump_index(
        &self,
        task_id: &str,
        to: &str,
        index: Index,
    ) -> Result<Value> {
        let target = Path::new(to);
        if target.extension().and_then(|ext| ext.to_str()) != Some("ovpack") {
            return Err(Error::Client(
                "Full backup output must end in .ovpack".into(),
            ));
        }
        if target.symlink_metadata().is_ok() {
            return Err(Error::Client(
                "Full backup output path already exists".into(),
            ));
        }
        let endpoint = format!("/api/v1/pack/download/{task_id}");
        if !valid_names(index.files.iter().map(|file| file.path.as_str())) {
            return Err(Error::Parse("Invalid full dump file index".into()));
        }
        let parent = target
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        tokio::fs::create_dir_all(parent).await?;
        let output = tempfile::NamedTempFile::new_in(parent)?;
        let staging = tempfile::tempdir_in(parent)?;
        let part = staging.path().join("part");
        let mut archive = ZipWriter::new(output.reopen()?);
        let mut limiter = DownloadLimiter::new(self.pack_download_bytes_per_second);
        for (position, file) in index.files.into_iter().enumerate() {
            self.download_pack_artifact_with_retry(
                &if position == 0 {
                    format!("{endpoint}/manifest")
                } else {
                    format!("{endpoint}/parts/{position}")
                },
                &part,
                Some(&file.sha256),
                &mut limiter,
            )
            .await?;
            let mut input = File::open(&part)?;
            if input.metadata()?.len() != file.size {
                return Err(Error::Parse(format!(
                    "Full dump file size mismatch: {}",
                    file.path
                )));
            }
            archive.start_file(
                file.path,
                SimpleFileOptions::default()
                    .compression_method(CompressionMethod::Stored)
                    .large_file(file.size >= u32::MAX.into()),
            )?;
            io::copy(&mut input, &mut archive)?;
        }
        archive.finish()?;
        output.persist_noclobber(target).map_err(|err| err.error)?;
        Ok(json!({"task_id": task_id.to_string(), "path": to}))
    }
}
