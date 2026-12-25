//! The picker is the only source of local paths. Never accept a path from the webview.
use crate::file_backup::stored_name;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs::{self, File, Metadata},
    io::{self, Write},
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    root: PathBuf,
    destination: String,
    identity: (u64, u64),
    last_check: u64,
    last_upload: u64,
    message: String,
    #[serde(skip_deserializing)]
    enabled: bool,
    #[serde(skip_deserializing)]
    incomplete: bool,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn identity(root: &Path) -> io::Result<(u64, u64)> {
    let meta = root.symlink_metadata()?;
    if !meta.is_dir() || root.canonicalize()? != root {
        return Err(io::Error::other("folder replaced"));
    }
    Ok((meta.dev(), meta.ino()))
}

fn fingerprint(path: &Path, meta: &Metadata, destination: &str) -> String {
    let mut hash = Sha256::new();
    hash.update(destination.as_bytes());
    hash.update([0]);
    hash.update(path.as_os_str().as_encoded_bytes());
    for value in [
        meta.dev(),
        meta.ino(),
        meta.len(),
        meta.mtime() as u64,
        meta.mtime_nsec() as u64,
        meta.ctime() as u64,
        meta.ctime_nsec() as u64,
    ] {
        hash.update(value.to_le_bytes());
    }
    format!("{:x}", hash.finalize())
}

impl Plan {
    fn load(data: &Path) -> io::Result<Self> {
        let mut plan: Self = match fs::read(data.join("folder.json")) {
            Ok(bytes) => serde_json::from_slice(&bytes)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(e),
        };
        plan.enabled = data.join("enabled").try_exists()?;
        Ok(plan)
    }

    fn save(&self, data: &Path) -> io::Result<()> {
        let mut file = tempfile::NamedTempFile::new_in(data)?;
        serde_json::to_writer(&mut file, self)?;
        file.persist(data.join("folder.json"))
            .map_err(|e| e.error)?;
        Ok(())
    }

    fn check(
        &mut self,
        data: &Path,
        mut upload: impl FnMut(&str, File) -> Result<(), String>,
    ) -> Result<(), String> {
        if identity(&self.root).ok() != Some(self.identity) {
            return Err("文件夹已移动或无法访问，请检查磁盘和文件夹权限，或重新选择。".into());
        }
        let journal = data.join("uploaded");
        let mut seen: HashSet<String> = match fs::read_to_string(&journal) {
            Ok(entries) => entries.lines().map(str::to_owned).collect(),
            Err(e) if e.kind() == io::ErrorKind::NotFound => HashSet::new(),
            Err(_) => return Err("无法读取本机备份记录。".into()),
        };
        let mut log = File::options()
            .append(true)
            .create(true)
            .open(journal)
            .map_err(|_| "无法保存本机备份记录。")?;
        let mut todo = vec![self.root.clone()];
        let (mut sent, mut failed, mut unchanged) = (0, 0, 0);
        let mut first_error = String::new();
        while let Some(dir) = todo.pop() {
            if dir.starts_with(data) {
                continue;
            }
            if dir.canonicalize().as_ref().ok() != Some(&dir) {
                failed += 1;
                continue;
            }
            let Ok(entries) = fs::read_dir(dir) else {
                failed += 1;
                continue;
            };
            for entry in entries {
                if !data.join("enabled").is_file() {
                    self.message = format!("已暂停，本次已上传 {sent} 个文件。");
                    return Ok(());
                }
                let Ok(entry) = entry else {
                    failed += 1;
                    continue;
                };
                if entry.file_name().as_encoded_bytes().starts_with(b".") {
                    continue;
                }
                let path = entry.path();
                let Ok(meta) = path.symlink_metadata() else {
                    failed += 1;
                    continue;
                };
                if meta.is_dir() {
                    todo.push(path);
                    continue;
                }
                if !meta.is_file() || meta.len() == 0 {
                    continue;
                }
                let key = fingerprint(&path, &meta, &self.destination);
                if seen.contains(&key) {
                    unchanged += 1;
                    continue;
                }
                let name = stored_name(&entry.file_name().to_string_lossy());
                if name.is_empty() || path.canonicalize().as_ref().ok() != Some(&path) {
                    failed += 1;
                    continue;
                }
                let Ok(file) = File::open(&path) else {
                    failed += 1;
                    continue;
                };
                if !file
                    .metadata()
                    .is_ok_and(|m| fingerprint(&path, &m, &self.destination) == key)
                {
                    failed += 1;
                    continue;
                }
                let remote = format!(
                    "{}/autobackup-file-{}-{name}",
                    self.destination,
                    uuid::Uuid::new_v4()
                );
                if let Err(reason) = upload(&remote, file) {
                    failed += 1;
                    if first_error.is_empty() {
                        first_error = reason;
                    }
                    continue;
                }
                self.last_upload = now();
                sent += 1;
                writeln!(log, "{key}").map_err(|_| "无法写入备份记录，请检查磁盘空间。")?;
                seen.insert(key);
            }
        }
        self.last_check = now();
        self.message = format!("已上传 {sent} 个，未变化 {unchanged} 个。");
        self.incomplete = failed > 0;
        if self.incomplete {
            self.message += &format!("有 {failed} 项未完成，下次检查会重试。{first_error}");
        }
        Ok(())
    }
}

