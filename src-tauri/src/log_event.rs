// Only the bundled vocabulary and typed numbers can reach the log file.
// The webview is not a trusted source of paths, messages or arbitrary labels.
use crate::log_store;
use serde::Deserialize;
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicU32, Ordering},
    },
    time::{Instant, SystemTime, UNIX_EPOCH},
};

static LABELS: LazyLock<Option<Value>> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../src/diagnosticEvents.json")).ok());

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Details {
    trace: Option<u32>,
    elapsed_ms: Option<u32>,
    step: Option<String>,
    reason: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
}

fn label(group: &str, code: &str) -> Option<&'static str> {
    LABELS.as_ref()?.get(group)?.get(code)?.as_str()
}

fn format_entry(event: &str, state: &str, details: &Details) -> Option<String> {
    let name = ["commands", "monitors", "events"]
        .iter()
        .find_map(|group| label(group, event))?;
    let status = label("states", state)?;
    let level = match state {
        "error"
        | "加载超时"
        | "无法读取视频流"
        | "音频解码失败"
        | "视频解码失败"
        | "打开视频失败"
        | "渲染器初始化失败" => "错误",
        "partial" | "retry" | "paused" | "unconfirmed" | "deferred" | "timedOut" | "blocked"
        | "unavailable" => "警告",
        _ => "操作",
    };
    let mut parts = vec![format!("[{level}] {name}")];
    if let Some(step) = &details.step {
        let group = if event == "browser_cleanup" {
            "browserCleanup"
        } else {
            "steps"
        };
        parts.push(label(group, step)?.to_owned());
    }
    parts.push(status.to_owned());
    if let Some(code) = &details.reason {
        parts.push(label("reasons", code)?.to_owned());
    }
    if let Some(ms) = details.elapsed_ms {
        parts.push(format!("{ms} ms"));
    }
    if let Some(id) = details.trace {
        parts.push(format!("#{id}"));
    }
    if let (Some(line), Some(column)) = (details.line, details.column) {
        parts.push(format!("JS {line}:{column}"));
    }
    if event == "startup" {
        parts.push(format!(
            "v{} {}",
            env!("CARGO_PKG_VERSION"),
            std::env::consts::ARCH
        ));
        if let Some(build) = option_env!("GITHUB_RUN_NUMBER").and_then(|n| n.parse::<u64>().ok()) {
            parts.push(format!("构建 {build}"));
        }
    }
    // event has already been matched against an exact key above.
    Some(format!("{} [{}]", parts.join(" · "), event))
}

// The event channel also carries download URLs and cookies. Only accept
// fixed cleanup codes, never a free-form message or a site name.
pub(crate) fn browser_cleanup(dir: Option<&Path>, step: &str, state: &str) {
    if let Some(dir) = dir {
        let _ = append(
            dir,
            "browser_cleanup",
            state,
            &Details {
                step: Some(step.into()),
                ..Default::default()
            },
        );
    }
}

pub(crate) fn append(
    dir: &Path,
    event: &str,
    state: &str,
    details: &Details,
) -> Result<(), String> {
    let entry = format_entry(event, state, details).ok_or("未知日志字段")?;
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    log_store::append(dir, &format!("{now} {} {entry}", std::env::consts::OS))
        .map_err(|_| "日志写入失败".to_owned())
}

// WorkManager can run before Tauri starts. Coalesce failures within each
// stage so an unreachable cloud cannot fill the log once per file.
#[cfg(any(target_os = "android", test))]
pub(crate) fn worker_failure(root: &Path, op: &str) {
    use std::{collections::HashMap, sync::Mutex};
    static LAST: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);
    if !matches!(
        op,
        "refresh" | "list" | "upload" | "renew" | "plan" | "mirror"
    ) {
        return;
    }
    if let Ok(mut last) = LAST.lock() {
        if last.get(op).is_some_and(|t| t.elapsed().as_secs() < 60) {
            return;
        }
        last.insert(op.to_owned(), Instant::now());
    }
    let _ = append(
        &root.join("logs"),
        "album_worker",
        "error",
        &Details {
            step: Some(op.into()),
            ..Default::default()
        },
    );
}

// A browser download outlives its invoking page. Track the actual transfer and
// system save even when the user never reopens the downloads panel.
#[derive(Clone)]
pub(crate) struct DownloadTrace {
    dir: Option<PathBuf>,
    id: u32,
    start: Instant,
}

impl DownloadTrace {
    pub(crate) fn new(dir: Option<PathBuf>) -> Self {
        static NEXT: LazyLock<AtomicU32> = LazyLock::new(|| {
            let now = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default();
            AtomicU32::new((now.as_millis() as u32) | (1 << 31))
        });
        Self {
            dir,
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            start: Instant::now(),
        }
    }

