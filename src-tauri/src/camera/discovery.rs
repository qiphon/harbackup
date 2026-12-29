//! ONVIF Core uses the April 2005 version of WS-Discovery. Only issue a
//! NetworkVideoTransmitter probe, on the interface the user selected.
use super::{endpoint, xml};
use autobackup_lan::network;
use percent_encoding::percent_decode_str;
use serde::Serialize;
use std::{
    collections::BTreeMap,
    net::{Ipv4Addr, SocketAddrV4},
    time::Duration,
};
use tokio::{
    net::UdpSocket,
    time::{Instant, timeout_at},
};
use uuid::Uuid;

#[derive(Serialize)]
pub struct Camera {
    name: String,
    address: String,
}

fn probe(id: &str) -> String {
    format!(
        r#"<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"
        xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing"
        xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery"
        xmlns:dn="http://www.onvif.org/ver10/network/wsdl">
      <s:Header>
        <a:MessageID>{id}</a:MessageID>
        <a:ReplyTo><a:Address>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>
        <a:To>urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>
        <a:Action>http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action>
      </s:Header>
      <s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body>
    </s:Envelope>"#
    )
}

fn reply(data: &[u8], id: &str, source: Ipv4Addr) -> Option<Camera> {
    let doc = xml(std::str::from_utf8(data).ok()?).ok()?;
    if !doc
        .descendants()
        .any(|n| n.has_tag_name("RelatesTo") && n.text().map(str::trim) == Some(id))
    {
        return None;
    }
    doc.descendants()
        .filter(|n| n.has_tag_name("ProbeMatch"))
        .find_map(|node| {
            let field = |name: &str| node.children().find(|n| n.has_tag_name(name))?.text();
            if !field("Types")?
                .split_whitespace()
                .any(|t| t.rsplit(':').next() == Some("NetworkVideoTransmitter"))
            {
                return None;
            }
            let address = field("XAddrs")?.split_whitespace().find_map(|value| {
                let (url, _) = endpoint(value, Some(source)).ok()?;
                (url.scheme() != "rtsp" && url.query().is_none()).then(|| url.to_string())
            })?;
            let name = field("Scopes")
                .unwrap_or_default()
                .split_whitespace()
                .find_map(|s| s.strip_prefix("onvif://www.onvif.org/name/"))
                .map(|s| {
                    percent_decode_str(s)
                        .decode_utf8_lossy()
                        .chars()
                        .filter(|c| !c.is_control())
                        .take(64)
                        .collect::<String>()
                })
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| "ONVIF 摄像头".into());
            Some(Camera { name, address })
        })
}

pub async fn discover(local_ip: Option<Ipv4Addr>) -> Result<Vec<Camera>, String> {
    let interfaces = network::interfaces();
    let nic = network::select(&interfaces, local_ip)?;
    let socket = UdpSocket::bind((nic.ip, 0))
        .await
        .map_err(|_| "无法使用所选网络，请重新选择本机网络。")?;
    socket2::SockRef::from(&socket)
        .set_multicast_if_v4(&nic.ip)
        .map_err(|_| "当前网络无法使用组播，请手动输入地址。")?;
    let id = format!("urn:uuid:{}", Uuid::new_v4());
    let destination = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 3702);
    socket
        .send_to(probe(&id).as_bytes(), destination)
        .await
        .map_err(|_| "无法搜索，请检查局域网权限或手动输入地址。")?;
    let until = Instant::now() + Duration::from_secs(3);
    let mut devices = BTreeMap::new();
    let mut buf = vec![0; 32 * 1024];
    // Bound both parsing work and memory on a noisy LAN.
    for _ in 0..256 {
        let Ok(result) = timeout_at(until, socket.recv_from(&mut buf)).await else {
            break;
        };
        let (len, from) = result.map_err(|_| "无法接收摄像头回复。")?;
        if let std::net::IpAddr::V4(ip) = from.ip()
            && ip != nic.ip
            && (ip.to_bits() ^ nic.ip.to_bits()).leading_zeros() >= u32::from(nic.prefix)
            && let Some(camera) = reply(&buf[..len], &id, ip)
        {
            devices.entry(ip).or_insert(camera);
        }
    }
    Ok(devices.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_matching_onvif_replies_from_the_advertised_lan_ip() {
        let data = br#"<Envelope xmlns:d="urn:d"><RelatesTo>urn:uuid:test</RelatesTo>
          <d:ProbeMatch><d:Types>tds:Device dn:NetworkVideoTransmitter</d:Types>
          <d:Scopes>onvif://www.onvif.org/name/Front%20Door</d:Scopes>
          <d:XAddrs>http://192.168.1.20:8000/onvif/device_service</d:XAddrs></d:ProbeMatch></Envelope>"#;
        let source = Ipv4Addr::new(192, 168, 1, 20);
        let camera = reply(data, "urn:uuid:test", source).unwrap();
        assert_eq!(camera.name, "Front Door");
        assert_eq!(
            camera.address,
            "http://192.168.1.20:8000/onvif/device_service"
        );
        assert!(reply(data, "stale", source).is_none());
        assert!(reply(data, "urn:uuid:test", Ipv4Addr::new(192, 168, 1, 21)).is_none());
        let other = String::from_utf8_lossy(data).replace("NetworkVideoTransmitter", "Printer");
        assert!(reply(other.as_bytes(), "urn:uuid:test", source).is_none());
    }
}
