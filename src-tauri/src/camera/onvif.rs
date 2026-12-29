//! Resolve a selected ONVIF Media (ver10) profile without exposing stream
//! URLs, credentials or device-supplied error text to the webview.
use super::{endpoint, xml};
use base64::{Engine, engine::general_purpose::STANDARD};
use chrono::{SecondsFormat, Utc};
use http_auth::{PasswordClient, PasswordParams};
use reqwest::{Client, Url, header, redirect::Policy};
use retina::client::Credentials;
use ring::digest::{Context, SHA1_FOR_LEGACY_USE_ONLY};
use std::{net::Ipv4Addr, time::Duration};
use uuid::Uuid;

const DEVICE: &str = "http://www.onvif.org/ver10/device/wsdl";
const MEDIA: &str = "http://www.onvif.org/ver10/media/wsdl";
const AUTH: &str = "摄像头拒绝访问，请核对 ONVIF 账号、密码和设备时间。";
const NETWORK: &str = "无法连接 ONVIF 服务，请检查地址、端口和局域网权限。";
const INVALID: &str = "摄像头未返回有效的 ONVIF 媒体信息，可手动输入 RTSP 地址。";

fn escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn security(creds: &Credentials) -> String {
    let nonce = Uuid::new_v4();
    let created = Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true);
    // WS-Security UsernameToken Profile 1.0 requires SHA-1 over the raw nonce.
    let mut digest = Context::new(&SHA1_FOR_LEGACY_USE_ONLY);
    digest.update(nonce.as_bytes());
    digest.update(created.as_bytes());
    digest.update(creds.password.as_bytes());
    let password = STANDARD.encode(digest.finish());
    let nonce = STANDARD.encode(nonce.as_bytes());
    let user = escape(&creds.username);
    format!(
        r#"<s:Header><w:Security s:mustUnderstand="1"
        xmlns:w="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"
        xmlns:u="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">
        <w:UsernameToken><w:Username>{user}</w:Username>
        <w:Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">{password}</w:Password>
        <w:Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">{nonce}</w:Nonce>
        <u:Created>{created}</u:Created></w:UsernameToken></w:Security></s:Header>"#
    )
}

struct Service<'a> {
    client: Client,
    creds: Option<&'a Credentials>,
}

impl Service<'_> {
    async fn call(
        &self,
        url: &Url,
        ns: &str,
        action: &str,
        params: &str,
    ) -> Result<String, String> {
        let header = self.creds.map(security).unwrap_or_default();
        let body = format!(
            r#"<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"
            xmlns:t="http://www.onvif.org/ver10/schema" xmlns:m="{ns}">{header}
            <s:Body><m:{action}>{params}</m:{action}></s:Body></s:Envelope>"#
        );
        let request = || {
            self.client
                .post(url.clone())
                .header(
                    header::CONTENT_TYPE,
                    format!("application/soap+xml; charset=utf-8; action=\"{ns}/{action}\""),
                )
                .body(body.clone())
        };
        let mut response = request().send().await.map_err(|_| NETWORK)?;
        if response.status() == 401 {
            let creds = self.creds.ok_or(AUTH)?;
            let mut challenge = response
                .headers()
                .get_all(header::WWW_AUTHENTICATE)
                .iter()
                .filter_map(|h| PasswordClient::try_from(h.to_str().ok()?).ok())
                .find(|c| matches!(c, PasswordClient::Digest(_)))
                .ok_or(AUTH)?;
            let auth = challenge
                .respond(&PasswordParams {
                    username: &creds.username,
                    password: &creds.password,
                    method: "POST",
                    uri: &url[url::Position::BeforePath..],
                    body: Some(body.as_bytes()),
                })
                .map_err(|_| AUTH)?;
            response = request()
                .header(header::AUTHORIZATION, auth)
                .send()
                .await
                .map_err(|_| NETWORK)?;
        }
        if matches!(response.status().as_u16(), 401 | 403) {
            return Err(AUTH.into());
        }
        let mut data = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(|_| NETWORK)? {
            if data.len() + chunk.len() > 1024 * 1024 {
                return Err(INVALID.into());
            }
            data.extend_from_slice(&chunk);
        }
        let text = String::from_utf8(data).map_err(|_| INVALID)?;
        if text.contains("NotAuthorized") || text.contains("FailedAuthentication") {
            return Err(AUTH.into());
        }
        if !response.status().is_success() {
            return Err(INVALID.into());
        }
        Ok(text)
    }
}

