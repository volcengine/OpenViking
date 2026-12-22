// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

use crate::client::HttpClient;
use crate::error::{Error, Result};
use crate::output::{OutputFormat, output_success};
use serde_json::{Value, json};
use std::path::PathBuf;

const VIEWS_PATH: &str = "/api/v1/views";

fn show(value: Value, output_format: OutputFormat, compact: bool) -> Result<()> {
    output_success(value, output_format, compact);
    Ok(())
}

pub(crate) fn validate_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 128
        || !name.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_alphanumeric() || b == b'_' || (i > 0 && matches!(b, b'.' | b'-'))
        })
    {
        return Err(Error::Client("Invalid view name".into()));
    }
    Ok(())
}

fn definition_error(error: serde_yaml::Error) -> Error {
    // serde_yaml exposes duplicate keys only in its diagnostic. Never forward
    // the diagnostic itself: syntax errors can include values from the file.
    let message = error.to_string();
    if let Some((_, key)) = message.split_once("duplicate entry with key ") {
        for field in [
            "Name",
            "Description",
            "Mounts",
            "From",
            "To",
            "Account",
            "Access",
        ] {
            if key.starts_with(&format!("{field:?}")) {
                return Error::Client(format!("Duplicate view field: {field}"));
            }
        }
        return Error::Client("Duplicate view field".into());
    }
    Error::Parse("Expected a YAML or JSON view definition".into())
}

fn read_key(reference: &str) -> Result<String> {
    let value = if reference == "-" {
        let mut line = String::new();
        std::io::stdin().read_line(&mut line)?;
        line
    } else if let Some(name) = reference.strip_prefix("env:") {
        std::env::var(name)
            .map_err(|_| Error::Client("Missing source key environment variable".into()))?
    } else {
        return Err(Error::Client(
            "Use --source-key env:NAME or --source-key -".into(),
        ));
    };
    if value.trim().is_empty() {
        return Err(Error::Client("Empty source key".into()));
    }
    Ok(value.trim().to_owned())
}

pub async fn create(
    client: &HttpClient,
    file: PathBuf,
    source_keys: Vec<String>,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let data = std::fs::read(file)?;
    let view: Value = serde_yaml::from_slice(&data)
        .and_then(serde_yaml::from_value)
        .map_err(definition_error)?;
    validate_name(view.get("Name").and_then(Value::as_str).unwrap_or_default())?;
    let keys = source_keys
        .iter()
        .map(|key| read_key(key))
        .collect::<Result<Vec<_>>>()?;
    let body = json!({"view": view, "source_keys": keys});
    let response = client.post::<_, Value>(VIEWS_PATH, &body).await;
    if keys.is_empty() {
        return show(response?, output_format, compact);
    }
    // Only forward known messages. Validation and gateway errors can echo source keys.
    let result = response.map_err(|error| match error {
        Error::Api {
            status: Some(status),
            message,
            code,
            ..
        } => {
            let safe = match (status, code.as_deref(), message.as_str()) {
                (400, Some("INVALID_ARGUMENT"), "Use Access: ro for external mounts")
                | (403, Some("PERMISSION_DENIED"), "External mounts are read-only") => &message,
                _ => "View creation failed. Check definition and source authorization.",
            };
            Error::api_with_status(safe, status)
        }
        _ => {
            Error::Client("View creation failed. Check connection and source authorization.".into())
        }
    })?;
    let text = result.to_string();
    if keys.iter().any(|key| text.contains(key)) {
        return Err(Error::Client("Unsafe view creation response".into()));
    }
    show(result, output_format, compact)
}

pub async fn list(client: &HttpClient, output_format: OutputFormat, compact: bool) -> Result<()> {
    show(client.get(VIEWS_PATH, &[]).await?, output_format, compact)
}

pub async fn get(
    client: &HttpClient,
    name: &str,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    validate_name(name)?;
    show(
        client.get(&format!("{VIEWS_PATH}/{name}"), &[]).await?,
        output_format,
        compact,
    )
}

pub async fn delete(
    client: &HttpClient,
    name: &str,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    validate_name(name)?;
    show(
        client.delete(&format!("{VIEWS_PATH}/{name}"), &[]).await?,
        output_format,
        compact,
    )
}