    pub(crate) fn log(&self, state: &str, step: &str, reason: Option<&str>) {
        if let Some(dir) = &self.dir {
            let _ = append(
                dir,
                "browser_download",
                state,
                &Details {
                    step: Some(step.to_owned()),
                    reason: reason.map(str::to_owned),
                    trace: Some(self.id),
                    elapsed_ms: Some(self.start.elapsed().as_millis().min(u32::MAX.into()) as u32),
                    ..Default::default()
                },
            );
        }
    }

    pub(crate) fn failed(&self, saving: bool, error: &str) {
        let (step, reason) = if error.contains("校验") || error.contains("ZIP") {
            ("verify", "verify")
        } else if saving
            || ["目录", "写入", "临时文件", "保存下载", "重置下载"]
                .iter()
                .any(|s| error.contains(s))
        {
            ("save", "storage")
        } else if error.contains("超时") {
            ("transfer", "timeout")
        } else if error.contains("频率") {
            ("transfer", "rate")
        } else if error.contains("找不到") {
            ("transfer", "missing")
        } else if error.contains("登录") || error.contains("权限") || error.contains("过期") {
            ("transfer", "auth")
        } else if error.contains("网络") || error.contains("连接") || error.contains("中断") {
            ("transfer", "network")
        } else {
            ("transfer", "unknown")
        };
        self.log("error", step, Some(reason));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cleanup_distinguishes_requests_from_verified_results_and_rejects_raw_input() {
        let root = std::env::temp_dir().join(format!("ab-cleanup-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for (step, state) in [
            ("desktop", "requested"),
            ("cookies", "verified"),
            ("indexedDB", "blocked"),
            ("https://private/", "ok"),
            ("cookies", "private"),
            ("open", "ok"),
        ] {
            browser_cleanup(Some(&root), step, state);
        }
        let lines = log_store::page(&root, 0).unwrap().0;
        assert_eq!(lines.lines().count(), 3);
        assert!(lines.contains("已提交清理请求"));
        assert!(lines.contains("Cookie（含 HttpOnly） · 复查未发现残留"));
        assert!(lines.contains("[警告] 浏览器退出清理 · 当前网页 IndexedDB · 数据库被占用"));
        assert!(!lines.contains("private"));
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn worker_records_only_known_stages_once_per_minute() {
        let root = std::env::temp_dir().join(format!("ab-log-worker-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for op in ["upload", "upload", "private", "refresh"] {
            worker_failure(&root, op);
        }
        let lines = log_store::page(&root.join("logs"), 0).unwrap().0;
        assert_eq!(lines.lines().count(), 2);
        assert!(lines.contains("上传文件 · 失败"));
        assert!(lines.contains("刷新令牌 · 失败"));
        std::fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn rejects_free_text_and_forged_context() {
        let secret = "https://private/\nforged";
        for (event, state, step, reason) in [
            (secret, "ok", "edge", "focus"),
            ("cross_screen", secret, "edge", "focus"),
            ("cross_screen", "ok", secret, "focus"),
            ("cross_screen", "ok", "edge", secret),
        ] {
            let details = Details {
                step: Some(step.into()),
                reason: Some(reason.into()),
                ..Default::default()
            };
            assert!(format_entry(event, state, &details).is_none());
        }
        assert!(serde_json::from_str::<Details>(r#"{"message":"private"}"#).is_err());
        assert!(serde_json::from_str::<Details>(r#"{"trace":"private"}"#).is_err());
    }

    #[test]
    fn formats_timed_steps_and_background_failures_without_input_data() {
        let details = serde_json::from_str(
            r#"{"trace":4,"elapsedMs":51,"step":"handshake","reason":"timeout"}"#,
        )
        .unwrap();
        assert_eq!(
            format_entry("cross_screen", "error", &details).unwrap(),
            "[错误] 鼠标跨屏 · 对端握手 · 失败 · 超时 · 51 ms · #4 [cross_screen]"
        );
        assert!(
            format_entry("startup", "ok", &Details::default())
                .unwrap()
                .contains(env!("CARGO_PKG_VERSION"))
        );
        let dir = std::env::temp_dir().join(format!("ab-log-download-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let trace = DownloadTrace::new(Some(dir.clone()));
        trace.log("start", "transfer", None);
        trace.failed(false, "网络超时 https://private");
        trace.failed(true, "下载目录 /private");
        trace.failed(false, "ZIP 校验失败 /private");
        let lines = log_store::page(&dir, 0).unwrap().0;
        assert_eq!(lines.matches(&format!("#{} ", trace.id)).count(), 4);
        assert!(lines.contains("传输 · 失败 · 超时"));
        assert!(lines.contains("保存 · 失败 · 读写文件失败"));
        assert!(lines.contains("校验 · 失败 · 完整性或签名校验失败"));
        assert!(!lines.contains("private"));
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
