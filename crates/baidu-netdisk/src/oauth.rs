use crate::{BaiduClient, Error, decode, endpoint, redact_request_error, send};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use url::Url;

/// The secret belongs in a trusted authorization service or a developer-only client.
#[derive(Clone, Deserialize, Serialize)]
pub struct OAuthApp {
    client_id: String,
    client_secret: String,
    redirect_uri: String,
    directory: bool,
}

impl OAuthApp {
    pub fn new(client_id: &str, client_secret: &str, redirect_uri: &str) -> Self {
        Self {
            client_id: client_id.to_owned(),
            client_secret: client_secret.to_owned(),
            redirect_uri: redirect_uri.to_owned(),
            directory: false,
        }
    }

    pub fn directory(client_id: &str, client_secret: &str) -> Self {
        Self {
            directory: true,
            ..Self::new(client_id, client_secret, &crate::loopback::redirect_uri())
        }
    }

    pub fn client_id(&self) -> &str {
        &self.client_id
    }

    pub fn with_directory_auth(mut self, directory: bool) -> Self {
        self.directory = directory;
        self
    }

    pub fn uses_directory_auth(&self) -> bool {
        self.directory
    }

    fn redirect(&self) -> Result<Url, Error> {
        let url =
            Url::parse(&self.redirect_uri).map_err(|_| Error::InvalidInput("redirect URI"))?;
        if url.query().is_some() || url.fragment().is_some() {
            return Err(Error::InvalidInput(
                "redirect URI must have no query or fragment",
            ));
        }
        Ok(url)
    }
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Tokens {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    pub expires_in: u64,
}

impl fmt::Debug for Tokens {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("Tokens")
            .field("expires_in", &self.expires_in)
            .finish_non_exhaustive()
    }
}

#[derive(Deserialize, Serialize)]
pub struct DeviceCode {
    pub user_code: String,
    pub expires_in: u64,
    #[serde(default)]
    pub interval: u64,
    device_code: String,
}

pub const DEVICE_VERIFICATION_URL: &str = "https://openapi.baidu.com/device";

impl BaiduClient {
    /// Generate a fresh, unpredictable state for each authorization in the caller.
    pub fn authorization_url(&self, app: &OAuthApp, state: &str) -> Result<Url, Error> {
        app.redirect()?;
        if state.is_empty() || app.client_id.is_empty() {
            return Err(Error::InvalidInput("OAuth client ID or state"));
        }
        let mut url = if app.directory {
            endpoint(&self.netdisk, "/union/oauth/authorize")?
        } else {
            endpoint(&self.oauth, "/oauth/2.0/authorize")?
        };
        if app.directory {
            url.query_pairs_mut()
                .append_pair("authorization_type", "directory");
        }
        url.query_pairs_mut().extend_pairs([
            ("response_type", "code"),
            ("client_id", &app.client_id),
            ("redirect_uri", &app.redirect_uri),
            ("scope", "basic,netdisk"),
            ("state", state),
        ]);
        Ok(url)
    }

    pub fn exchange_callback(
        &self,
        app: &OAuthApp,
        expected_state: &str,
        callback: &Url,
    ) -> Result<Tokens, Error> {
        let mut address = callback.clone();
        address.set_query(None);
        if address != app.redirect()? || expected_state.is_empty() {
            return Err(Error::InvalidCallback);
        }

        let state = single_parameter(callback, "state")?;
        if state.as_deref() != Some(expected_state) {
            return Err(Error::InvalidCallback);
        }
        if let Some(error) = single_parameter(callback, "error")? {
            return Err(Error::OAuth(oauth_error(&error)));
        }
        let code = single_parameter(callback, "code")?
            .filter(|code| !code.is_empty())
            .ok_or(Error::InvalidCallback)?;
        let mut parameters = vec![
            ("code", code.as_str()),
            ("redirect_uri", app.redirect_uri.as_str()),
        ];
        if app.directory {
            parameters.push(("state", expected_state));
        }
        self.request_token(app, "authorization_code", &parameters)
    }