fn profile(data: &str) -> Result<String, String> {
    let doc = xml(data)?;
    let token = doc
        .descendants()
        .filter(|n| n.has_tag_name("Profiles"))
        .filter_map(|p| {
            let token = p.attribute("token")?;
            let encoding = p
                .descendants()
                .find(|n| n.has_tag_name("VideoEncoderConfiguration"))?
                .children()
                .find(|n| n.has_tag_name("Encoding"))?
                .text()?
                .trim();
            // Prefer H.264 even if the camera advertises a JPEG or HEVC main stream.
            let priority = match encoding {
                "H264" => 0,
                "H265" => 1,
                _ => return None,
            };
            Some((priority, token))
        })
        .min_by_key(|(priority, _)| *priority)
        .ok_or("请在摄像头中开启 H.264 视频流。")?;
    Ok(escape(token.1))
}

pub(super) async fn resolve(
    device: Url,
    ip: Ipv4Addr,
    creds: Option<&Credentials>,
) -> Result<Url, String> {
    let service = Service {
        client: Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .map_err(|_| NETWORK)?,
        creds,
    };
    let caps = service
        .call(
            &device,
            DEVICE,
            "GetCapabilities",
            "<m:Category>Media</m:Category>",
        )
        .await?;
    let capabilities = xml(&caps)?;
    let media = capabilities
        .descendants()
        .find(|n| n.has_tag_name("Media"))
        .and_then(|m| m.children().find(|n| n.has_tag_name("XAddr")))
        .and_then(|n| n.text())
        .ok_or(INVALID)?;
    let (media, _) = endpoint(media, Some(ip))?;
    if media.scheme() != device.scheme() {
        return Err(INVALID.into());
    }
    let profiles = service.call(&media, MEDIA, "GetProfiles", "").await?;
    let token = profile(&profiles)?;
    let params = format!(
        "<m:StreamSetup><t:Stream>RTP-Unicast</t:Stream><t:Transport><t:Protocol>RTSP</t:Protocol></t:Transport></m:StreamSetup><m:ProfileToken>{token}</m:ProfileToken>"
    );
    let reply = service.call(&media, MEDIA, "GetStreamUri", &params).await?;
    let address = xml(&reply)?;
    let uri = address
        .descendants()
        .find(|n| n.has_tag_name("Uri"))
        .and_then(|n| n.text())
        .ok_or(INVALID)?;
    let (url, _) = endpoint(uri, Some(ip))?;
    if url.scheme() != "rtsp" {
        return Err(INVALID.into());
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn username_token_escapes_names_and_never_sends_plaintext_password() {
        let creds = Credentials {
            username: "A&B".into(),
            password: "private-password".into(),
        };
        let header = security(&creds);
        assert!(!header.contains(&creds.password));
        assert!(header.contains("A&amp;B"));
        assert_ne!(header, security(&creds));
    }

    #[test]
    fn selects_avc_substream_and_escapes_camera_supplied_token() {
        let profiles = r#"<ProfilesResponse xmlns:tt="urn:onvif">
          <Profiles token="main"><tt:VideoEncoderConfiguration><tt:Encoding>H265</tt:Encoding></tt:VideoEncoderConfiguration></Profiles>
          <Profiles token="sub&amp;1"><tt:VideoEncoderConfiguration><tt:Encoding>H264</tt:Encoding></tt:VideoEncoderConfiguration></Profiles></ProfilesResponse>"#;
        assert_eq!(profile(profiles).unwrap(), "sub&amp;1");
        assert!(profile("<!DOCTYPE x><x/>").is_err());
    }
}
