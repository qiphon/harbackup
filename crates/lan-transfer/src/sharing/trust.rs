// Persistent pairings are local to this installation. Names and addresses
// are only discovery hints. Never include the credentials in a UI snapshot.
use super::*;
use std::path::{Path as FilePath, PathBuf};
use std::sync::Mutex as FileMutex;

static LOCK: FileMutex<()> = FileMutex::new(());
const STORE_ERROR: &str = "无法读写本机自动配对设置。";

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Trusted {
    pub device: Device,
    pub(super) dial: bool,
    key: String,
    // Local opt-in only. The remote device cannot request or set this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    input: Option<InputPreference>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", tag = "mode", deny_unknown_fields)]
pub enum InputPreference {
    Send { keyboard: bool, clipboard: bool },
    Receive { keyboard: bool, clipboard: bool },
    Typing { clipboard: bool },
    Clipboard,
}

impl Trusted {
    pub fn id(&self) -> String {
        format!(
            "{:x}",
            proof(&self.key, "auto-id-v1", "", "")
                .finalize()
                .into_bytes()
        )
    }

    pub fn authenticate(&self, proposal: &Proposal) -> Hmac<Sha256> {
        let mut mac = proof(&self.key, "auto-client-v1", &proposal.nonce, &proposal.name);
        mac.update(&proposal.public);
        mac
    }

    pub fn bind(&self, ephemeral: &str, nonce: &str) -> String {
        format!(
            "{:x}",
            proof(&self.key, "auto-session-v1", nonce, ephemeral)
                .finalize()
                .into_bytes()
        )
    }
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Resume {
    pub proposal: Proposal,
    pub id: String,
    pub signature: Vec<u8>,
}

fn edit<T>(file: &FilePath, f: impl FnOnce(&mut Vec<Trusted>) -> T) -> Result<T, String> {
    let _lock = LOCK.lock().map_err(|_| STORE_ERROR)?;
    let mut records: Vec<Trusted> = match std::fs::read(file) {
        Ok(data) => serde_json::from_slice(&data).map_err(|_| STORE_ERROR)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(_) => return Err(STORE_ERROR.into()),
    };
    if records.len() > 32
        || records.iter().any(|r| {
            r.key.len() != 64
                || !r.key.bytes().all(|b| b.is_ascii_hexdigit())
                || !lan_ip(r.device.ip)
                || !valid_name(&r.device.name)
                || r.device.port == 0
        })
    {
        return Err(STORE_ERROR.into());
    }
    let encode = |v: &[Trusted]| serde_json::to_vec(v).map_err(|_| STORE_ERROR);
    let before = encode(&records)?;
    let result = f(&mut records);
    let after = encode(&records)?;
    if before != after {
        let dir = file.parent().ok_or(STORE_ERROR)?;
        std::fs::create_dir_all(dir).map_err(|_| STORE_ERROR)?;
        let mut temp = tempfile::NamedTempFile::new_in(dir).map_err(|_| STORE_ERROR)?;
        std::io::Write::write_all(&mut temp, &after).map_err(|_| STORE_ERROR)?;
        temp.persist(file).map_err(|_| STORE_ERROR)?;
    }
    Ok(result)
}

pub fn enabled(file: &FilePath) -> Result<Vec<Device>, String> {
    edit(file, |entries| {
        entries.iter().map(|entry| entry.device.clone()).collect()
    })
}

pub fn forget(file: &FilePath, name: &str, ip: Ipv4Addr) -> Result<(), String> {
    edit(file, |entries| {
        entries.retain(|r| r.device.ip != ip || r.device.name != name)
    })
}

pub fn clear_input(file: &FilePath) -> Result<(), String> {
    edit(file, |entries| {
        for entry in entries {
            entry.input = None;
        }
    })
}

impl Sharing {
    pub fn set_trust_file(&self, file: PathBuf) {
        let _ = self.trust_file.set(file);
    }

    fn trust_path(&self) -> Result<&FilePath, String> {
        self.trust_file
            .get()
            .map(PathBuf::as_path)
            .ok_or_else(|| STORE_ERROR.to_owned())
    }

    pub(super) fn trusted(&self, id: &str) -> Option<Trusted> {
        edit(self.trust_path().ok()?, |entries| {
            entries.iter().find(|r| r.id() == id).cloned()
        })
        .ok()?
    }

    // Resolve preferences from the authenticated peer, never a name, address
    // or remembered endpoint. Expose only current session links to the host.
    pub async fn input_preferences(
        &self,
    ) -> Result<HashMap<String, Option<InputPreference>>, String> {
        let peers = self.peers.lock().await;
        edit(self.trust_path()?, |entries| {
            let mut result = HashMap::new();
            for entry in entries {
                let id = entry.id();
                if let Some((link, _)) =
                    peers.iter().find(|(_, p)| p.trust_id.as_ref() == Some(&id))
                {
                    result.insert(link.clone(), entry.input);
                }
            }
            result
        })
    }

    pub async fn remember_input(
        &self,
        link: &str,
        input: Option<InputPreference>,
    ) -> Result<(), String> {
        let peers = self.peers.lock().await;
        let id = peers
            .get(link)
            .and_then(|p| p.trust_id.as_deref())
            .ok_or("仅支持双方已开启自动配对的设备。")?;
        edit(self.trust_path()?, |entries| {
            let selected = entries
                .iter()
                .position(|entry| entry.id() == id)
                .ok_or("自动配对已取消。")?;
            // There is only one input owner, even if multiple peers reconnect.
            if input.is_some() {
                for entry in entries.iter_mut() {
                    entry.input = None;
                }
            }
            entries[selected].input = input;
            Ok(())
        })?
    }

    pub(super) fn save_trust(
        &self,
        peer: &Connection,
        dial: bool,
        session: &str,
        resumed: Option<&str>,
    ) -> Result<String, String> {
        let url = invite_url(&peer.link).ok_or(STORE_ERROR)?;
        let device = Device {
            name: peer.name.clone(),
            ip: url
                .host_str()
                .and_then(|host| host.parse().ok())
                .ok_or(STORE_ERROR)?,
            port: url.port().ok_or(STORE_ERROR)?,
        };
        edit(self.trust_path()?, |entries| {
            let (key, input) = if let Some(id) = resumed {
                let index = entries
                    .iter()
                    .position(|r| r.id() == id)
                    .ok_or("自动配对已取消。")?;
                let saved = entries.remove(index);
                (saved.key, saved.input)
            } else {
                let key = format!(
                    "{:x}",
                    proof(session, "auto-pair-v1", "", "")
                        .finalize()
                        .into_bytes()
                );
                (key, None)
            };
            entries.retain(|r| r.device.ip != device.ip || r.device.name != device.name);
            entries.insert(
                0,
                Trusted {
                    device,
                    dial,
                    key,
                    input,
                },
            );
            entries.truncate(32);
            Ok(entries[0].id())
        })?
    }

    // Only the original initiator dials. A deliberate disconnect suppresses
    // further attempts for this sharing session, including on the other side.
    pub async fn reconnect_saved(self: &Arc<Self>, nearby: &[Device]) {
        let Ok(file) = self.trust_path() else { return };
        let Ok(entries) = edit(file, |entries| entries.clone()) else {
            return;
        };
        let mut attempts = tokio::task::JoinSet::new();
        for entry in entries.into_iter().filter(|r| r.dial) {
            let id = entry.id();
            if self.paused.lock().await.contains(&id) {
                continue;
            }
            let saved = &entry.device;
            // Try the last endpoint even if another device advertises the
            // same name. Only a successful handshake may update that hint.
            let mut candidates: Vec<_> = nearby
                .iter()
                .filter(|p| p.name == saved.name && lan_ip(p.ip) && p.port != 0)
                .cloned()
                .collect();
            candidates.sort_by_key(|p| (p.ip != saved.ip, p.port != saved.port));
            candidates.truncate(3);
            if !candidates
                .iter()
                .any(|p| p.ip == saved.ip && p.port == saved.port)
            {
                candidates.push(saved.clone());
            }
            if self.peers.lock().await.values().any(|p| {
                p.missed < 2
                    && (p.trust_id.as_deref() == Some(&id)
                        || p.device
                            .link
                            .starts_with(&format!("http://{}:{}/", saved.ip, saved.port)))
            }) {
                continue;
            }
            if attempts.len() >= 4 {
                let _ = attempts.join_next().await;
            }
            let sharing = self.clone();
            attempts.spawn(async move {
                for peer in candidates {
                    if sharing.paused.lock().await.contains(&id) || sharing.trusted(&id).is_none() {
                        break;
                    }
                    if sharing.peers.lock().await.values().any(|p| {
                        p.missed < 2
                            && p.device
                                .link
                                .starts_with(&format!("http://{}:{}/", peer.ip, peer.port))
                    }) {
                        continue;
                    }
                    if matches!(
                        tokio::time::timeout(
                            Duration::from_secs(3),
                            sharing.connect_inner(peer, None, false, Some(&entry))
                        )
                        .await,
                        Ok(Ok(_))
                    ) {
                        break;
                    }
                }
            });
        }
        while attempts.join_next().await.is_some() {}
    }
}
