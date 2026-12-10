use crate::client::HttpClient;
use crate::error::{Error, Result};
use crate::output::OutputFormat;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::io::Write;
use std::path::Path;

/// Print the requested line range; propagate request and output errors to the CLI.
pub async fn read(
    client: &HttpClient,
    uri: &str,
    offset: i64,
    limit: i64,
    with_meta: bool,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let content = client.read_profiled(uri, offset, limit, with_meta).await?;
    if with_meta {
        crate::output::output_success(content, output_format, compact);
        Ok(())
    } else {
        output_content_result(content, output_format, compact)
    }
}

pub async fn abstract_content(
    client: &HttpClient,
    uri: &str,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let content = client.abstract_content_profiled(uri).await?;
    output_content_result(content, output_format, compact)
}

pub async fn overview(
    client: &HttpClient,
    uri: &str,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let content = client.overview_profiled(uri).await?;
    output_content_result(content, output_format, compact)
}

pub async fn write(
    client: &HttpClient,
    uri: &str,
    content: &str,
    mode: &str,
    wait: bool,
    use_snapshot: bool,
    processing_mode: &str,
    defer_processing: bool,
    tags: Vec<String>,
    tag_mode: &str,
    acl: Option<serde_json::Value>,
    expected_timestamp_version: Option<u64>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client
        .write(
            uri,
            content,
            mode,
            wait,
            use_snapshot,
            processing_mode,
            defer_processing,
            tags,
            tag_mode,
            acl,
            expected_timestamp_version,
        )
        .await?;
    crate::output::output_success(result, output_format, compact);
    Ok(())
}

/// One target of a batch write, resolved to an absolute URI and a payload.
pub struct BatchTarget {
    pub uri: String,
    pub content: Option<String>,
    pub content_base64: Option<String>,
    pub mode: String,
    pub tags: Option<Vec<String>>,
    pub tag_mode: Option<String>,
    pub if_absent: bool,
    pub resolve_conflicts: bool,
    pub acl: Option<Value>,
    pub expected_sha256: Option<String>,
    pub expected_timestamp_version: Option<u64>,
}

impl BatchTarget {
    fn into_operation(self) -> Value {
        let mut operation = json!({"uri": self.uri, "mode": self.mode});
        // The server requires exactly one of content or content_base64.
        match (self.content, self.content_base64) {
            (Some(text), _) => operation["content"] = json!(text),
            (None, Some(encoded)) => operation["content_base64"] = json!(encoded),
            (None, None) => {}
        }
        if let Some(tags) = self.tags {
            operation["tags"] = json!(tags);
        }
        if let Some(tag_mode) = self.tag_mode {
            operation["tag_mode"] = json!(tag_mode);
        }
        if self.if_absent {
            operation["if_absent"] = json!(true);
        }
        if self.resolve_conflicts {
            operation["resolve_conflicts"] = json!(true);
        }
        if let Some(acl) = self.acl {
            operation["acl"] = acl;
        }
        if let Some(sha256) = self.expected_sha256 {
            operation["expected_sha256"] = json!(sha256);
        }
        if let Some(version) = self.expected_timestamp_version {
            operation["expected_timestamp_version"] = json!(version);
        }
        operation
    }
}

/// Join a manifest-relative path onto the batch root, keeping an absolute URI as given.
fn absolute_target(root_uri: &str, path: &str) -> String {
    if path.contains("://") || path.starts_with('/') {
        return path.to_string();
    }
    format!("{}/{}", root_uri.trim_end_matches('/'), path.trim_start_matches('/'))
}

