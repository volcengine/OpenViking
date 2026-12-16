use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader};
use std::path::Path;

use serde::Deserialize;
use serde_json::{Value, json};
use zip::{CompressionMethod, ZipArchive, ZipWriter, write::SimpleFileOptions};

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

#[derive(Deserialize)]
struct Manifest {
    kind: String,
    version: u64,
    files: BTreeMap<String, Part>,
}

#[derive(Deserialize)]
struct Part {
    size: u64,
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

fn archive_inventory(archive: &mut ZipArchive<File>) -> Result<Vec<(String, u64)>> {
    let manifest: Manifest = {
        let entry = stored_entry(archive, MANIFEST)?;
        serde_json::from_reader(BufReader::new(entry))?
    };
    if manifest.kind != "openviking.full-dump"
        || manifest.version != 1
        || manifest.files.contains_key(MANIFEST)
        || archive.len() != manifest.files.len() + 1
        || !valid_names(archive.file_names())
    {
        return Err(Error::Parse("Invalid full OVPack inventory".into()));
    }
    let mut entries = Vec::with_capacity(archive.len());
    for name in std::iter::once(MANIFEST).chain(manifest.files.keys().map(String::as_str)) {
        let entry = stored_entry(archive, name)?;
        if manifest
            .files
            .get(name)
            .is_some_and(|part| part.size != entry.size())
        {
            return Err(Error::Parse(format!(
                "Full OVPack entry size mismatch: {name}"
            )));
        }
        entries.push((name.to_owned(), entry.size()));
    }
    Ok(entries)
}

fn stored_entry<'a>(
    archive: &'a mut ZipArchive<File>,
    name: &str,
) -> Result<zip::read::ZipFile<'a>> {
    let entry = archive.by_name(name)?;
    if !entry.is_file()
        || entry
            .unix_mode()
            .is_some_and(|mode| !matches!(mode & 0o170_000, 0 | 0o100_000))
        || entry.compression() != CompressionMethod::Stored
        || entry.size() != entry.compressed_size()
    {
        return Err(Error::Parse(format!("Invalid full OVPack entry: {name}")));
    }
    Ok(entry)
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

    pub async fn restore_full_dump(&self, source: &str) -> Result<Value> {
        let source_path = Path::new(source);
        if source_path.is_dir()
            || source_path.file_name().and_then(|name| name.to_str()) == Some(MANIFEST)
        {
            return self.restore_full_dump_directory(source_path).await;
        }
        let mut archive = ZipArchive::new(File::open(source)?)?;
        let entries = archive_inventory(&mut archive)?;
        let staging = tempfile::tempdir()?;
        let part = staging.path().join("part");
        let mut files = Vec::with_capacity(entries.len());
        for (name, size) in entries {
            {
                // The archive path goes only to the server, never to the local filesystem.
                let mut entry = archive.by_name(&name)?;
                if io::copy(&mut entry, &mut File::create(&part)?)? != size {
                    return Err(Error::Parse(format!(
                        "Full OVPack entry size mismatch: {name}"
                    )));
                }
            }
            files.push((name, self.upload_full_dump_part(&part).await?));
        }
        self.submit_full_dump_uploads(files).await
    }

    async fn upload_full_dump_part(&self, path: &Path) -> Result<String> {
        let uploaded = self
            .create_uploader()
            .upload_file(
                path,
                "/api/v1/resources/temp_upload",
                &[("upload_mode", "shared"), ("purpose", "full_dump")],
                self.timeout
                    .max(TimeoutConfig::for_upload().calculate(path)?),
            )
            .await?;
        uploaded["temp_file_id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| Error::Parse("Missing full dump upload ID".into()))
    }

    async fn restore_full_dump_directory(&self, source: &Path) -> Result<Value> {
        let manifest_path = if source.is_dir() {
            source.join(MANIFEST)
        } else {
            source.to_path_buf()
        };
        let manifest: Manifest =
            serde_json::from_reader(BufReader::new(File::open(&manifest_path)?))?;
        if manifest.kind != "openviking.full-dump"
            || manifest.version != 1
            || manifest.files.contains_key(MANIFEST)
            || !valid_names(
                std::iter::once(MANIFEST).chain(manifest.files.keys().map(String::as_str)),
            )
        {
            return Err(Error::Parse("Invalid full OVPack inventory".into()));
        }
        let directory = manifest_path
            .parent()
            .unwrap_or(Path::new("."))
            .to_path_buf();
        let canonical = std::fs::canonicalize(&directory)?;
        let mut paths = vec![(MANIFEST.to_owned(), manifest_path)];
        for (name, metadata) in manifest.files {
            let path = directory.join(&name);
            if !path.is_file()
                || !std::fs::canonicalize(&path)?.starts_with(&canonical)
                || std::fs::metadata(&path)?.len() != metadata.size
            {
                return Err(Error::Parse(format!(
                    "Missing or invalid full OVPack file: {name}"
                )));
            }
            paths.push((name, path));
        }
        let mut files = Vec::with_capacity(paths.len());
        for (name, path) in paths {
            files.push((name, self.upload_full_dump_part(&path).await?));
        }
        self.submit_full_dump_uploads(files).await
    }

    async fn submit_full_dump_uploads(&self, files: Vec<(String, String)>) -> Result<Value> {
        let manifest_id = &files[0].1;
        let part_ids: Vec<_> = files.iter().skip(1).map(|(_, id)| id).collect();
        self.post(
            "/api/v1/pack/restore",
            &json!({
                "full": true, "wait": false,
                "manifest_temp_file_id": manifest_id, "part_temp_file_ids": part_ids,
            }),
        )
        .await
    }
}
