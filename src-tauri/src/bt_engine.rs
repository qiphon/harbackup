use librqbit::{
    AddTorrent, AddTorrentOptions, AddTorrentResponse, Api, Session, SessionOptions,
    SessionPersistenceConfig,
};
use serde_json::{Value, json};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

pub async fn start(root: PathBuf, state: PathBuf) -> Result<Arc<Session>, String> {
    Session::new_with_opts(
        root,
        SessionOptions {
            disable_dht: cfg!(test),
            disable_dht_persistence: true,
            disable_upload: true,
            persistence: Some(SessionPersistenceConfig::Json {
                folder: Some(state),
            }),
            ..Default::default()
        },
    )
    .await
    .map_err(|_| "无法启动 BT 下载，请检查存储和网络。".into())
}

fn safe_part(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 240
        && !part.ends_with(['.', ' '])
        && !part
            .chars()
            .any(|c| c.is_control() || "/\\:*?\"<>|".contains(c))
}

pub async fn add(
    session: &Arc<Session>,
    magnet: Option<String>,
    bytes: Option<Vec<u8>>,
    folder: &str,
) -> Result<(), String> {
    if !folder.is_empty() && !safe_part(folder) {
        return Err("请输入单层子目录名称。".into());
    }
    let input = match (magnet, bytes) {
        (Some(url), None) if url.starts_with("magnet:?") && url.len() <= 8192 => {
            AddTorrent::from_url(url)
        }
        (None, Some(data)) if (1..=4 * 1024 * 1024).contains(&data.len()) => {
            AddTorrent::from_bytes(data)
        }
        _ => return Err("请输入磁力链接或选择 4 MiB 以内的种子文件。".into()),
    };
    // Resolve metadata without creating files. Never use a torrent name as the output root.
    let preview = session.add_torrent(
        input,
        Some(AddTorrentOptions {
            list_only: true,
            sub_folder: Some(String::new()),
            ..Default::default()
        }),
    );
    let result = tokio::time::timeout(Duration::from_secs(90), preview)
        .await
        .map_err(|_| "获取种子信息超时，请检查网络或稍后重试。")?
        .map_err(|_| "种子无效或无法获取元数据，请使用 BT v1 或混合种子。")?;
    let AddTorrentResponse::ListOnly(meta) = result else {
        return Err("已存在该任务。".into());
    };
    if session.get(meta.info_hash.into()).is_some() {
        return Err("已存在该任务。".into());
    }
    let mut count = 0;
    for file in meta
        .info
        .iter_file_details()
        .map_err(|_| "种子文件列表无效。")?
    {
        count += 1;
        if count > 10000
            || file.attrs().symlink
            || file.symlink_path.is_some()
            || !file
                .filename
                .iter_components()
                .all(|p| p.is_ok_and(safe_part))
        {
            return Err("种子包含不安全的路径或文件过多。".into());
        }
    }
    if count == 0 {
        return Err("种子中没有文件。".into());
    }
    let sub = Path::new(folder).join(uuid::Uuid::new_v4().to_string());
    let added = session
        .add_torrent(
            AddTorrent::from_bytes(meta.torrent_bytes),
            Some(AddTorrentOptions {
                sub_folder: Some(sub.to_string_lossy().into_owned()),
                initial_peers: Some(meta.seen_peers),
                ..Default::default()
            }),
        )
        .await
        .map_err(|_| "无法建立 BT 任务，请检查存储空间。")?;
    if !matches!(added, AddTorrentResponse::Added(..)) {
        return Err("已存在该任务。".into());
    }
    Ok(())
}

pub fn rows(session: &Arc<Session>) -> Vec<Value> {
    let mut handles =
        session.with_torrents(|items| items.map(|(_, h)| h.clone()).collect::<Vec<_>>());
    handles.sort_by_key(|h| std::cmp::Reverse(h.id()));
    let api = Api::new(session.clone(), None);
    handles
        .into_iter()
        .map(|h| {
            let s = h.stats();
            let path = api
                .api_torrent_details(h.id().into())
                .ok()
                .map(|d| d.output_folder);
            json!({"id":h.id(),"name":h.name().unwrap_or_else(||h.info_hash().as_string()),
            "path":path,"state":s.state.to_string(),"done":s.progress_bytes,
            "total":s.total_bytes,"finished":s.finished,"mobile":cfg!(mobile)})
        })
        .collect()
}

pub async fn control(session: &Arc<Session>, id: usize, action: &str) -> Result<(), String> {
    let h = session.get(id.into()).ok_or("找不到任务。")?;
    match action {
        "pause" => session.pause(&h).await,
        "resume" => session.unpause(&h).await,
        "forget" => session.delete(id.into(), false).await,
        "delete" => session.delete(id.into(), true).await,
        _ => return Err("操作无效。".into()),
    }
    .map_err(|_| "任务状态已变化，请刷新后重试。".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "multi_thread")]
    async fn local_seed() {
        let dir = tempfile::tempdir().unwrap();
        let session = start(dir.path().join("files"), dir.path().join("state"))
            .await
            .unwrap();
        let seed=b"d4:infod6:lengthi5e4:name5:a.txt12:piece lengthi16384e6:pieces20:01234567890123456789ee".to_vec();
        assert!(
            add(&session, None, Some(seed.clone()), "../bad")
                .await
                .is_err()
        );
        assert!(
            add(&session, Some("file:///tmp/a".into()), None, "")
                .await
                .is_err()
        );
        assert!(
            add(&session, None, Some(b"invalid".to_vec()), "")
                .await
                .is_err()
        );
        add(&session, None, Some(seed.clone()), "docs")
            .await
            .unwrap();
        assert!(add(&session, None, Some(seed), "docs").await.is_err());
        let list = rows(&session);
        assert_eq!(list.len(), 1);
        assert_eq!(list[0]["name"], "a.txt");
        let id = list[0]["id"].as_u64().unwrap() as usize;
        session
            .get(id.into())
            .unwrap()
            .wait_until_initialized()
            .await
            .unwrap();
        control(&session, id, "pause").await.unwrap();
        assert_eq!(rows(&session)[0]["state"], "paused");
        session.stop().await;
        drop(session);
        let session = start(dir.path().join("files"), dir.path().join("state"))
            .await
            .unwrap();
        let restored = session.get(id.into()).expect("persisted task");
        restored.wait_until_initialized().await.unwrap();
        assert!(restored.is_paused());
        control(&session, id, "resume").await.unwrap();
        control(&session, id, "delete").await.unwrap();
        assert!(rows(&session).is_empty());
    }
}