/// Read a batch manifest from a file or stdin and resolve every target against the root.
pub fn load_batch_manifest(manifest: Option<&str>, root_override: Option<&str>) -> Result<(String, Vec<BatchTarget>)> {
    let raw = match manifest {
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| Error::Client(format!("Failed to read --manifest: {}", e)))?,
        None => {
            let mut buffer = String::new();
            std::io::Read::read_to_string(&mut std::io::stdin(), &mut buffer)
                .map_err(|e| Error::Client(format!("Failed to read the batch manifest from stdin: {}", e)))?;
            buffer
        }
    };
    let parsed: Value = serde_json::from_str(&raw)
        .map_err(|e| Error::Client(format!("Batch manifest is not valid JSON: {}", e)))?;
    let root_uri = root_override
        .map(str::to_string)
        .or_else(|| parsed.get("root_uri").and_then(Value::as_str).map(str::to_string))
        .ok_or_else(|| Error::Client("Batch manifest needs root_uri or --root-uri".into()))?;
    let operations = parsed
        .get("operations")
        .and_then(Value::as_array)
        .ok_or_else(|| Error::Client("Batch manifest needs an operations array".into()))?;
    if operations.is_empty() {
        return Err(Error::Client("Batch manifest operations must not be empty".into()));
    }

    let mut targets = Vec::with_capacity(operations.len());
    for (index, item) in operations.iter().enumerate() {
        if let Some(unknown) = item.as_object().and_then(|object| object.keys().find(|key| {
            !matches!(
                key.as_str(),
                "path" | "uri" | "content" | "content_base64" | "from_file" | "mode" | "tags"
                    | "tag_mode" | "if_absent" | "resolve_conflicts" | "acl" | "expected_sha256"
                    | "expected_timestamp_version"
            )
        })) {
            return Err(Error::Client(format!(
                "Batch manifest operations[{}] has unsupported field {}",
                index, unknown
            )));
        }
        let path = item
            .get("uri")
            .and_then(Value::as_str)
            .or_else(|| item.get("path").and_then(Value::as_str))
            .ok_or_else(|| Error::Client(format!("Batch manifest operations[{}] needs uri or path", index)))?;
        let from_file = item.get("from_file").and_then(Value::as_str);
        let content = match item.get("content").and_then(Value::as_str) {
            Some(text) => Some(text.to_string()),
            None => match from_file {
                Some(path) => Some(
                    std::fs::read_to_string(path)
                        .map_err(|e| Error::Client(format!("Failed to read {}: {}", path, e)))?,
                ),
                None => None,
            },
        };
        let content_base64 = item.get("content_base64").and_then(Value::as_str).map(str::to_string);
        if content.is_none() && content_base64.is_none() {
            return Err(Error::Client(format!(
                "Batch manifest operations[{}] needs content, content_base64 or from_file",
                index
            )));
        }
        targets.push(BatchTarget {
            uri: absolute_target(&root_uri, path),
            content,
            content_base64,
            mode: item
                .get("mode")
                .and_then(Value::as_str)
                .unwrap_or("replace")
                .to_string(),
            tags: item.get("tags").and_then(Value::as_array).map(|values| {
                values.iter().filter_map(Value::as_str).map(str::to_string).collect()
            }),
            tag_mode: item.get("tag_mode").and_then(Value::as_str).map(str::to_string),
            if_absent: item.get("if_absent").and_then(Value::as_bool).unwrap_or(false),
            resolve_conflicts: item.get("resolve_conflicts").and_then(Value::as_bool).unwrap_or(false),
            acl: item.get("acl").cloned(),
            expected_sha256: item.get("expected_sha256").and_then(Value::as_str).map(str::to_string),
            expected_timestamp_version: item
                .get("expected_timestamp_version")
                .and_then(Value::as_u64),
        });
    }
    Ok((root_uri, targets))
}

#[allow(clippy::too_many_arguments)]
pub async fn batch_write(
    client: &HttpClient,
    root_uri: &str,
    targets: Vec<BatchTarget>,
    wait: bool,
    use_snapshot: bool,
    processing_mode: &str,
    defer_processing: bool,
    skip_conflicts: bool,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let operations = targets.into_iter().map(BatchTarget::into_operation).collect();
    let result = client
        .batch_write(
            root_uri,
            operations,
            wait,
            use_snapshot,
            processing_mode,
            defer_processing,
            skip_conflicts,
        )
        .await?;
    crate::output::output_success(result, output_format, compact);
    Ok(())
}

pub async fn set_tags(
    client: &HttpClient,
    uri: &str,
    tags: Vec<String>,
    mode: &str,
    recursive: bool,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.set_tags(uri, tags, mode, recursive).await?;
    output_set_tags_result(result, output_format, compact);
    Ok(())
}

pub async fn batch_set_tags(
    client: &HttpClient,
    uris: &[String],
    tags: Vec<String>,
    mode: &str,
    recursive: bool,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.batch_set_tags(uris, tags, mode, recursive).await?;
    crate::output::output_success(result, output_format, compact);
    Ok(())
}

pub async fn reindex(
    client: &HttpClient,
    uri: &str,
    mode: &str,
    wait: bool,
    force: bool,
    tags: Vec<String>,
    tag_mode: &str,
    recursive: bool,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client
        .reindex(uri, mode, wait, force, tags, tag_mode, recursive)
        .await?;
    crate::output::output_success(result, output_format, compact);
    Ok(())
}

