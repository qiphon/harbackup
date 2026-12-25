use crate::{StorageError, UploadDriver};
use reqwest::{Url, blocking::Client, redirect::Policy};
use rusty_s3::{
    Bucket, Credentials, UrlStyle,
    actions::{PutObject, S3Action},
};
use serde::Deserialize;
use std::{fs::File, time::Duration};

#[derive(Deserialize)]
pub struct Target {
    pub id: String,
    pub provider: String,
    pub user: String,
    pub secret: String,
    pub directory: String,
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub bucket: String,
    #[serde(default)]
    pub region: String,
}

fn client() -> Result<Client, StorageError> {
    Ok(Client::builder()
        .redirect(Policy::none())
        .connect_timeout(Duration::from_secs(20))
        .timeout(Duration::from_secs(480))
        .build()?)
}

fn endpoint(value: &str) -> Result<Url, StorageError> {
    let url = Url::parse(value)?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err("invalid HTTPS endpoint".into());
    }
    Ok(url)
}

impl Target {
    pub fn validate(&self) -> Result<(), StorageError> {
        if self.user.trim().is_empty()
            || self.secret.is_empty()
            || !self.directory.starts_with('/')
            || self.directory.contains('\\')
            || self.directory.split('/').any(|s| matches!(s, "." | ".."))
        {
            return Err("invalid settings".into());
        }
        match self.provider.as_str() {
            "webdav" => {
                endpoint(&self.endpoint)?;
            }
            "s3" => {
                if endpoint(&self.endpoint)?.path() != "/"
                    || self.region.is_empty()
                    || self.bucket.is_empty()
                    || self.bucket.contains('/')
                    || matches!(self.bucket.as_str(), "." | "..")
                {
                    return Err("invalid bucket".into());
                }
            }
            "baidu" if self.directory.starts_with("/apps/") && self.directory.len() > 6 => {}
            "onedrive" => {}
            _ => return Err("unknown provider".into()),
        }
        Ok(())
    }

    fn put(&self, url: Url, source: File) -> Result<(), StorageError> {
        let request = client()?.put(url);
        let request = match self.provider.as_str() {
            "webdav" => request.basic_auth(&self.user, Some(&self.secret)),
            "onedrive" => request.bearer_auth(&self.secret),
            "s3" => request,
            _ => return Err("unsupported".into()),
        };
        let response = request.body(source).send()?;
        if !matches!(response.status().as_u16(), 200 | 201 | 204) {
            return Err("upload rejected".into());
        }
        Ok(())
    }

    fn destination(&self, name: &str) -> Result<Url, StorageError> {
        self.validate()?;
        if name.is_empty() || name.contains(['/', '\\']) || matches!(name, "." | "..") {
            return Err("invalid name".into());
        }
        let parts = self
            .directory
            .split('/')
            .filter(|p| !p.is_empty())
            .chain([name]);
        if self.provider == "s3" {
            let bucket = Bucket::new(
                endpoint(&self.endpoint)?,
                UrlStyle::Path,
                self.bucket.clone(),
                self.region.clone(),
            )?;
            let credentials = Credentials::new(self.user.clone(), self.secret.clone());
            let key = parts.collect::<Vec<_>>().join("/");
            return Ok(
                PutObject::new(&bucket, Some(&credentials), &key).sign(Duration::from_secs(900))
            );
        }
        if self.provider == "onedrive" {
            let mut url = Url::parse("https://graph.microsoft.com/v1.0/me/drive/root:")?;
            url.path_segments_mut().unwrap().extend(parts);
            return Ok(Url::parse(&format!("{url}:/content"))?);
        }
        let mut url = endpoint(&self.endpoint)?;
        url.path_segments_mut()
            .unwrap()
            .pop_if_empty()
            .extend(parts);
        Ok(url)
    }
}

impl UploadDriver for Target {
    fn upload(&self, name: &str, source: File) -> Result<(), StorageError> {
        if self.provider == crate::BAIDU {
            self.validate()?;
            let path = format!("{}/{name}", self.directory.trim_end_matches('/'));
            return crate::connect(crate::BAIDU, &self.secret)?.upload(&path, source);
        }
        let url = self.destination(name)?;
        if self.provider == "onedrive" && source.metadata()?.len() > 10 * 1024 * 1024 {
            let client = client()?;
            let session: serde_json::Value = client
                .post(url.join("createUploadSession")?)
                .bearer_auth(&self.secret)
                .json(&serde_json::json!({"item":{"@microsoft.graph.conflictBehavior":"replace"}}))
                .send()?
                .error_for_status()?
                .json()?;
            let upload = Url::parse(session["uploadUrl"].as_str().ok_or("missing upload URL")?)?;
            if upload.scheme() != "https" {
                return Err("insecure upload URL".into());
            }
            let size = source.metadata()?.len();
            // Microsoft Graph requires multiples of 320 KiB except the last fragment.
            return fragments(&client, upload, source, size, 16 * 320 * 1024);
        }
        self.put(url, source)
    }
}

