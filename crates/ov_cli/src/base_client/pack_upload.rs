use std::io::{ErrorKind, SeekFrom, Write};
use std::path::Path;
use std::time::Duration;

use reqwest::multipart::{Form, Part};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::fs::File;
use tokio::io::{AsyncReadExt, AsyncSeekExt};

use super::{FileUploader, ProgressGuard, TimeoutConfig};
use crate::error::{Error, Result};

const PART_SIZE: u64 = 8 * 1024 * 1024;
const UPLOAD_PATH: &str = "/api/v1/resources/temp_upload";

#[derive(Deserialize)]
struct UploadProgress {
    upload_id: String,
    size: u64,
    part_size: u64,
    sha256: String,
    uploaded_parts: Vec<u64>,
    temp_file_id: Option<String>,
}

impl FileUploader<'_> {
    pub(crate) async fn upload_pack_file(
        &self,
        path: &Path,
        show_progress: bool,
    ) -> Result<String> {
        let size = tokio::fs::metadata(path).await?.len();
        if size > PART_SIZE && self.upload_mode.as_deref() != Some("local") {
            if let Some(cache) =
                dirs::home_dir().map(|home| home.join(".openviking/ovpack-uploads"))
            {
                if tokio::fs::create_dir_all(&cache).await.is_ok() {
                    if let Some(id) = self
                        .upload_pack_in_parts(path, size, &cache, show_progress)
                        .await?
                    {
                        return Ok(id);
                    }
                }
            }
        }

        if show_progress {
            self.upload_temp_file_with_progress(path, false).await
        } else {
            self.upload_temp_file(path).await
        }
    }

    async fn upload_pack_in_parts(
        &self,
        path: &Path,
        size: u64,
        cache: &Path,
        show_progress: bool,
    ) -> Result<Option<String>> {
        let mut file = File::open(path).await?;
        let mut digest = Sha256::new();
        let mut buffer = vec![0; 128 * 1024];
        loop {
            let count = file.read(&mut buffer).await?;
            if count == 0 {
                break;
            }
            digest.update(&buffer[..count]);
        }
        let archive_sha256 = hex::encode(digest.finalize());

        let mut headers = self.client.headers_for_uncloneable_request().await?;
        headers.remove(reqwest::header::CONTENT_TYPE);
        // A checkpoint belongs to this file, server, and authenticated identity.
        let mut key = Sha256::new();
        key.update(self.client.base_url.as_bytes());
        for name in [
            "x-api-key",
            "authorization",
            "x-openviking-account",
            "x-openviking-user",
        ] {
            key.update([0]);
            if let Some(value) = headers.get(name) {
                key.update(value.as_bytes());
            }
        }
        key.update([0]);
        key.update(archive_sha256.as_bytes());
        let checkpoint = cache.join(hex::encode(key.finalize()));

        let timeout = TimeoutConfig::for_upload().calculate(path)?;
        let http = self
            .client
            .create_client_with_connect_timeout(Duration::from_secs(30), timeout)?;
        let url = format!("{}{}", self.client.base_url, UPLOAD_PATH);
        let request = || http.post(&url).headers(headers.clone());

        let filename = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("upload");
        let filename = if filename.to_ascii_lowercase().ends_with(".ovpack") {
            filename.to_owned()
        } else {
            format!("{filename}.ovpack")
        };

        let mut progress = None;
        match tokio::fs::read_to_string(&checkpoint).await {
            Ok(id) => {
                match self
                    .send_resume_request(request(), json!({"upload_id": id}), None, &filename)
                    .await
                {
                    Ok(reply) => progress = Some(serde_json::from_value::<UploadProgress>(reply)?),
                    Err(Error::Api {
                        status: Some(404),
                        details: Some(details),
                        ..
                    }) if details.get("type").and_then(Value::as_str) == Some("OVPack upload") => {}
                    Err(error) => return Err(error),
                }
            }
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }

        let display = show_progress.then(|| {
            ProgressGuard::new(
                if progress.is_some() {
                    "Resuming OVPack upload"
                } else {
                    "Uploading OVPack"
                },
                "Upload failed",
            )
        });
        let mut progress = match progress {
            Some(progress) => progress,
            None => {
                let part = read_part(&mut file, size, 1).await?;
                let reply = self
                    .send_resume_request(
                        request(),
                        json!({
                            "size": size,
                            "sha256": archive_sha256,
                            "part_sha256": hex::encode(Sha256::digest(&part)),
                        }),
                        Some(part),
                        &filename,
                    )
                    .await?;
                if reply.get("upload_id").is_none()
                    && reply.get("temp_file_id").and_then(Value::as_str).is_some()
                {
                    // Older servers ignore the resume field and return an ID for just the first part.
                    if let Some(display) = display {
                        display.finish("Server uses whole-file uploads");
                    }
                    return Ok(None);
                }
                let progress: UploadProgress = serde_json::from_value(reply)?;
                let mut saved = tempfile::NamedTempFile::new_in(cache)?;
                saved.write_all(progress.upload_id.as_bytes())?;
                saved.persist(&checkpoint).map_err(|error| error.error)?;
                progress
            }
        };
        if progress.size != size
            || progress.sha256 != archive_sha256
            || progress.part_size != PART_SIZE
        {
            return Err(Error::Parse(
                "OVPack upload session does not match the local file".into(),
            ));
        }
        let upload_id = progress.upload_id.clone();
        if progress.temp_file_id.is_none() {
            for number in 1..=size.div_ceil(PART_SIZE) {
                if progress.uploaded_parts.contains(&number) {
                    continue;
                }
                let part = read_part(&mut file, size, number).await?;
                progress = serde_json::from_value(
                    self.send_resume_request(
                        request(),
                        json!({
                            "upload_id": upload_id,
                            "part_number": number,
                            "part_sha256": hex::encode(Sha256::digest(&part)),
                        }),
                        Some(part),
                        &filename,
                    )
                    .await?,
                )?;
            }
        }
        let temp_file_id = progress
            .temp_file_id
            .ok_or_else(|| Error::Parse("OVPack upload completed without a temp_file_id".into()))?;
        if tokio::fs::read_to_string(&checkpoint).await.ok().as_deref() == Some(upload_id.as_str())
        {
            let _ = tokio::fs::remove_file(checkpoint).await;
        }
        if let Some(display) = display {
            display.finish("Upload complete");
        }
        Ok(Some(temp_file_id))
    }

    async fn send_resume_request(
        &self,
        request: reqwest::RequestBuilder,
        resume: Value,
        part: Option<Vec<u8>>,
        filename: &str,
    ) -> Result<Value> {
        let mut form = Form::new().text("resume", resume.to_string());
        if let Some(part) = part {
            let part = Part::bytes(part).file_name(filename.to_owned());
            form = form.part("file", part);
        }
        let response = request.multipart(form).send().await.map_err(|error| {
            Error::from_reqwest(
                "OVPack upload interrupted. Run the same command to resume",
                error,
            )
        })?;
        self.client.handle_response(response).await
    }
}

async fn read_part(file: &mut File, size: u64, number: u64) -> Result<Vec<u8>> {
    let offset = (number - 1) * PART_SIZE;
    let mut bytes = vec![0; (size - offset).min(PART_SIZE) as usize];
    file.seek(SeekFrom::Start(offset)).await?;
    file.read_exact(&mut bytes).await?;
    Ok(bytes)
}
