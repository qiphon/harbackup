//! A service can outlive the WebView. The actual transfer owns the strong
//! reference, so a completed/failed/expired session automatically releases it.
use jni::{
    JNIEnv,
    objects::JObject,
    sys::{jlong, jlongArray},
};
use std::sync::{
    Arc, Mutex, Weak,
    atomic::{AtomicU64, Ordering},
};
use tauri::{AppHandle, Manager};
use tokio::sync::watch;

static LIVE: Mutex<Vec<Weak<Transfer>>> = Mutex::new(Vec::new());

pub struct Transfer {
    pub(crate) id: i64,
    bytes: Arc<AtomicU64>,
    done: AtomicU64,
    total: u64,
    stop: watch::Sender<bool>,
}

impl Transfer {
    pub async fn begin(
        app: &AppHandle,
        kind: &str,
        bytes: Arc<AtomicU64>,
        total: u64,
    ) -> Result<Arc<Self>, String> {
        let id = i64::from(uuid::Uuid::new_v4().as_fields().0);
        let job = Arc::new(Self {
            id,
            bytes,
            total,
            done: AtomicU64::new(0),
            stop: watch::channel(false).0,
        });
        {
            let mut live = LIVE.lock().unwrap();
            live.retain(|task| task.strong_count() > 0);
            live.push(Arc::downgrade(&job));
        }
        let _: serde_json::Value = tauri_plugin_autobackup_permissions::handle(app)
            .run_mobile_plugin_async(
                "startTransfer",
                serde_json::json!({ "kind": kind, "id": id }),
            )
            .await
            .map_err(|_| "无法开启前台传输，请回到应用并检查后台运行限制。".to_owned())?;
        Ok(job)
    }

    pub fn stopped(&self) -> bool {
        *self.stop.borrow()
    }

    pub fn check(&self) -> std::io::Result<()> {
        if self.stopped() {
            Err(std::io::Error::other("已停止传输"))
        } else {
            Ok(())
        }
    }

    pub fn add(&self, bytes: u64) {
        self.bytes.fetch_add(bytes, Ordering::Relaxed);
    }
    pub fn finish_file(&self) {
        self.done.fetch_add(1, Ordering::Relaxed);
    }
}

fn find(id: i64) -> Option<Arc<Transfer>> {
    LIVE.lock()
        .ok()?
        .iter()
        .filter_map(Weak::upgrade)
        .find(|t| t.id == id)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_qiphon_autobackup_permissions_TransferService_progress(
    env: JNIEnv,
    _: JObject,
    id: jlong,
) -> jlongArray {
    let Some(task) = find(id) else {
        return std::ptr::null_mut();
    };
    let values = [
        task.bytes.load(Ordering::Relaxed) as i64,
        task.done.load(Ordering::Relaxed) as i64,
        task.total as i64,
    ];
    let Ok(array) = env.new_long_array(3) else {
        return std::ptr::null_mut();
    };
    if env.set_long_array_region(&array, 0, &values).is_err() {
        return std::ptr::null_mut();
    }
    array.into_raw()
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_qiphon_autobackup_permissions_TransferService_cancel(
    _: JNIEnv,
    _: JObject,
    id: jlong,
) {
    if let Some(task) = find(id) {
        task.stop.send_replace(true);
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_com_qiphon_autobackup_permissions_PermissionsPlugin_manualActive(
    _: JNIEnv,
    _: JObject,
    id: jlong,
) -> jni::sys::jboolean {
    find(id)
        .is_some_and(|task| task.total > 0 && !task.stopped())
        .into()
}

#[tauri::command]
pub fn stop_manual_backup(id: i64) {
    if let Some(task) = find(id).filter(|task| task.total > 0) {
        task.stop.send_replace(true);
    }
}

pub async fn protect_lan(app: &AppHandle, session: &autobackup_lan::Session) -> Result<(), String> {
    let nearby = session.sharing.is_some();
    let job = Transfer::begin(
        app,
        if nearby { "nearby" } else { "web" },
        session.traffic.clone(),
        0,
    )
    .await?;
    let app = app.clone();
    let url = session.url.clone();
    let mut closed = session.shutdown_signal();
    let mut cancel = job.stop.subscribe();
    tokio::spawn(async move {
        let stopped = tokio::select! {
            _ = closed.wait_for(|v| *v) => false,
            _ = cancel.wait_for(|v| *v) => true,
        };
        if stopped {
            // A late notification must never stop a replacement session.
            if nearby {
                let _ = crate::lan_sharing::stop_session(app, Some(&url)).await;
            } else {
                let state = app.state::<crate::lan::Transfer>();
                let mut slot = state.0.lock().await;
                slot.take_if(|session| session.url == url);
            }
        }
        drop(job);
    });
    Ok(())
}