static RUN: std::sync::Mutex<()> = std::sync::Mutex::new(());

#[cfg(target_os = "macos")]
fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    use tauri::Manager;
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|_| "无法定位应用目录。")?
        .join("mac-folder-backup");
    fs::create_dir_all(&dir)
        .and_then(|_| dir.canonicalize())
        .map_err(|_| "无法访问备份设置。".into())
}

fn remove(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(target_os = "macos")]
pub(crate) fn forget(app: &tauri::AppHandle) -> Result<(), String> {
    let _guard = RUN
        .try_lock()
        .map_err(|_| "请先暂停文件夹备份并等待当前文件上传完成。")?;
    let data = data_dir(app)?;
    for name in ["enabled", "folder.json", "uploaded"] {
        remove(&data.join(name)).map_err(|_| "清除本机文件夹设置失败。")?;
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn pick() -> Result<Option<PathBuf>, String> {
    let out = std::process::Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "try",
            "-e",
            "activate",
            "-e",
            "return POSIX path of (choose folder with prompt \"选择要自动备份的文件夹\")",
            "-e",
            "on error number -128",
            "-e",
            "return \"\"",
            "-e",
            "end try",
        ])
        .output()
        .map_err(|_| "无法启动系统文件夹选择器。")?;
    if !out.status.success() {
        return Err("无法打开文件夹选择器，请检查系统权限。".into());
    }
    let value = String::from_utf8(out.stdout).map_err(|_| "文件夹名称无效。")?;
    let path = value.strip_suffix('\n').unwrap_or(&value);
    if path.is_empty() {
        return Ok(None);
    }
    let root = fs::canonicalize(path).map_err(|_| "无法访问所选文件夹。")?;
    if root.parent().is_none() {
        return Err("请选择具体的文件夹。".into());
    }
    Ok(Some(root))
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub(crate) async fn mac_folder_backup(
    app: tauri::AppHandle,
    auth: tauri::State<'_, crate::baidu_auth::AuthSession>,
    folder: String,
    action: String,
) -> Result<Plan, String> {
    let tokens = if action == "run" {
        Some(auth.config_backup_credentials(&app).await?.0)
    } else {
        None
    };
    tauri::async_runtime::spawn_blocking(move || {
        let data = data_dir(&app)?;
        execute(
            &data,
            &action,
            crate::config_backup::app_directory(&folder),
            pick,
            |remote, file| {
                let tokens = tokens.as_ref().ok_or("请先连接网盘。")?;
                crate::file_backup::transfer_open(&tokens.access_token, remote, file)
                    .map_err(|e| format!("上传失败（{e}）。"))
            },
        )
    })
    .await
    .map_err(|_| "文件夹备份任务中断。".to_string())?
}

fn execute(
    data: &Path,
    action: &str,
    destination: Result<String, String>,
    pick: impl FnOnce() -> Result<Option<PathBuf>, String>,
    upload: impl FnMut(&str, File) -> Result<(), String>,
) -> Result<Plan, String> {
    let flag = data.join("enabled");
    let write_error = "无法保存文件夹设置。";
    // Pause must remain available while the worker is uploading a file.
    if action == "pause" {
        remove(&flag).map_err(|_| write_error)?;
        return Plan::load(data).map_err(|_| "无法读取文件夹设置。".to_string());
    }
    let _guard = RUN.try_lock().map_err(|_| "文件夹备份正在运行。")?;
    let mut plan = Plan::load(data).map_err(|_| "无法读取文件夹设置。")?;
    if action == "status" {
        return Ok(plan);
    }
    let destination = destination?;
    if action == "pick" {
        let Some(root) = pick()? else { return Ok(plan) };
        let id = identity(&root).map_err(|_| "无法读取所选文件夹。")?;
        remove(&flag).map_err(|_| write_error)?;
        plan = Plan {
            root,
            identity: id,
            destination,
            ..Plan::default()
        };
    } else {
        if plan.root.as_os_str().is_empty() || plan.destination != destination {
            return Err("网盘目录已更改，请重新选择本机文件夹。".into());
        }
        match action {
            "enable" => {
                File::create(&flag).map_err(|_| write_error)?;
            }
            "run" if plan.enabled => {
                plan.check(data, upload)?;
            }
            "run" => return Ok(plan),
            _ => return Err("无效的文件夹操作。".into()),
        }
    }
    plan.enabled = flag.is_file();
    plan.save(data).map_err(|_| write_error)?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> (tempfile::TempDir, PathBuf, Plan) {
        let tmp = tempfile::tempdir().unwrap();
        let base = tmp.path().canonicalize().unwrap();
        let data = base.join("data");
        let root = base.join("source");
        fs::create_dir(&root).unwrap();
        fs::create_dir(&data).unwrap();
        File::create(data.join("enabled")).unwrap();
        let plan = Plan {
            identity: identity(&root).unwrap(),
            root,
            destination: "/apps/Test".into(),
            ..Plan::default()
        };
        (tmp, data, plan)
    }

    #[test]
    fn nested_files_survive_restart_and_only_changed_files_get_new_versions() {
        let (_tmp, data, mut plan) = fixture();
        let child = plan.root.join("子目录");
        fs::create_dir(&child).unwrap();
        fs::write(child.join("a.txt"), "nested").unwrap();
        fs::write(plan.root.join("a.txt"), "root").unwrap();
        fs::write(plan.root.join(".private"), "skip").unwrap();
        fs::write(plan.root.join("empty"), "").unwrap();
        std::os::unix::fs::symlink(&plan.root, child.join("loop")).unwrap();
        fs::write(data.join("outside"), "private").unwrap();
        std::os::unix::fs::symlink(data.join("outside"), child.join("link")).unwrap();
        let mut paths = HashSet::new();
        plan.check(&data, |remote, _| {
            assert!(
                remote.starts_with("/apps/Test/autobackup-file-") && remote.ends_with("-a.txt")
            );
            paths.insert(remote.to_owned());
            Ok(())
        })
        .unwrap();
        assert_eq!(paths.len(), 2);
        plan.save(&data).unwrap();
        let mut plan = Plan::load(&data).unwrap();
        assert!(plan.enabled && plan.last_upload > 0);
        plan.check(&data, |_, _| panic!("unchanged")).unwrap();
        fs::write(child.join("a.txt"), "changed").unwrap();
        plan.check(&data, |_, _| Ok(())).unwrap();
        assert_eq!(plan.message, "已上传 1 个，未变化 1 个。");
    }

    #[test]
    fn failed_upload_is_retried_and_pause_stops_between_files() {
        let (_tmp, data, mut plan) = fixture();
        fs::write(plan.root.join("one"), "a").unwrap();
        plan.check(&data, |_, _| Err("网络错误".into())).unwrap();
        assert!(plan.incomplete);
        assert!(plan.message.contains("网络错误"));
        plan.check(&data, |_, _| Ok(())).unwrap();
        assert!(!plan.incomplete);
        assert!(plan.message.contains("已上传 1 个"));
        for name in ["two", "three"] {
            fs::write(plan.root.join(name), "b").unwrap();
        }
        let mut calls = 0;
        plan.check(&data, |_, _| {
            calls += 1;
            remove(&data.join("enabled")).unwrap();
            Ok(())
        })
        .unwrap();
        assert_eq!(calls, 1);
        plan.save(&data).unwrap();
        assert!(!Plan::load(&data).unwrap().enabled);
    }

    #[test]
    fn pick_requires_consent_cancel_keeps_selection_and_pause_persists() {
        let (_tmp, data, plan) = fixture();
        let root = plan.root;
        fs::write(root.join("test.txt"), "hello").unwrap();
        let run = |action: &str, path: Option<PathBuf>, dest: &str| {
            execute(&data, action, Ok(dest.into()), || Ok(path), |_, _| Ok(()))
        };
        let dest = "/apps/Test";
        let picked = run("pick", Some(root.clone()), dest).unwrap();
        assert!(!picked.enabled);
        assert_eq!(run("run", None, dest).unwrap().last_check, 0);
        assert!(run("enable", None, dest).unwrap().enabled);
        let cancelled = run("pick", None, dest).unwrap();
        assert!(cancelled.enabled && cancelled.root == root);
        assert!(run("run", None, "/apps/Other").is_err());
        assert!(run("run", None, dest).unwrap().last_upload > 0);
        assert!(!run("pause", None, dest).unwrap().enabled);
        assert!(!run("status", None, dest).unwrap().enabled);
    }

    #[test]
    fn replacement_folder_needs_new_consent() {
        let (_tmp, data, mut plan) = fixture();
        fs::rename(&plan.root, plan.root.with_file_name("old")).unwrap();
        fs::create_dir(&plan.root).unwrap();
        assert!(plan.check(&data, |_, _| panic!()).is_err());
    }
}