pub async fn get(client: &HttpClient, uri: &str, local_path: &str) -> Result<()> {
    // Check if target path already exists
    let path = Path::new(local_path);
    if path.exists() {
        return Err(crate::error::Error::Client(format!(
            "File already exists: {}",
            local_path
        )));
    }

    // Ensure parent directory exists
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }

    // Download file
    let bytes = client.get_bytes(uri).await?;

    // Write to local file
    let mut file = create_download_target(path, local_path)?;
    file.write_all(&bytes)?;
    file.flush()?;

    println!("Downloaded {} bytes to {}", bytes.len(), local_path);
    Ok(())
}

fn create_download_target(path: &Path, local_path: &str) -> Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::AlreadyExists {
                crate::error::Error::Client(format!("File already exists: {local_path}"))
            } else {
                crate::error::Error::Io(error)
            }
        })
}

fn output_content_result(result: Value, output_format: OutputFormat, compact: bool) -> Result<()> {
    if let Some(is_error) = crate::output::output_tool_result(&result, output_format, compact) {
        return if is_error {
            Err(Error::AlreadyReported)
        } else {
            Ok(())
        };
    }

    match output_format {
        OutputFormat::Json => crate::output::output_success(result, output_format, compact),
        OutputFormat::Table => {
            if let Some(rendered) = crate::output::render_profiled_scalar_result(&result) {
                println!("{}", rendered);
            } else if let Some(content) = result.as_str() {
                println!("{}", content);
            } else {
                crate::output::output_success(result, output_format, compact);
            }
        }
    }
    Ok(())
}

fn output_set_tags_result(result: Value, output_format: OutputFormat, compact: bool) {
    match output_format {
        OutputFormat::Json => crate::output::output_success(result, output_format, compact),
        OutputFormat::Table => {
            if let Some(rendered) = render_set_tags_result_for_table(&result) {
                println!("{rendered}");
            } else {
                crate::output::output_success(result, output_format, compact);
            }
        }
    }
}

fn render_set_tags_result_for_table(result: &Value) -> Option<String> {
    let obj = result.as_object()?;
    let uri = obj.get("uri")?.as_str()?;

    let tags = obj
        .get("tags")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ")
        })
        .unwrap_or_default();

    let updated_uris = obj
        .get("updated_uris")
        .and_then(Value::as_array)
        .map(|items| {
            let unique = items
                .iter()
                .filter_map(Value::as_str)
                .collect::<BTreeSet<_>>();
            let count = unique.len();
            if count == 0 {
                String::new()
            } else if count == 1 {
                unique.into_iter().next().unwrap_or_default().to_string()
            } else {
                let lines = unique
                    .into_iter()
                    .map(|item| format!("- {item}"))
                    .collect::<Vec<_>>()
                    .join("\n");
                format!("{count} updates\n{lines}")
            }
        })
        .unwrap_or_default();

    let display = json!({
        "uri": uri,
        "tags": tags,
        "updated_uris": updated_uris,
        "mode": obj.get("mode").cloned().unwrap_or(Value::Null),
        "success_count": obj.get("success_count").cloned().unwrap_or(Value::Null),
        "skipped_count": obj.get("skipped_count").cloned().unwrap_or(Value::Null),
        "failed_count": obj.get("failed_count").cloned().unwrap_or(Value::Null),
        "tags_updated": obj.get("tags_updated").cloned().unwrap_or(Value::Null),
    });

    crate::output::render_table_with_optional_profile(&display, true)
}

#[cfg(test)]
mod tests {
    use crate::error::Error;
    use serde_json::json;

