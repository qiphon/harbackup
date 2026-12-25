use baidu_netdisk::{OAuthApp, Tokens};
use serde::{Deserialize, Serialize};
use tauri::AppHandle;

#[derive(Deserialize, Serialize)]
pub(crate) struct SavedAuth {
    pub app: OAuthApp,
    pub tokens: Option<Tokens>,
    pub expires_at: u64,
}

#[cfg(mobile)]
async fn native<T: serde::de::DeserializeOwned>(
    handle: &AppHandle,
    command: &str,
    payload: serde_json::Value,
) -> Result<T, String> {
    tauri_plugin_autobackup_permissions::handle(handle)
        .run_mobile_plugin_async(command, payload)
        .await
        .map_err(|_| "无法访问手机上的安全凭据存储。".into())
}

#[cfg(not(mobile))]
mod desktop {
    use keyring::{Entry, Error};

    pub(super) fn entry(service: &str) -> Result<Entry, String> {
        Entry::new(service, "baidu-netdisk").map_err(storage_error)
    }

    pub(super) fn read(entry: &Entry) -> Result<Option<String>, String> {
        match entry.get_secret() {
            Ok(value) => String::from_utf8(value)
                .map(Some)
                .map_err(|_| "无法读取已保存的百度网盘凭据。".into()),
            Err(Error::NoEntry) => Ok(None),
            Err(error) => Err(storage_error(error)),
        }
    }

    pub(super) fn write(entry: &Entry, value: Option<&str>) -> Result<(), String> {
        match value {
            Some(value) => entry.set_secret(value.as_bytes()).map_err(storage_error),
            None => match entry.delete_credential() {
                Ok(()) | Err(Error::NoEntry) => Ok(()),
                Err(error) => Err(storage_error(error)),
            },
        }
    }

    fn storage_error(_: Error) -> String {
        #[cfg(target_os = "linux")]
        return "无法访问系统凭据库。请启动并解锁支持 Secret Service 的钥匙环后重试。".into();
        #[cfg(not(target_os = "linux"))]
        return "无法访问系统凭据库，请检查当前账号的凭据库是否可用。".into();
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn reads_replaces_and_deletes_saved_credentials() {
            let entry =
                Entry::new_with_credential(Box::new(keyring::mock::MockCredential::default()));
            assert_eq!(read(&entry).unwrap(), None);
            write(&entry, Some("test-credentials")).unwrap();
            assert_eq!(read(&entry).unwrap().as_deref(), Some("test-credentials"));
            write(&entry, Some("rotated-credentials")).unwrap();
            assert_eq!(
                read(&entry).unwrap().as_deref(),
                Some("rotated-credentials")
            );
            write(&entry, None).unwrap();
            write(&entry, None).unwrap();
            assert_eq!(read(&entry).unwrap(), None);
        }
    }
}

pub(crate) async fn load(handle: &AppHandle) -> Result<Option<SavedAuth>, String> {
    #[cfg(mobile)]
    let value = {
        #[derive(Deserialize)]
        struct Stored {
            value: Option<String>,
        }
        let stored: Stored = native(handle, "readBaiduAuth", serde_json::json!({})).await?;
        stored.value
    };
    #[cfg(not(mobile))]
    let value = {
        let service = handle.config().identifier.clone();
        tauri::async_runtime::spawn_blocking(move || desktop::read(&desktop::entry(&service)?))
            .await
            .map_err(|_| "读取系统凭据任务中断。")??
    };
    value
        .map(|value| {
            serde_json::from_str(&value).map_err(|_| "无法读取已保存的百度网盘凭据。".into())
        })
        .transpose()
}

pub(crate) async fn save(handle: &AppHandle, record: Option<&SavedAuth>) -> Result<(), String> {
    let value = record
        .map(serde_json::to_string)
        .transpose()
        .map_err(|_| "无法保存百度网盘凭据。")?;
    #[cfg(mobile)]
    {
        let _: serde_json::Value = native(
            handle,
            "writeBaiduAuth",
            serde_json::json!({ "value": value }),
        )
        .await?;
    }
    #[cfg(not(mobile))]
    {
        let service = handle.config().identifier.clone();
        tauri::async_runtime::spawn_blocking(move || {
            desktop::write(&desktop::entry(&service)?, value.as_deref())
        })
        .await
        .map_err(|_| "更新系统凭据任务中断。")??;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_expiry_and_rotated_credentials_together() {
        let record = SavedAuth {
            app: OAuthApp::directory("test-app", "test-secret"),
            tokens: Some(Tokens {
                access_token: "new-access".into(),
                refresh_token: "new-refresh".into(),
                expires_in: 3600,
            }),
            expires_at: 1_800_003_600,
        };
        let stored = serde_json::to_string(&record).unwrap();
        let restored: SavedAuth = serde_json::from_str(&stored).unwrap();
        assert_eq!(restored.app.client_id(), "test-app");
        assert!(restored.app.uses_directory_auth());
        assert_eq!(restored.expires_at, 1_800_003_600);
        assert_eq!(restored.tokens.unwrap().refresh_token, "new-refresh");
    }
}
