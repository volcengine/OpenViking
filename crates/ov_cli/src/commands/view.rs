// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0

use crate::cli::ViewCommands;
use crate::client::HttpClient;
use crate::error::{Error, Result};
use crate::output::{OutputFormat, output_success};
use serde_json::{Value, json};
use std::path::PathBuf;

const VIEWS_PATH: &str = "/api/v1/views";

pub async fn dispatch(
    client: &HttpClient,
    action: ViewCommands,
    output_format: OutputFormat,
    compact: bool,
) -> Result<()> {
    let value = match action {
        ViewCommands::Create {
            file,
            source_key_env,
        } => create(client, file, source_key_env).await?,
        ViewCommands::List => client.get(VIEWS_PATH, &[]).await?,
        ViewCommands::Get { name } => {
            validate_name(&name)?;
            client.get(&format!("{VIEWS_PATH}/{name}"), &[]).await?
        }
        ViewCommands::Delete { name } => {
            validate_name(&name)?;
            client.delete(&format!("{VIEWS_PATH}/{name}"), &[]).await?
        }
    };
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

fn read_key(name: &str) -> Result<String> {
    // Never echo the argument: `--source-key-env $NAME` passes the key itself.
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            Error::Client(
                "Missing source key environment variable. Pass its name, without $".into(),
            )
        })
}

async fn create(client: &HttpClient, file: PathBuf, source_key_env: Vec<String>) -> Result<Value> {
    let data = std::fs::read(file)?;
    // Never forward the parser's message: it can quote values from the file.
    let view: Value = serde_json::from_slice(&data)
        .map_err(|_| Error::Parse("Expected a JSON view definition".into()))?;
    validate_name(view.get("Name").and_then(Value::as_str).unwrap_or_default())?;
    let keys = source_key_env
        .iter()
        .map(|name| read_key(name))
        .collect::<Result<Vec<_>>>()?;
    let body = json!({"view": view, "source_keys": keys});
    let response = client.post::<_, Value>(VIEWS_PATH, &body).await;
    if keys.is_empty() {
        return response;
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
    Ok(result)
}