// The session URL is preauthorized. Never forward the Graph bearer credential.
fn fragments(
    client: &Client,
    url: Url,
    mut source: impl std::io::Read,
    size: u64,
    chunk: usize,
) -> Result<(), StorageError> {
    let mut start = 0;
    while start < size {
        let next = (start + chunk as u64).min(size);
        let mut data = vec![0; (next - start) as usize];
        source.read_exact(&mut data)?;
        let response = client
            .put(url.clone())
            .header(
                "Content-Range",
                format!("bytes {start}-{}/{size}", next - 1),
            )
            .body(data)
            .send()?;
        match (next == size, response.status().as_u16()) {
            (false, 202) => start = next,
            (true, 200 | 201) => return Ok(()),
            _ => return Err("OneDrive rejected fragment".into()),
        }
    }
    Err("missing upload confirmation".into())
}

pub fn microsoft(
    action: &str,
    client_id: &str,
    credential: &str,
) -> Result<serde_json::Value, StorageError> {
    let (route, mut fields) = match action {
        "start" => (
            "devicecode",
            vec![("scope", "offline_access Files.ReadWrite")],
        ),
        "finish" => (
            "token",
            vec![
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("device_code", credential),
            ],
        ),
        "renew" => (
            "token",
            vec![
                ("grant_type", "refresh_token"),
                ("refresh_token", credential),
            ],
        ),
        _ => return Err("unknown action".into()),
    };
    fields.push(("client_id", client_id));
    let result = client()?
        .post(format!(
            "https://login.microsoftonline.com/common/oauth2/v2.0/{route}"
        ))
        .form(&fields)
        .send()?
        .error_for_status()?;
    Ok(result.json()?)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn target() -> Target {
        Target {
            id: "1".into(),
            provider: "webdav".into(),
            user: "u".into(),
            secret: "p".into(),
            directory: "/photos 1".into(),
            endpoint: "https://example.org/dav/".into(),
            region: "us-east-1".into(),
            bucket: "test123".into(),
        }
    }
    #[test]
    fn routes() {
        let mut t = target();
        assert_eq!(
            t.destination("a#b").unwrap().as_str(),
            "https://example.org/dav/photos%201/a%23b"
        );
        t.endpoint = "http://example.org".into();
        assert!(t.validate().is_err());
        t.endpoint = "https://example.org".into();
        t.provider = "s3".into();
        let u = t.destination("abc").unwrap();
        assert_eq!(u.path(), "/test123/photos%201/abc");
        assert!(u.query().unwrap().contains("X-Amz-Signature"));
        t.provider = "onedrive".into();
        assert_eq!(
            t.destination("a").unwrap().as_str(),
            "https://graph.microsoft.com/v1.0/me/drive/root:/photos%201/a:/content"
        );
        t.directory = "/../".into();
        assert!(t.validate().is_err());
    }
    #[test]
    fn streams_without_following_redirects() {
        let mut server = mockito::Server::new();
        for code in [201, 307, 401, 503] {
            let mock = server
                .mock("PUT", "/test")
                .match_header("authorization", "Basic dTpw")
                .with_status(code)
                .with_header("location", "/elsewhere")
                .create();
            let result = target().put(
                format!("{}/test", server.url()).parse().unwrap(),
                File::open("Cargo.toml").unwrap(),
            );
            assert_eq!(result.is_ok(), code == 201);
            mock.assert();
        }
    }

    #[test]
    fn sends_ordered_fragments_without_graph_credentials() {
        let mut server = mockito::Server::new();
        let first = server
            .mock("PUT", "/upload")
            .match_header("authorization", mockito::Matcher::Missing)
            .match_header("content-range", "bytes 0-2/5")
            .match_body("abc")
            .with_status(202)
            .create();
        let last = server
            .mock("PUT", "/upload")
            .match_header("content-range", "bytes 3-4/5")
            .match_body("de")
            .with_status(201)
            .create();
        fragments(
            &client().unwrap(),
            format!("{}/upload", server.url()).parse().unwrap(),
            &b"abcde"[..],
            5,
            3,
        )
        .unwrap();
        first.assert();
        last.assert();
    }

    #[test]
    fn retry_preserves_object_id_and_skips_completed_destinations() {
        let mut db = crate::catalog::Catalog::open(":memory:").unwrap();
        let mut t = target();
        let first = db.plan(&t, "asset", "v1").unwrap().unwrap();
        assert_eq!(db.plan(&t, "asset", "v1").unwrap(), Some(first));
        db.complete(first).unwrap();
        assert!(db.plan(&t, "asset", "v1").unwrap().is_none());
        t.id = "2".into();
        assert_ne!(db.plan(&t, "asset", "v1").unwrap().unwrap(), first);
    }
}
