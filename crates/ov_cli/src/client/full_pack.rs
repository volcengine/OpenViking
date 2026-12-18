use std::collections::{BTreeMap, HashSet};
use std::fs::File;
use std::io::{self, BufReader};
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::{Value, json};
use zip::{CompressionMethod, ZipArchive};

use super::{Error, HttpClient, Result, TimeoutConfig};

const MANIFEST: &str = "full-dump.json";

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

fn read_manifest(reader: impl io::Read) -> Result<Manifest> {
    let manifest: Manifest = serde_json::from_reader(BufReader::new(reader))?;
    if manifest.kind != "openviking.full-dump"
        || manifest.version != 2
        || !valid_names(std::iter::once(MANIFEST).chain(manifest.files.keys().map(String::as_str)))
    {
        return Err(Error::Parse("Invalid full OVPack inventory".into()));
    }
    Ok(manifest)
}

fn valid_names<'a>(names: impl IntoIterator<Item = &'a str>) -> bool {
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
    seen.contains(MANIFEST)
        && !seen.iter().any(|name| {
            name.match_indices('/')
                .any(|(end, _)| seen.contains(&name[..end]))
        })
}

fn archive_inventory(archive: &mut ZipArchive<File>) -> Result<Vec<(String, u64)>> {
    let manifest = read_manifest(stored_entry(archive, MANIFEST)?)?;
    // Every manifest entry is looked up below. Equal counts also exclude extra ZIP entries.
    if archive.len() != manifest.files.len() + 1 {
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
    async fn upload_full_restore_file(&self, path: &Path) -> Result<String> {
        let result = self
            .create_uploader()
            .upload_file(
                path,
                "/api/v1/admin/full-restore/upload",
                &[],
                TimeoutConfig::for_upload().calculate(path)?,
            )
            .await?;
        result
            .get("temp_file_id")
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or_else(|| Error::Parse("Missing temp_file_id in response".into()))
    }

    pub async fn restore_full_dump(&self, source: &str) -> Result<Value> {
        let source_path = Path::new(source);
        let mut body = json!({});
        let mut uploads = Vec::new();
        if source_path.is_dir()
            || source_path.file_name().and_then(|name| name.to_str()) == Some(MANIFEST)
        {
            let (manifest, parts) = Self::detect_full_pack_bundle(source_path)?;
            uploads.reserve(parts.len() + 1);
            for path in std::iter::once(&manifest).chain(&parts) {
                uploads.push(self.upload_full_restore_file(path).await?);
            }
        } else {
            let mut archive = ZipArchive::new(File::open(source)?)?;
            let entries = archive_inventory(&mut archive)?;
            let staging = tempfile::tempdir()?;
            let part = staging.path().join("part");
            uploads.reserve(entries.len());
            for (name, size) in entries {
                {
                    // Never use the archive entry path as a local filesystem path.
                    let mut entry = archive.by_name(&name)?;
                    if io::copy(&mut entry, &mut File::create(&part)?)? != size {
                        return Err(Error::Parse(format!(
                            "Full OVPack entry size mismatch: {name}"
                        )));
                    }
                }
                uploads.push(self.upload_full_restore_file(&part).await?);
            }
        }
        Self::set_pack_bundle_uploads(&mut body, uploads)?;
        self.post_pack_operation(
            "/api/v1/admin/full-restore",
            body,
            false,
            false,
            "Restoring full OVPack on server",
        )
        .await
    }

    pub(super) fn detect_full_pack_bundle(source: &Path) -> Result<(PathBuf, Vec<PathBuf>)> {
        let manifest_path = if source.is_dir() {
            source.join(MANIFEST)
        } else {
            source.to_path_buf()
        };
        let manifest = read_manifest(File::open(&manifest_path)?)?;
        let directory = manifest_path
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty())
            .unwrap_or(Path::new("."))
            .to_path_buf();
        let canonical = std::fs::canonicalize(&directory)?;
        let mut paths = Vec::with_capacity(manifest.files.len());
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
            paths.push(path);
        }
        Ok((manifest_path, paths))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[test]
    fn full_dump_rejects_invalid_paths_and_zip_inventory() {
        for names in [
            vec!["../part"],
            vec!["/part"],
            vec!["a//part"],
            vec!["a/./part"],
            vec!["a/../part"],
            vec![r"a\part"],
            vec!["C:/part"],
            vec!["part\0"],
            vec![MANIFEST],
            vec!["a", "a/part"],
        ] {
            let files: BTreeMap<_, _> = names
                .into_iter()
                .map(|name| (name, json!({"size": 0})))
                .collect();
            let manifest =
                json!({"kind": "openviking.full-dump", "version": 2, "files": files}).to_string();
            assert!(read_manifest(manifest.as_bytes()).is_err(), "{manifest}");
        }

        let dir = tempfile::tempdir().unwrap();
        for parts in [vec!["other"], vec!["part", "extra"], vec![]] {
            let path = dir.path().join("dump.zip");
            let mut writer = zip::ZipWriter::new(File::create(&path).unwrap());
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(CompressionMethod::Stored);
            writer.start_file(MANIFEST, options).unwrap();
            writer
                .write_all(
                    br#"{"kind":"openviking.full-dump","version":2,"files":{"part":{"size":0}}}"#,
                )
                .unwrap();
            for part in parts {
                writer.start_file(part, options).unwrap();
            }
            writer.finish().unwrap();
            assert!(
                archive_inventory(&mut ZipArchive::new(File::open(path).unwrap()).unwrap())
                    .is_err()
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn full_dump_rejects_directory_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::NamedTempFile::new().unwrap();
        std::fs::write(
            root.path().join(MANIFEST),
            br#"{"kind":"openviking.full-dump","version":2,"files":{"part":{"size":0}}}"#,
        )
        .unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("part")).unwrap();
        assert!(HttpClient::detect_full_pack_bundle(root.path()).is_err());
    }
}