    fn strip_ansi(input: &str) -> String {
        let mut output = String::with_capacity(input.len());
        let mut chars = input.chars().peekable();

        while let Some(ch) = chars.next() {
            if ch == '\u{1b}' && chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if next.is_ascii_alphabetic() {
                        break;
                    }
                }
                continue;
            }
            output.push(ch);
        }
        output
    }

    #[test]
    fn table_output_renders_profiled_scalar_content() {
        let result = json!({
            "result": "content",
            "profile": [
                "line one",
                "line two"
            ]
        });

        let rendered = crate::output::render_profiled_scalar_result(&result);

        assert_eq!(
            rendered,
            Some(["content", "", "profile", "line one", "line two", "",].join("\n"))
        );
    }

    #[test]
    fn table_output_renders_set_tags_uri_and_updated_uris() {
        let result = json!({
            "uri": "viking://resources/demo/doc.md",
            "updated_uris": [
                "viking://resources/demo/doc.md",
                "viking://resources/demo/doc.md",
                "viking://resources/demo/doc.md/doc_v2.md"
            ],
            "tags": ["team=test"],
            "mode": "replace",
            "success_count": 3,
            "skipped_count": 0,
            "failed_count": 0,
            "tags_updated": true
        });

        let rendered =
            super::render_set_tags_result_for_table(&result).map(|value| strip_ansi(&value));

        assert_eq!(
            rendered,
            Some(
                [
                    "uri            viking://resources/demo/doc.md",
                    "tags           team=test",
                    "updated_uris   2 updates",
                    "- viking://resources/demo/doc.md",
                    "- viking://resources/demo/doc.md/doc_v2.md",
                    "mode           replace",
                    "success_count  3",
                    "skipped_count  0",
                    "failed_count   0",
                    "tags_updated   true",
                ]
                .join("\n")
                    + "\n"
            )
        );
    }

    #[test]
    fn download_target_creation_does_not_truncate_an_existing_file() {
        let dir = tempfile::tempdir().expect("tempdir should be created");
        let path = dir.path().join("result.bin");
        std::fs::write(&path, b"existing").expect("fixture should be written");

        let error = super::create_download_target(&path, &path.to_string_lossy())
            .expect_err("existing targets must be rejected atomically");

        assert!(matches!(error, Error::Client(_)));
        assert_eq!(
            std::fs::read(&path).expect("existing file should remain readable"),
            b"existing"
        );
    }
}

#[cfg(test)]
mod batch_manifest_tests {
    use super::*;
    use std::io::Write;

    fn manifest_file(body: &str) -> tempfile::NamedTempFile {
        let mut file = tempfile::NamedTempFile::new().expect("temp manifest");
        file.write_all(body.as_bytes()).expect("write manifest");
        file
    }

    #[test]
    fn batch_manifest_resolves_relative_paths_against_the_root() {
        let page = tempfile::NamedTempFile::new().expect("temp page");
        std::fs::write(page.path(), "# Title\n").expect("write page");
        let manifest = manifest_file(&format!(
            r#"{{"root_uri":"viking://resources/wiki","operations":[{{"path":"concept/A.md","from_file":"{}","mode":"create","tags":["has_conflict=false"],"tag_mode":"append"}}]}}"#,
            page.path().display()
        ));
        let (root, targets) = load_batch_manifest(Some(&manifest.path().display().to_string()), None)
            .expect("manifest should parse");
        assert_eq!(root, "viking://resources/wiki");
        assert_eq!(targets[0].uri, "viking://resources/wiki/concept/A.md");
        assert_eq!(targets[0].content.as_deref(), Some("# Title\n"));
        assert_eq!(targets[0].mode, "create");
        assert_eq!(targets[0].tag_mode.as_deref(), Some("append"));
    }

    #[test]
    fn batch_manifest_keeps_absolute_targets_and_cli_root_override() {
        let manifest = manifest_file(
            r#"{"root_uri":"viking://resources/other","operations":[{"uri":"viking://resources/wiki/a.md","content":"x"}]}"#,
        );
        let (root, targets) = load_batch_manifest(
            Some(&manifest.path().display().to_string()),
            Some("viking://resources/wiki"),
        )
        .expect("manifest should parse");
        assert_eq!(root, "viking://resources/wiki");
        assert_eq!(targets[0].uri, "viking://resources/wiki/a.md");
    }

    #[test]
    fn batch_manifest_rejects_unknown_fields_and_missing_payloads() {
        let unknown = manifest_file(
            r#"{"root_uri":"viking://r","operations":[{"path":"a.md","content":"x","contnet":"typo"}]}"#,
        );
        assert!(load_batch_manifest(Some(&unknown.path().display().to_string()), None).is_err());

        let empty = manifest_file(r#"{"root_uri":"viking://r","operations":[{"path":"a.md"}]}"#);
        assert!(load_batch_manifest(Some(&empty.path().display().to_string()), None).is_err());

        let no_root = manifest_file(r#"{"operations":[{"path":"a.md","content":"x"}]}"#);
        assert!(load_batch_manifest(Some(&no_root.path().display().to_string()), None).is_err());
    }
}
