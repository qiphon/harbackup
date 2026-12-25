use crate::{
    lan_ip,
    sharing::{Device, SERVICE, valid_name},
};
use mdns_sd::{ServiceDaemon, ServiceEvent, ServiceInfo};
use std::{
    collections::HashMap,
    net::Ipv4Addr,
    sync::{Arc, Mutex},
};
use tokio::task::JoinHandle;

pub struct Discovery {
    daemon: ServiceDaemon,
    fullname: String,
    devices: Arc<Mutex<HashMap<String, Device>>>,
    browser: JoinHandle<()>,
}

impl Discovery {
    pub fn start(name: &str, ip: Ipv4Addr, port: u16) -> Result<Self, mdns_sd::Error> {
        let daemon = ServiceDaemon::new()?;
        let id = format!("autobackup-{}", uuid::Uuid::new_v4().simple());
        let service = ServiceInfo::new(
            SERVICE,
            &id,
            &format!("{id}.local."),
            std::net::IpAddr::V4(ip),
            port,
            &[("name", name)][..],
        )?;
        let fullname = service.get_fullname().to_owned();
        let events = match daemon
            .register(service)
            .and_then(|()| daemon.browse(SERVICE))
        {
            Ok(events) => events,
            Err(error) => {
                let _ = daemon.shutdown();
                return Err(error);
            }
        };
        let devices = Arc::new(Mutex::new(HashMap::new()));
        let browse = Arc::clone(&devices);
        let own = fullname.clone();
        let browser = tokio::spawn(async move {
            while let Ok(event) = events.recv_async().await {
                let Ok(mut devices) = browse.lock() else {
                    break;
                };
                match event {
                    ServiceEvent::ServiceResolved(service)
                        if !service.get_fullname().eq_ignore_ascii_case(&own) =>
                    {
                        let name = service
                            .get_property_val_str("name")
                            .filter(|name| valid_name(name));
                        let ip = service
                            .get_addresses_v4()
                            .into_iter()
                            .find(|ip| lan_ip(*ip));
                        if let (Some(name), Some(ip)) = (name, ip)
                            && service.get_port() != 0
                        {
                            devices.insert(
                                service.get_fullname().to_owned(),
                                Device {
                                    name: name.to_owned(),
                                    ip,
                                    port: service.get_port(),
                                },
                            );
                        }
                    }
                    ServiceEvent::ServiceRemoved(_, fullname) => {
                        devices.remove(&fullname);
                    }
                    _ => {}
                }
            }
        });
        Ok(Self {
            daemon,
            fullname,
            devices,
            browser,
        })
    }

    pub fn devices(&self) -> Vec<Device> {
        self.devices
            .lock()
            .map(|devices| devices.values().cloned().collect())
            .unwrap_or_default()
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        self.browser.abort();
        let _ = self.daemon.unregister(&self.fullname);
        let _ = self.daemon.shutdown();
    }
}
