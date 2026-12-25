use crate::lan_ip;
use if_addrs::IfAddr;
use serde::Serialize;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};

#[derive(Clone, Debug, Serialize)]
pub struct Interface {
    pub name: String,
    pub ip: Ipv4Addr,
    #[serde(skip)]
    pub prefix: u8,
}

fn default_ip() -> Option<Ipv4Addr> {
    route_ip(Ipv4Addr::new(192, 0, 2, 1))
}

pub fn route_ip(target: Ipv4Addr) -> Option<Ipv4Addr> {
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    // Select a route without transmitting anything.
    socket.connect((target, 9)).ok()?;
    match socket.local_addr().ok()? {
        SocketAddr::V4(v4) if lan_ip(*v4.ip()) => Some(*v4.ip()),
        _ => None,
    }
}

fn rank(name: &str) -> Option<u8> {
    let lower = name.to_ascii_lowercase();
    let starts = |items: &[&str]| items.iter().any(|p| lower.starts_with(p));
    if starts(&[
        "vpn",
        "ipsec",
        "clat",
        "v4-",
        "virbr",
        "tun",
        "utun",
        "tap",
        "wg",
        "ppp",
        "pdp_ip",
        "rmnet",
        "ccmni",
        "awdl",
        "llw",
        "docker",
        "veth",
        "br-",
        "vbox",
        "vmnet",
        "tailscale",
    ]) {
        None
    } else if starts(&[
        "en",
        "wl",
        "eth",
        "wi-fi",
        "wifi",
        "ap",
        "swlan",
        "bridge100",
    ]) {
        Some(0)
    } else {
        Some(1)
    }
}

fn ordered(mut interfaces: Vec<Interface>, default: Option<Ipv4Addr>) -> Vec<Interface> {
    interfaces.retain(|i| lan_ip(i.ip) && rank(&i.name).is_some());
    interfaces.sort_by_key(|i| {
        (
            i.ip.is_link_local(),
            rank(&i.name),
            Some(i.ip) != default,
            i.ip,
        )
    });
    let mut seen = std::collections::HashSet::new();
    interfaces.retain(|i| seen.insert(i.ip));
    interfaces
}

pub fn interfaces() -> Vec<Interface> {
    let default = default_ip();
    let mut candidates = Vec::new();
    if let Ok(list) = if_addrs::get_if_addrs() {
        for item in list {
            if item.is_loopback()
                || item.is_p2p()
                || !matches!(
                    item.oper_status,
                    if_addrs::IfOperStatus::Up | if_addrs::IfOperStatus::Unknown
                )
            {
                continue;
            }
            if let IfAddr::V4(v4) = item.addr {
                candidates.push(Interface {
                    name: item.name,
                    ip: v4.ip,
                    prefix: v4.prefixlen,
                });
            }
        }
        // Never reintroduce a filtered tunnel through the default route.
        return ordered(candidates, default);
    }
    // Some mobile systems restrict interface enumeration.
    default
        .into_iter()
        .map(|ip| Interface {
            name: "默认网络".into(),
            ip,
            prefix: 0,
        })
        .collect()
}

pub fn select(list: &[Interface], requested: Option<Ipv4Addr>) -> Result<&Interface, String> {
    match requested {
        Some(ip) => list
            .iter()
            .find(|i| i.ip == ip)
            .ok_or_else(|| "所选网络已断开，请重新选择本机地址。".into()),
        None => list
            .first()
            .ok_or_else(|| "未找到局域网 IPv4 地址，请连接 Wi-Fi、热点或有线网络。".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn nic(name: &str, ip: &str) -> Interface {
        Interface {
            name: name.into(),
            ip: ip.parse().unwrap(),
            prefix: 24,
        }
    }

    #[test]
    fn wifi_and_hotspot_are_not_shadowed_by_vpn_cellular_or_containers() {
        let vpn = nic("utun3", "10.0.0.2");
        let preferred = vpn.ip;
        let list = ordered(
            vec![
                vpn,
                nic("rmnet0", "10.2.3.4"),
                nic("docker0", "172.17.0.1"),
                nic("tun0", "10.0.0.3"),
                nic("wlan0", "192.168.8.2"),
                nic("en0", "192.168.8.2"),
                nic("bridge100", "192.168.10.1"),
                nic("eth0", "8.8.8.8"),
            ],
            Some(preferred),
        );
        assert_eq!(list.len(), 2);
        assert_eq!(select(&list, None).unwrap().ip.to_string(), "192.168.8.2");
        assert_eq!(select(&list, Some(list[1].ip)).unwrap().name, "bridge100");
        assert!(select(&list, Some(preferred)).is_err());
    }

    #[test]
    fn same_tunnel_address_on_mac_and_android_is_not_a_lan_endpoint() {
        for (tunnel, physical) in [("utun6", "en0"), ("tun0", "wlan0")] {
            let vpn = nic(tunnel, "172.19.0.1");
            let wifi = nic(physical, "192.168.1.50");
            let list = ordered(vec![vpn.clone(), wifi.clone()], Some(vpn.ip));
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].ip, wifi.ip);
            assert!(ordered(vec![vpn], None).is_empty());
        }
        assert_eq!(ordered(vec![nic("ap0", "172.19.0.1")], None).len(), 1);
    }

    #[test]
    fn offline_lan_works_and_default_breaks_ties() {
        let list = vec![
            nic("en0", "169.254.1.2"),
            nic("eth0", "10.0.0.2"),
            nic("Wi-Fi", "192.168.1.2"),
        ];
        assert_eq!(ordered(list.clone(), None)[0].name, "eth0");
        assert_eq!(ordered(list.clone(), Some(list[2].ip))[0].name, "Wi-Fi");
        assert!(select(&[], None).is_err());
    }
}
