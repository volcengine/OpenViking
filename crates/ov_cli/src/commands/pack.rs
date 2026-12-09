use crate::client::HttpClient;
use crate::error::{Error, Result};
use crate::output::{OutputFormat, output_success};

fn output_path(to: Option<&str>, wait: bool) -> Result<Option<&str>> {
    match (wait, to) {
        (true, None) => Err(Error::Client(
            "An output path is required when waiting for OVPack".into(),
        )),
        (false, Some(_)) => Err(Error::Client(
            "Omit the output path with --wait false".into(),
        )),
        _ => Ok(to),
    }
}

pub async fn export(
    client: &HttpClient,
    uri: &str,
    to: Option<&str>,
    include_vectors: bool,
    max_part_size: Option<u64>,
    wait: bool,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let mut result = client
        .export_ovpack(
            uri,
            output_path(to, wait)?,
            include_vectors,
            max_part_size,
            matches!(format, OutputFormat::Table),
        )
        .await?;
    if let Some(file) = result["file"].as_str() {
        result["message"] = serde_json::json!(format!("Successfully exported to {file}"));
    } else if let Some(dir) = result["directory"].as_str() {
        let total_parts = result["total_parts"].as_u64().unwrap_or(0);
        result["message"] = serde_json::json!(format!(
            "Successfully exported {total_parts} part(s) to {dir}"
        ));
    }

    output_success(&result, format, compact);
    Ok(())
}

pub async fn backup(
    client: &HttpClient,
    to: Option<&str>,
    include_vectors: bool,
    include_account: bool,
    max_part_size: Option<u64>,
    wait: bool,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    if include_account && !wait {
        return Err(Error::Client(
            "--include-account requires --wait true".into(),
        ));
    }
    let to = output_path(to, wait)?;
    let mut result = if include_account {
        let to = to.ok_or_else(|| {
            Error::Client("--include-account requires an output directory and --wait true".into())
        })?;
        client
            .backup_with_account(
                to,
                include_vectors,
                max_part_size,
                matches!(format, OutputFormat::Table),
            )
            .await?
    } else {
        client
            .backup_ovpack(
                to,
                include_vectors,
                max_part_size,
                matches!(format, OutputFormat::Table),
            )
            .await?
    };
    if include_account {
        result["message"] = serde_json::json!(format!(
            "Successfully backed up account and data to {}",
            result["directory"].as_str().unwrap_or("")
        ));
    } else if let Some(file) = result["file"].as_str() {
        result["message"] = serde_json::json!(format!("Successfully backed up to {file}"));
    } else if let Some(dir) = result["directory"].as_str() {
        let total_parts = result["total_parts"].as_u64().unwrap_or(0);
        result["message"] = serde_json::json!(format!(
            "Successfully backed up {total_parts} part(s) to {dir}"
        ));
    }

    output_success(&result, format, compact);
    Ok(())
}

pub async fn import(
    client: &HttpClient,
    file_path: &str,
    target: &str,
    on_conflict: Option<&str>,
    vector_mode: Option<&str>,
    wait: bool,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client
        .import_ovpack(
            file_path,
            target,
            on_conflict,
            vector_mode,
            wait,
            matches!(format, OutputFormat::Table),
        )
        .await?;
    output_success(&result, format, compact);
    Ok(())
}

pub async fn restore(
    client: &HttpClient,
    file_path: &str,
    on_conflict: Option<&str>,
    vector_mode: Option<&str>,
    wait: bool,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client
        .restore_ovpack(
            file_path,
            on_conflict,
            vector_mode,
            wait,
            matches!(format, OutputFormat::Table),
        )
        .await?;
    output_success(&result, format, compact);
    Ok(())
}

pub async fn backup_account(
    client: &HttpClient,
    to: &str,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.backup_account(to).await?;
    output_success(&result, format, compact);
    Ok(())
}

pub async fn restore_account(
    client: &HttpClient,
    file_path: &str,
    format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let result = client.restore_account(file_path).await?;
    output_success(&result, format, compact);
    Ok(())
}
