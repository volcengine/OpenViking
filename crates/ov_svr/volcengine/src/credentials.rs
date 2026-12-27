// Copyright (c) 2026 Beijing Volcano Engine Technology Co., Ltd.
// SPDX-License-Identifier: AGPL-3.0
//! Credential type mirroring the Python SDK `volcengine.Credentials.Credentials`.

/// Volcengine API credentials: `Credentials(ak, sk, service, region, session_token='')`.
///
/// `service` and `region` participate in the signing key derivation and credential
/// scope (e.g. service `"vikingdb"`, region `"cn-beijing"`). An empty
/// `session_token` means permanent AK/SK auth; a non-empty one carries an STS
/// temporary token and makes the signer emit a signed `X-Security-Token` header.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Credential {
    /// Access key ID (Python: `ak`).
    pub access_key: String,
    /// Secret access key (Python: `sk`).
    pub secret_key: String,
    /// Service name, e.g. `"vikingdb"`.
    pub service: String,
    /// Region, e.g. `"cn-beijing"`.
    pub region: String,
    /// STS session token; empty string means none, same convention as Python.
    pub session_token: String,
}

impl Credential {
    /// Permanent AK/SK credentials (empty session token).
    pub fn new(
        access_key: impl Into<String>,
        secret_key: impl Into<String>,
        service: impl Into<String>,
        region: impl Into<String>,
    ) -> Self {
        Self {
            access_key: access_key.into(),
            secret_key: secret_key.into(),
            service: service.into(),
            region: region.into(),
            session_token: String::new(),
        }
    }

    /// Attach an STS session token (builder style).
    pub fn with_session_token(mut self, session_token: impl Into<String>) -> Self {
        self.session_token = session_token.into();
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_defaults_to_empty_session_token() {
        let credential = Credential::new("ak", "sk", "vikingdb", "cn-beijing");
        assert_eq!(credential.session_token, "");
    }

    #[test]
    fn with_session_token_sets_token() {
        let credential =
            Credential::new("ak", "sk", "vikingdb", "cn-beijing").with_session_token("sts");
        assert_eq!(credential.session_token, "sts");
    }
}