    pub fn start_device_auth(&self, app: &OAuthApp) -> Result<DeviceCode, Error> {
        if app.client_id.is_empty() || app.client_secret.is_empty() {
            return Err(Error::InvalidInput("OAuth client credentials"));
        }
        let response = send(
            self.http
                .get(endpoint(&self.oauth, "/oauth/2.0/device/code")?)
                .timeout(std::time::Duration::from_secs(15))
                .query(&[
                    ("response_type", "device_code"),
                    ("client_id", &app.client_id),
                    ("scope", "basic,netdisk"),
                ]),
        )?;
        let code: DeviceCode = decode(oauth_response(response)?, "device code")?;
        if code.user_code.trim().is_empty()
            || code.device_code.trim().is_empty()
            || code.expires_in == 0
            || code.interval > code.expires_in
        {
            return Err(Error::Protocol("device code"));
        }
        Ok(code)
    }

    pub fn poll_device_auth(&self, app: &OAuthApp, code: &DeviceCode) -> Result<Tokens, Error> {
        self.request_token(app, "device_token", &[("code", &code.device_code)])
    }

    pub fn refresh(&self, app: &OAuthApp, refresh_token: &str) -> Result<Tokens, Error> {
        if app.directory {
            return Err(Error::InvalidInput(
                "directory OAuth requires a new authorization",
            ));
        }
        if refresh_token.is_empty() {
            return Err(Error::InvalidInput("refresh token"));
        }
        self.request_token(app, "refresh_token", &[("refresh_token", refresh_token)])
    }

    fn request_token(
        &self,
        app: &OAuthApp,
        grant: &str,
        parameters: &[(&str, &str)],
    ) -> Result<Tokens, Error> {
        if app.client_id.is_empty() || app.client_secret.is_empty() {
            return Err(Error::InvalidInput("OAuth client credentials"));
        }
        let (url, method) = if app.directory {
            (
                endpoint(&self.netdisk, "/xpan/oauth/get")?,
                ("method", "token"),
            )
        } else {
            (
                endpoint(&self.oauth, "/oauth/2.0/token")?,
                ("grant_type", grant),
            )
        };
        let response = send(
            self.http
                .get(url)
                .timeout(std::time::Duration::from_secs(15))
                .query(&[
                    method,
                    ("client_id", &app.client_id),
                    ("client_secret", &app.client_secret),
                ])
                .query(parameters),
        )?;
        let value = oauth_response(response)?;
        if app.directory
            && let Some(code) = value["errno"].as_i64().filter(|code| *code != 0)
        {
            return Err(Error::Api {
                operation: "directory OAuth",
                code,
            });
        }
        let payload = if app.directory {
            value.get("data").cloned().unwrap_or(value)
        } else {
            value
        };
        let tokens: Tokens = decode(payload, "OAuth token")?;
        if tokens.access_token.trim().is_empty()
            || (!app.directory && grant != "device_token" && tokens.refresh_token.is_empty())
            || tokens.expires_in == 0
        {
            return Err(Error::Protocol("OAuth token"));
        }
        Ok(tokens)
    }
}

fn oauth_response(response: reqwest::blocking::Response) -> Result<Value, Error> {
    let status = response.status();
    let parsed = response.json::<Value>();
    if let Ok(value) = &parsed
        && let Some(code) = value["error"].as_str()
    {
        return Err(Error::OAuth(oauth_error(code)));
    }
    if !status.is_success() {
        return Err(Error::Http(status.as_u16()));
    }
    parsed.map_err(|error| {
        if error.is_decode() {
            Error::Protocol("OAuth token")
        } else {
            redact_request_error(error)
        }
    })
}

fn single_parameter(url: &Url, name: &str) -> Result<Option<String>, Error> {
    let mut values = url.query_pairs().filter(|(key, _)| key == name);
    let first = values.next().map(|(_, value)| value.into_owned());
    if values.next().is_some() {
        return Err(Error::InvalidCallback);
    }
    Ok(first)
}

fn oauth_error(value: &str) -> &'static str {
    match value {
        "invalid_grant" => "invalid_grant",
        "invalid_refresh_token" => "invalid_refresh_token",
        "authorization_pending" => "authorization_pending",
        "slow_down" => "slow_down",
        "expired_token" => "expired_token",
        "authorization_declined" => "access_denied",
        "invalid_client" => "invalid_client",
        "invalid_request" => "invalid_request",
        "access_denied" => "access_denied",
        "invalid_scope" => "invalid_scope",
        "temporarily_unavailable" => "temporarily_unavailable",
        _ => "unknown_error",
    }
}
