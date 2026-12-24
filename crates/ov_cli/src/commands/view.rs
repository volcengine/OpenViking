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
    // Never forward the parser's message: it can quote values from the file.
    let view: Value = serde_json::from_slice(&data)
        .map_err(|_| Error::Parse("Expected a JSON view definition".into()))?;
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
    // Only forward messages that name a mount. Other errors can echo source keys.
    let result = response.map_err(|error| match error {
        Error::Api {
            status: Some(status),
            message,
            ..
        } => {
            let safe = if message.starts_with("Mounts[")
                && !keys.iter().any(|key| message.contains(key))
            {
                &message
            } else {
                "View creation failed. Check definition and source authorization."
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
