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
        if source_path.is_dir()
            || source_path.file_name().and_then(|name| name.to_str()) == Some(MANIFEST)
        {
            let (manifest, parts) = Self::detect_full_pack_bundle(source_path)?;
            let mut uploads = Vec::with_capacity(parts.len() + 1);
            for path in std::iter::once(&manifest).chain(&parts) {
                uploads.push(self.upload_full_restore_file(path).await?);
            }
            Self::set_pack_bundle_uploads(&mut body, uploads)?;
        } else {
            let mut archive = ZipArchive::new(File::open(source)?)?;
            let entries = archive_inventory(&mut archive)?;
            let staging = tempfile::tempdir()?;
            let part = staging.path().join("part");
            let mut uploads = Vec::with_capacity(entries.len());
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
            Self::set_pack_bundle_uploads(&mut body, uploads)?;
        }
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

    #[test]
    fn bare_manifest_name() {
        if std::env::var_os("OV_TEST_BARE_MANIFEST").is_some() {
            for source in [MANIFEST, "./full-dump.json", "."] {
                let (_, parts) = HttpClient::detect_full_pack_bundle(Path::new(source)).unwrap();
                assert!(parts.is_empty());
            }
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        std::fs::write(
            directory.path().join(MANIFEST),
            r#"{"kind":"openviking.full-dump","version":1,"files":{}}"#,
        )
        .unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "client::full_pack::tests::bare_manifest_name"])
            .env("OV_TEST_BARE_MANIFEST", "1")
            .current_dir(directory.path())
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stdout)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
    }
}
